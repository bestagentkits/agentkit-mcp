// Copyright AgentKit contributors. SPDX-License-Identifier: Apache-2.0
package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

func fixture(t *testing.T, gateway string) (string, config) {
	t.Helper()
	dir := t.TempDir()
	data, err := os.ReadFile("testdata/example.json")
	if err != nil {
		t.Fatal(err)
	}
	data = bytes.ReplaceAll(data, []byte("/etc/agentkit/"), []byte(dir+"/"))
	data = bytes.ReplaceAll(data, []byte("https://gateway.example.org"), []byte(gateway))
	for _, name := range []string{"transfer", "operations"} {
		_, key, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		block, err := ssh.MarshalPrivateKey(key, "")
		if err != nil {
			t.Fatal(err)
		}
		if os.WriteFile(filepath.Join(dir, name), pem.EncodeToMemory(block), 0600) != nil {
			t.Fatal("fixture write")
		}
		pub, _ := ssh.NewPublicKey(key.Public())
		data = bytes.ReplaceAll(data, []byte("SHA256:REPLACE_WITH_VERIFIED_FINGERPRINT"), []byte(ssh.FingerprintSHA256(pub)))
	}
	path := filepath.Join(dir, "runner.json")
	if os.WriteFile(path, data, 0600) != nil {
		t.Fatal("fixture write")
	}
	c, err := loadConfig(path)
	if err != nil {
		t.Fatal(err)
	}
	return path, c
}

