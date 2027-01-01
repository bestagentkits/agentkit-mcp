// Copyright AgentKit contributors. SPDX-License-Identifier: Apache-2.0
package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Only runs in the private Docker network built by testdata/integration.sh.
func TestOpenSSH(t *testing.T) {
	addr := os.Getenv("SSH_FIXTURE")
	if addr == "" {
		t.Skip("use testdata/integration.sh")
	}
	pin := os.Getenv("SSH_FIXTURE_PIN")
	c := config{Gateway: "https://example.org", Targets: []target{{
		manifest: manifest{
			TargetID: "test", Environment: "test", OS: "Linux", Alias: "fixture", HostKey: pin,
			Roots:   []root{{RootID: "inbox", Read: true, Write: true, Export: true}, fixtureRoot()},
			Actions: []action{{"system.summary", nil}, {"disk.usage", nil}, {"service.status", []string{"demo"}}, {"service.restart", []string{"demo"}}},
		},
		Address: addr,
		SFTP:    map[string]credential{"inbox": {User: "transfer", IdentityFile: "/test/transfer"}, "project": {User: "managed", IdentityFile: "/test/managed"}},
		Helper:  &credential{User: "operations", IdentityFile: "/test/operations"},
	}}}
	cfg := filepath.Join(t.TempDir(), "runner.json")
	data, err := json.Marshal(c)
	if err != nil || os.WriteFile(cfg, data, 0600) != nil {
		t.Fatal("fixture setup")
	}
	c, err = loadConfig(cfg)
	if err != nil {
		t.Fatal(err)
	}
	// These isolated targets have no service manager. No unavailable action
	// or denied restart is ever advertised. The read-only probe creates no files.
	if err := c.preflight(t.Context()); err == nil || !strings.Contains(err.Error(), "service.status") {
		t.Fatalf("service manager absence not detected: %v", err)
	}
	target := c.Targets[0]
	managed := target
	managed.Roots = []root{fixtureRoot()}
	managed.Actions = nil
	checkManagedFiles(t, managed)
	c.Targets[0].Actions = target.Actions[3:]
	if err := c.preflight(t.Context()); err == nil || !strings.Contains(err.Error(), "policy_denied") {
		t.Fatalf("restart policy denial not detected: %v", err)
	}
	c.Targets[0].Actions = target.Actions[:2]
	if err := c.preflight(t.Context()); err != nil {
		t.Fatal(err)
	}
	c.Targets[0].OS = "Windows"
	c.Targets[0].Roots = nil
	if err := c.preflight(t.Context()); err == nil || !strings.Contains(err.Error(), "os_mismatch") {
		t.Fatalf("mismatched helper OS not detected: %v", err)
	}
	call := func(tool string, args arguments, file *transfer, status string) outcome {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), 6*time.Second)
		defer cancel()
		v := target.dispatch(ctx, job{Tool: tool, Args: args, Source: file})
		if v.Status != status {
			t.Fatalf("%s got %s %s, want %s", tool, v.Status, v.Code, status)
		}
		return v
	}
	summary := arguments{ActionID: "system.summary"}
	target.HostKey = "changed"
	if call("ssh_run_action", summary, nil, "failed").Code != "host_key_changed" {
		t.Fatal("host key not pinned")
	}
	target.HostKey = pin
	if call("ssh_run_action", summary, nil, "succeeded").Result["os"] != "linux" {
		t.Fatal("incorrect os")
	}
	call("ssh_run_action", arguments{ActionID: "disk.usage"}, nil, "succeeded")
	a := arguments{ActionID: "service.status"}
	a.Params.ServiceID = "demo"
	if call("ssh_run_action", a, nil, "failed").Code != "unsupported_capability" {
		t.Fatal("no systemd expected")
	}
	a.ActionID = "service.restart"
	if call("ssh_run_action", a, nil, "failed").Code != "policy_denied" {
		t.Fatal("target allowlist not enforced")
	}
	root := arguments{Path: "inbox", RootID: "inbox"}
	list := call("ssh_list_files", root, nil, "succeeded")
	if len(list.Result["entries"].([]fields)) != 1 {
		t.Fatal("links should be omitted")
	}
	root.Path = "inbox/link"
	call("ssh_read_file", root, nil, "failed")
	root.Path = "inbox/read.txt"
	got := call("ssh_read_file", root, nil, "succeeded")
	if got.Result["text"] != "Alpha, β\n" {
		t.Fatal("unexpected read")
	}
	root.ExpectedVersion = "stale"
	call("ssh_download_file", root, nil, "failed")
	root.ExpectedVersion = ""
	root.Path = "inbox/uploaded.txt"
	b := []byte(strings.Repeat("x", maxFile))
	file := &transfer{b, hash(b)}
	call("ssh_upload_file", root, file, "succeeded")
	call("ssh_upload_file", root, &transfer{[]byte("new"), hash([]byte("new"))}, "failed")
	download := call("ssh_download_file", root, nil, "succeeded")
	if download.File == nil || hash(download.File.Data) != file.SHA256 {
		t.Fatal("digest mismatch")
	}
}
