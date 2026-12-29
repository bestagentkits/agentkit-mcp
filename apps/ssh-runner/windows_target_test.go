// Copyright AgentKit contributors. SPDX-License-Identifier: Apache-2.0
package main

import (
	"context"
	"os"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

// Only run against the isolated Windows loopback fixture. No general shell or
// service write is involved. A different host key must fail before authentication.
func TestWindowsOpenSSH(t *testing.T) {
	if os.Getenv("AK_TEST_WINDOWS") != "1" {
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
	dst := target{manifest: manifest{TargetID: "win", OS: "Windows", HostKey: "mismatch", Actions: []action{{"system.summary", nil}, {"disk.usage", nil}, {"service.status", []string{"events"}}, {"service.restart", []string{"events"}}}}, Address: "127.0.0.1:23172", Helper: &credential{User: os.Getenv("USERNAME"), signer: signer}}
	call := func(action string) outcome {
		ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
		defer cancel()
		a := arguments{ActionID: action}
		if action == "service.status" || action == "service.restart" {
			a.Params.ServiceID = "events"
		}
		return dst.dispatch(ctx, job{Tool: "ssh_run_action", Args: a})
	}
	if got := call("system.summary"); got.Code != "host_key_changed" {
		t.Fatal("pin check failed", got.Code)
	}
	dst.HostKey = ssh.FingerprintSHA256(k)
	for _, id := range []string{"system.summary", "disk.usage", "service.status"} {
		v := call(id)
		if v.Status != "succeeded" || v.Result["verified"] != true {
			t.Fatal(id, v.Status, v.Code)
		}
		if id == "system.summary" && v.Result["os"] != "windows" {
			t.Fatal("wrong target platform")
		}
	}
	if _, err := os.Lstat("redirect"); err != nil {
		t.Fatal("missing fixture junction")
	}
	dst.Roots = []root{{RootID: "test", Read: true, Export: true, Write: true}}
	for _, tool := range []string{"ssh_read_file", "ssh_list_files", "ssh_upload_file", "ssh_download_file"} {
		if got := dst.dispatch(t.Context(), job{Tool: tool, Args: arguments{RootID: "test", Path: "redirect"}}); got.Code != "policy_denied" {
			t.Fatal(tool, "must reject Windows roots before SSH")
		}
	}
	if got := call("service.restart"); got.Code != "policy_denied" {
		t.Fatal("read-only helper did not deny restart", got.Code)
	}
}
