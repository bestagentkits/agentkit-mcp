// Copyright AgentKit contributors. SPDX-License-Identifier: Apache-2.0
package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestLocalTaskPolicy(t *testing.T) {
	dir := t.TempDir()
	fixture := func(name, source string) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte("#!/bin/sh\n"+source+"\n"), 0700); err != nil {
			t.Fatal(err)
		}
		return path
	}
	action := task{Run: fixture("run", "echo checked >> events"), Verify: fixture("verify", "test -s events")}
	const name = "task.health"
	digest, err := action.digest(name)
	if err != nil {
		t.Fatal(err)
	}
	p := helperPolicy{Tasks: map[string]task{name: action}}
	req := helperRequest{actionRequest: actionRequest{ActionID: "probe." + name}, RequiredOS: "linux", TaskDigest: digest}
	if r := p.runTask(t.Context(), req); !r.Verified || r.After != "ready" {
		t.Fatal("probe")
	}
	req.ActionID = name
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if r := p.runTask(ctx, req); r.Code != "policy_denied" {
		t.Fatal("cancelled task")
	}
	req.ServiceID = "arbitrary"
	if r := p.runTask(t.Context(), req); r.Code != "policy_denied" {
		t.Fatal("unexpected task parameter")
	}
	req.ServiceID = ""
	if _, err := os.Stat(filepath.Join(dir, "events")); !os.IsNotExist(err) {
		t.Fatal("probe or denied action ran task")
	}
	if r := p.runTask(t.Context(), req); !r.Verified || r.After != "verified" {
		t.Fatal("failed post-check")
	}
	fixture("verify", "exit 1")
	if r := p.runTask(t.Context(), req); r.Code != "policy_denied" {
		t.Fatal("changed program accepted")
	}
	data, _ := os.ReadFile(filepath.Join(dir, "events"))
	if string(data) != "checked\n" {
		t.Fatal("unexpected duplicate execution")
	}
	req.TaskDigest, err = action.digest(name)
	if err != nil {
		t.Fatal(err)
	}
	if r := p.runTask(t.Context(), req); r.Verified || r.Code != "outcome_unknown" {
		t.Fatal("failed verification must be uncertain")
	}
	for _, bad := range []string{"task.", "other", "task.check extra", "probe.task.health"} {
		if _, err := action.digest(bad); err == nil {
			t.Fatal("invalid name accepted")
		}
	}
	for _, link := range []func(string, string) error{os.Symlink, os.Link} {
		_ = os.Remove(action.Verify)
		if err := link(action.Run, action.Verify); err != nil {
			t.Fatal(err)
		}
		if _, err := action.digest(name); err == nil {
			t.Fatal("verifier aliases the operation")
		}
	}
}