func TestConfiguration(t *testing.T) {
	path, c := fixture(t, "https://example.org")
	initial, _ := os.ReadFile(path)
	for _, bad := range [][2]string{
		{"https://example.org", "http://example.org"},
		{"192.0.2.1", "host.invalid"},
		{"192.0.2.1", "127.0.0.1"},
		{"192.0.2.1", "[::1]"},
		{"192.0.2.1", "169.254.169.254"},
		{"192.0.2.1", "100.100.100.200"},
		{"system.summary", "no_such_action"},
		{"Linux", "Windows"},
		{"Linux", "unknown"},
		{"Checkout", "malformed\\u202E"},
		{"Checkout", strings.Repeat("A", 65)},
		{c.Targets[0].HostKey, "invalid"},
	} {
		if err := os.WriteFile(path, bytes.ReplaceAll(initial, []byte(bad[0]), []byte(bad[1])), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := loadConfig(path); err == nil {
			t.Error("accepted invalid configuration")
		}
	}
}

func TestACL(t *testing.T) {
	_, c := fixture(t, "https://example.org")
	target := c.Targets[0]
	if target.allows(actionRequest{"service.restart", "other"}) || target.allows(actionRequest{"system.summary", "other"}) || target.allows(actionRequest{"unknown", ""}) {
		t.Fatal("action escaped local allowlist")
	}
	if !target.allows(actionRequest{"service.status", "checkout"}) {
		t.Fatal("allowed action refused")
	}
	for _, bad := range []string{"", "/etc", "a//b", "...", "./x", "a/../b", "c:app", "a\\b", "a:file", "CON.txt", "NUL", "LPT2 ", "nul .txt", "x.", "a/.b", "x\x00y", "x\n", "abc~1"} {
		if validPath(bad, false) {
			t.Errorf("unsafe path %q accepted", bad)
		}
	}
	if !validPath("inbox/hồ sơ.txt", false) || !validPath(".", true) {
		t.Fatal("valid path refused")
	}
	arg := arguments{RootID: "inbox", Path: "inbox/file"}
	data := []byte("test")
	upload := job{Tool: "ssh_upload_file", Args: arg, Source: &transfer{data, hash(data)}}
	if !target.fileAllowed(upload) {
		t.Fatal("valid upload refused")
	}
	upload.Source.SHA256 = "invalid"
	if target.fileAllowed(upload) {
		t.Fatal("ignored digest")
	}
	target.Roots[0].Export = false
	if target.fileAllowed(job{Tool: "ssh_download_file", Args: arg}) {
		t.Fatal("export leaked")
	}
	target.Roots[0].Read = false
	if target.fileAllowed(job{Tool: "ssh_read_file", Args: arg}) {
		t.Fatal("read leaked")
	}
}

func TestHelper(t *testing.T) {
	p := filepath.Join(t.TempDir(), "policy.json")
	if os.WriteFile(p, []byte(`{"summary":true,"services":{"demo":{"name":"test","restart":false}}}`), 0600) != nil {
		t.Fatal("fixture write")
	}
	var out bytes.Buffer
	if helper(t.Context(), p, strings.NewReader(`{"actionId":"system.summary","env":{}}`), &out) == nil {
		t.Fatal("unknown input accepted")
	}
	for _, a := range []string{"disk.usage", "service.restart", "service.can_restart", "not-an-action"} {
		out.Reset()
		if helper(t.Context(), p, strings.NewReader(`{"actionId":"`+a+`","serviceId":"demo"}`), &out) != nil || !strings.Contains(out.String(), "policy_denied") {
			t.Fatal("helper accepted denied input")
		}
	}
}

func TestPairPollAndReplay(t *testing.T) {
	var mu sync.Mutex
	var sequence []string
	nonces := map[string]bool{}
	offer := claim{"job1", hash([]byte("test"))}
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		op := strings.TrimPrefix(r.URL.Path, "/api/v1/ssh/runner/")
		sequence = append(sequence, op)
		nonce := r.Header.Get("X-SSH-Nonce")
		key, _ := raw.DecodeString(r.Header.Get("X-SSH-Key"))
		sig, _ := raw.DecodeString(r.Header.Get("X-SSH-Signature"))
		body, _ := io.ReadAll(r.Body)
		msg := "ak-ssh-v1\n" + op + "\n" + r.Header.Get("X-SSH-Time") + "\n" + nonce + "\n" + string(body)
		if len(nonce) < 22 || nonces[nonce] || len(key) != ed25519.PublicKeySize || !ed25519.Verify(key, []byte(msg), sig) {
			t.Error("invalid signature or nonce")
		}
		nonces[nonce] = true
		reply := json.NewEncoder(w)
		switch op {
		case "pair":
			if bytes.Contains(body, []byte("identityFile")) || bytes.Contains(body, []byte("192.0.2.1")) || !bytes.Contains(body, []byte("hostKey")) {
				t.Error("invalid manifest")
			}
			reply.Encode(fields{"ok": true})
		case "poll":
			reply.Encode(offer)
		case "confirm":
			reply.Encode(fields{"jobId": offer.JobID, "digest": offer.Digest, "targetId": "unknown", "deadline": time.Now().Add(time.Minute).UnixMilli()})
		case "result":
			if !bytes.Contains(body, []byte("target_denied")) {
				t.Error("missing denial")
			}
			reply.Encode(fields{"ok": true})
		default:
			t.Error("unexpected request")
		}
	}))
	defer server.Close()
	path, c := fixture(t, server.URL)
	r := newRunner(c, path)
	r.client = server.Client()
	if err := r.pair(t.Context(), "democode"); err != nil {
		t.Fatal(err)
	}
	if err := r.restore(); err != nil {
		t.Fatal(err)
	}
	if err := r.poll(t.Context()); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	if strings.Join(sequence, ",") != "pair,poll,confirm,result" {
		t.Error("unexpected flow")
	}
	mu.Unlock()
	if r.mark(offer) != nil {
		t.Fatal("cannot persist marker")
	}
	recovered := newRunner(c, path)
	if recovered.restore() != nil || recovered.mark(offer) == nil {
		t.Fatal("replay across restart")
	}
	recovered.revision = "stale"
	if recovered.restore() == nil {
		t.Fatal("changed config accepted")
	}
}

func TestExpiredAndPinMismatch(t *testing.T) {
	path, c := fixture(t, "https://example.org")
	r := newRunner(c, path)
	j := job{TargetID: "staging"}
	if got := r.execute(context.Background(), j); got.Code != "expired" {
		t.Fatal("no expiry check")
	}
	j.Deadline = time.Now().Add(time.Minute).UnixMilli()
	if got := r.execute(t.Context(), j); got.Code != "host_key_changed" {
		t.Fatal("pin mismatch ignored")
	}
}
