// Copyright AgentKit contributors. SPDX-License-Identifier: Apache-2.0
//go:build linux

package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

// This fixture has one loopback OpenSSH account and one disposable sleep unit.
// A local TLS gateway stub withholds confirmation until the approval step.
func TestSystemdOpenSSH(t *testing.T) {
	unit := os.Getenv("AK_TEST_SYSTEMD")
	if unit == "" {
		t.Skip("use testdata/systemd.sh in a disposable VM")
	}
	if !regexp.MustCompile(`^ak-ssh-fixture-[A-Za-z0-9]{8}\.service$`).MatchString(unit) {
		t.Fatal("unsafe fixture unit")
	}
	key, err := os.ReadFile("client")
	if err != nil {
		t.Fatal("missing fixture key")
	}
	signer, err := ssh.ParsePrivateKey(key)
	if err != nil {
		t.Fatal("invalid fixture key")
	}
	pub, err := os.ReadFile("host.pub")
	if err != nil {
		t.Fatal("missing fixture pin")
	}
	host, _, _, _, err := ssh.ParseAuthorizedKey(pub)
	if err != nil {
		t.Fatal("invalid fixture pin")
	}
	targetHost := target{
		manifest: manifest{TargetID: "linux", OS: "Linux", HostKey: ssh.FingerprintSHA256(host),
			Actions: []action{{"service.status", []string{"demo"}}, {"service.restart", []string{"demo"}}}},
		Address: "127.0.0.1:23173", Helper: &credential{User: os.Getenv("AK_FIXTURE_USER"), signer: signer},
	}
	ctx, cancel := context.WithTimeout(t.Context(), 75*time.Second)
	defer cancel()
	pid := func() int {
		t.Helper()
		b, err := exec.CommandContext(ctx, "/usr/bin/systemctl", "show", "--property=MainPID", "--value", "--", unit).Output()
		n, e := strconv.Atoi(strings.TrimSpace(string(b)))
		if err != nil || e != nil || n < 1 {
			t.Fatal("test service has no main PID")
		}
		return n
	}
	checkStatus := func() {
		t.Helper()
		a := arguments{ActionID: "service.status"}
		a.Params.ServiceID = "demo"
		v := targetHost.dispatch(ctx, job{Tool: "ssh_run_action", Args: a})
		if v.Status != "succeeded" || v.Result["after"] != "running" || v.Result["verified"] != true {
			t.Fatal("service.status", v.Status, v.Code)
		}
	}
	j := job{claim: claim{"fixture", hash([]byte(unit))}, TargetID: targetHost.TargetID, HostKey: targetHost.HostKey, Tool: "ssh_run_action"}
	j.Args.ActionID = "service.restart"
	j.Args.Params.ServiceID = "demo"
	var approved atomic.Bool
	receipt := make(chan outcome, 1)
	gateway := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		out := json.NewEncoder(w)
		switch r.URL.Path {
		case "/api/v1/ssh/runner/pair":
			out.Encode(fields{"ok": true})
		case "/api/v1/ssh/runner/poll":
			out.Encode(j.claim)
		case "/api/v1/ssh/runner/confirm":
			if !approved.Load() {
				w.WriteHeader(http.StatusForbidden)
				return
			}
			confirmed := j
			confirmed.Deadline = time.Now().Add(time.Minute).UnixMilli()
			out.Encode(confirmed)
		case "/api/v1/ssh/runner/heartbeat":
			out.Encode(fields{"cancel": false})
		case "/api/v1/ssh/runner/result":
			var result outcome
			if json.NewDecoder(r.Body).Decode(&result) != nil {
				t.Error("bad receipt")
				w.WriteHeader(400)
				return
			}
			receipt <- result
			out.Encode(fields{"ok": true})
		default:
			t.Error("unexpected endpoint")
			w.WriteHeader(404)
		}
	}))
	defer gateway.Close()
	r := newRunner(config{Targets: []target{targetHost}, Gateway: gateway.URL}, t.TempDir()+"/runner")
	r.client = gateway.Client()
	before := pid()
	if err := r.preflight(ctx); err != nil {
		t.Fatal(err)
	}
	checkStatus()
	if err := r.pair(ctx, "fixture"); err != nil {
		t.Fatal(err)
	}
	if err := r.poll(ctx); err == nil || pid() != before || len(receipt) != 0 {
		t.Fatal("a probe or unapproved job changed the service")
	}
	approved.Store(true)
	if err := r.poll(ctx); err != nil {
		t.Fatal(err)
	}
	got := <-receipt
	after := pid()
	if before == after || got.Status != "succeeded" || got.Result["before"] != "running" || got.Result["after"] != "running" || got.Result["verified"] != true {
		t.Fatalf("restart not verified, status=%s code=%s initial PID=%d observed PID=%d", got.Status, got.Code, before, after)
	}
	checkStatus()
	t.Logf("verified restart on disposable unit, running PID %d to running PID %d", before, after)
}
