// Copyright AgentKit contributors. SPDX-License-Identifier: Apache-2.0
package main

import (
	"context"
	"os"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

// Only the disposable loopback fixture can arm this test. Its restricted
// account has start/stop rights on the throwaway demo service alone.
func windowsFixture(t *testing.T) target {
	t.Helper()
	if os.Getenv("AK_TEST_WINDOWS") != "1" || os.Getenv("AK_TEST_SVC_USER") != "aksshfixture" {
		t.Skip("run testdata/windows.ps1 in a disposable Windows Server VM")
	}
	rawKey, err := os.ReadFile("client")
	if err != nil {
		t.Fatal("missing fixture identity")
	}
	signer, err := ssh.ParsePrivateKey(rawKey)
	if err != nil {
		t.Fatal("bad fixture identity")
	}
	pub, err := os.ReadFile("host.pub")
	if err != nil {
		t.Fatal("missing fixture host pin")
	}
	k, _, _, _, err := ssh.ParseAuthorizedKey(pub)
	if err != nil {
		t.Fatal("bad host pin")
	}
	return target{
		manifest: manifest{
			TargetID: "win", OS: "Windows", HostKey: ssh.FingerprintSHA256(k),
			Actions: []action{
				{"system.summary", nil}, {"disk.usage", nil},
				{"service.status", []string{"demo", "readonly"}},
				{"service.restart", []string{"demo"}},
			},
		},
		Address: "127.0.0.1:23172", Helper: &credential{User: os.Getenv("AK_TEST_SVC_USER"), signer: signer},
	}
}

func windowsAction(t *testing.T, dst target, action, service string) outcome {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 35*time.Second)
	defer cancel()
	a := arguments{ActionID: action}
	a.Params.ServiceID = service
	return dst.dispatch(ctx, job{Tool: "ssh_run_action", Args: a})
}

// The PowerShell harness checks the service PID is unchanged after this test.
func TestWindowsOpenSSH(t *testing.T) {
	dst := windowsFixture(t)
	wrong := dst
	wrong.HostKey = "mismatch"
	if got := windowsAction(t, wrong, "system.summary", ""); got.Code != "host_key_changed" {
		t.Fatal("pin check failed", got.Code)
	}
	if err := (&config{Targets: []target{dst}}).preflight(t.Context()); err != nil {
		t.Fatal(err)
	}
	if v := windowsAction(t, dst, "system.summary", ""); v.Result["os"] != "windows" || v.Result["verified"] != true {
		t.Fatal("wrong platform or missing evidence", v.Code)
	}
	if v := windowsAction(t, dst, "service.status", "demo"); v.Result["after"] != "running" || v.Result["verified"] != true {
		t.Fatal("disposable service not running", v.Code)
	}
	if _, err := os.Lstat("redirect"); err != nil {
		t.Fatal("missing fixture junction")
	}
	dst.Roots = []root{{RootID: "test", Read: true, Export: true, Write: true}}
	for _, tool := range []string{"ssh_read_file", "ssh_list_files", "ssh_upload_file", "ssh_download_file"} {
		if got := dst.dispatch(t.Context(), job{Tool: tool, Args: arguments{RootID: "test", Path: "redirect"}}); got.Code != "policy_denied" {
			t.Fatal(tool, "must reject unmanaged Windows roots before SSH")
		}
	}
	// The same disposable service is also mapped to a read-only alias. Exercise
	// the runner deny, then let it through to check the helper deny independently.
	if got := windowsAction(t, dst, "service.restart", "readonly"); got.Code != "policy_denied" {
		t.Fatal("runner did not deny restart", got.Code)
	}
	dst.Actions = []action{{"service.restart", []string{"readonly"}}}
	if got := windowsAction(t, dst, "service.restart", "readonly"); got.Code != "policy_denied" {
		t.Fatal("read-only helper did not deny restart", got.Code)
	}
}

// The PowerShell harness independently verifies the SCM PID changed.
func TestWindowsServiceRestart(t *testing.T) {
	dst := windowsFixture(t)
	v := windowsAction(t, dst, "service.restart", "demo")
	if v.Status != "succeeded" || v.Result["before"] != "running" || v.Result["after"] != "running" || v.Result["verified"] != true {
		t.Fatal("missing verified running-to-running receipt", v.Status, v.Code)
	}
	if got := windowsAction(t, dst, "service.status", "demo"); got.Result["after"] != "running" || got.Result["verified"] != true {
		t.Fatal("independent status check failed", got.Code)
	}
}

// Exercise an operator-defined task with separate fixed executables. The
// verification binary succeeds only after the task creates the fixture marker.
func TestWindowsTask(t *testing.T) {
	dst := windowsFixture(t)
	const name = "task.marker"
	spec := task{Run: "C:\\aksshfixture\\mark.exe", Verify: "C:\\aksshfixture\\check.exe"}
	digest, err := spec.digest(name)
	if err != nil {
		t.Fatal("marker executables unavailable")
	}
	dst.Actions = []action{{name, nil}}
	dst.TaskDigests = map[string]string{name: digest}
	if err := (&config{Targets: []target{dst}}).preflight(t.Context()); err != nil {
		t.Fatal(err)
	}
	if v := windowsAction(t, dst, name, ""); v.Code != "policy_denied" {
		t.Fatal("missing task digest allowed")
	}
	if _, err := os.Lstat("run/marker"); !os.IsNotExist(err) {
		t.Fatal("probe or denied task wrote to disk")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 35*time.Second)
	defer cancel()
	v := dst.dispatch(ctx, job{Tool: "ssh_run_action", Args: arguments{ActionID: name, TaskDigest: digest}})
	if v.Status != "succeeded" || v.Result["before"] != "ready" || v.Result["after"] != "verified" || v.Result["verified"] != true {
		t.Fatal("task verification failed", v.Status, v.Code)
	}
	if b, err := os.ReadFile("run/marker"); err != nil || string(b) != "ok" {
		t.Fatal("task effect missing")
	}
}
