// Copyright AgentKit contributors. SPDX-License-Identifier: Apache-2.0
package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func localPolicy(t *testing.T) filePolicy {
	t.Helper()
	dir := t.TempDir()
	if os.Chmod(dir, 0700) != nil || os.WriteFile(filepath.Join(dir, ".ak.lock"), nil, 0600) != nil {
		t.Fatal("fixture setup")
	}
	return filePolicy{root: fixtureRoot(), Directory: dir}
}

func managedUpload(p filePolicy, data, expected string) fileRequest {
	a := arguments{RootID: p.RootID, Path: "example.txt", Mode: "create"}
	if expected != "" {
		a.Mode = "replace"
		a.ExpectedVersion = expected
	}
	return fileRequest{Root: p.root, OS: "linux", Tool: "ssh_upload_file", Args: a, Source: &transfer{[]byte(data), hash([]byte(data))}}
}

func TestManagedRules(t *testing.T) {
	p := localPolicy(t)
	dst := target{manifest: manifest{OS: "Linux", Roots: []root{p.root}}}
	r := managedUpload(p, "value", hash([]byte("old")))
	j := job{Tool: r.Tool, Args: r.Args, Source: r.Source}
	if !dst.fileAllowed(j) {
		t.Fatal("valid managed request blocked")
	}
	for _, bad := range []string{"", "abc", hash([]byte("valid")) + "0"} {
		invalid := j
		invalid.Args.ExpectedVersion = bad
		if dst.fileAllowed(invalid) {
			t.Fatal("invalid version accepted")
		}
	}
	dst.Roots[0].Replace = false
	if dst.fileAllowed(j) {
		t.Fatal("replace not granted")
	}
	dst.Roots[0].Backend = ""
	dst.Roots[0].Replace = true
	if dst.fileAllowed(j) || dst.Roots[0].valid("linux") {
		t.Fatal("SFTP replacement allowed")
	}
	dst.Roots[0].Replace = false
	if dst.Roots[0].valid("windows") {
		t.Fatal("Windows SFTP cannot enforce root confinement")
	}
	if !p.root.valid("windows") {
		t.Fatal("Windows managed files should be accepted")
	}
	policyPath := filepath.Join(t.TempDir(), "policy.json")
	data, err := json.Marshal(p)
	if err != nil || os.WriteFile(policyPath, data, 0600) != nil {
		t.Fatal("policy setup")
	}
	var out bytes.Buffer
	if fileHelper(t.Context(), policyPath, bytes.NewBufferString(`{"tool":"probe","directory":"test"}`), &out) == nil {
		t.Fatal("unrecognized input accepted")
	}
	probe := fileRequest{Tool: "probe", OS: "linux", Root: p.root}
	payload, _ := json.Marshal(probe)
	if fileHelper(t.Context(), policyPath, bytes.NewReader(payload), &out) != nil || !bytes.Contains(out.Bytes(), []byte(`"ready":true`)) {
		t.Fatal("preflight denied")
	}
	probe.Root.Write = false
	if p.handleFiles(t.Context(), probe).Code != "policy_denied" {
		t.Fatal("policy drift accepted")
	}
	probe.Root = p.root
	probe.OS = "windows"
	if p.handleFiles(t.Context(), probe).Code != "os_mismatch" {
		t.Fatal("wrong helper platform accepted")
	}
}

func TestManagedRootBoundaries(t *testing.T) {
	p := localPolicy(t)
	upload := managedUpload(p, "value", "")
	privatePath := filepath.Join(p.Directory, "private")
	if os.WriteFile(privatePath, []byte("example"), 0600) != nil ||
		os.Link(privatePath, filepath.Join(p.Directory, "second")) != nil ||
		os.Symlink(privatePath, filepath.Join(p.Directory, "link")) != nil ||
		os.Symlink(p.Directory, filepath.Join(p.Directory, "redirect")) != nil ||
		os.WriteFile(filepath.Join(p.Directory, "public"), []byte("example"), 0644) != nil ||
		os.Chmod(filepath.Join(p.Directory, "public"), 0644) != nil {
		t.Fatal("fixture setup")
	}
	for _, path := range []string{"private", "second", "link", "redirect/private", "public", "../private", ".ak.lock", "file:stream", "/tmp/example"} {
		for _, tool := range []string{"ssh_read_file", "ssh_download_file", "ssh_upload_file"} {
			call := managedUpload(p, "value", hash([]byte("example")))
			call.Args.Path = path
			call.Tool = tool
			if p.handleFiles(t.Context(), call).Status != "failed" {
				t.Fatalf("invalid path accepted for %s", tool)
			}
		}
	}
	upload.Deadline = time.Now().Add(-time.Minute).UnixMilli()
	if p.handleFiles(t.Context(), upload).Code != "expired" {
		t.Fatal("expired upload allowed")
	}
	if _, err := os.Stat(filepath.Join(p.Directory, upload.Args.Path)); !os.IsNotExist(err) {
		t.Fatal("expired file landed")
	}
	if os.Chmod(p.Directory, 0755) != nil || p.handleFiles(t.Context(), upload).Code != "path_denied" {
		t.Fatal("unconfined root accepted")
	}
}

func TestManagedSingleWriter(t *testing.T) {
	p := localPolicy(t)
	old := managedUpload(p, "first", "")
	lockPath := filepath.Join(p.Directory, ".ak.lock")
	f, err := os.Open(lockPath)
	if err != nil || !acquireLock(f) {
		t.Fatal("fixture lock failed")
	}
	if p.handleFiles(t.Context(), old).Code != "write_failed" {
		t.Fatal("operation bypassed another writer's lock")
	}
	f.Close()
	if p.handleFiles(t.Context(), old).Status != "succeeded" {
		t.Fatal("create failed")
	}
	start := make(chan struct{})
	result := make(chan outcome, 2)
	for _, value := range []string{"version A", "version B"} {
		go func() { <-start; result <- p.handleFiles(t.Context(), managedUpload(p, value, old.Source.SHA256)) }()
	}
	close(start)
	won := 0
	for range 2 {
		v := <-result
		if v.Status == "succeeded" {
			won++
		} else if v.Code != "version_conflict" && v.Code != "write_failed" {
			t.Fatal("unexpected writer error", v.Code)
		}
	}
	if won != 1 {
		t.Fatal("concurrent writers published against the same version")
	}
	if p.handleFiles(t.Context(), managedUpload(p, "version C", old.Source.SHA256)).Code != "version_conflict" {
		t.Fatal("stale version accepted")
	}
	if os.Remove(lockPath) != nil || p.handleFiles(t.Context(), old).Code != "path_denied" {
		t.Fatal("missing lock accepted")
	}
}

func TestManagedResponses(t *testing.T) {
	j := job{Tool: "ssh_read_file", Args: arguments{MaxBytes: 3}}
	result := fields{"version": hash([]byte("abc")), "text": "abc", "encoding": "utf-8", "truncated": false, "nextOffset": float64(3), "extra": "test"}
	resp := managedView(j, result)
	if resp.Status != "succeeded" || resp.Result["extra"] != nil {
		t.Fatal("read response not scoped")
	}
	j.Args.MaxBytes = 2
	if managedView(j, result).Code != "helper_failed" {
		t.Fatal("oversized snippet accepted")
	}
	result = fields{"truncated": false, "entries": []any{fields{"name": "../test", "size": float64(1), "directory": false}}}
	if managedView(job{Tool: "ssh_list_files"}, result).Code != "helper_failed" {
		t.Fatal("malformed entry accepted")
	}
}
