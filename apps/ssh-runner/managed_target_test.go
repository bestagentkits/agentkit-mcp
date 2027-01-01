// Copyright AgentKit contributors. SPDX-License-Identifier: Apache-2.0
package main

import (
	"context"
	"testing"
	"time"
)

func fixtureRoot() root {
	return root{RootID: "project", Backend: "managed", Read: true, Write: true, Replace: true, Export: true}
}

func TestWindowsManagedFiles(t *testing.T) {
	dst := windowsFixture(t)
	dst.Roots = []root{fixtureRoot()}
	dst.SFTP = map[string]credential{"project": *dst.Helper}
	dst.Helper = nil
	dst.Actions = nil
	checkManagedFiles(t, dst)
}

// Both disposable OpenSSH fixtures exercise the real forced helper.
func checkManagedFiles(t *testing.T, dst target) {
	t.Helper()
	c := config{Targets: []target{dst}}
	ctx, cancel := context.WithTimeout(t.Context(), 55*time.Second)
	defer cancel()
	if err := c.preflight(ctx); err != nil {
		t.Fatal(err)
	}
	call := func(tool string, a arguments, body string, want string) outcome {
		t.Helper()
		j := job{Tool: tool, Args: a}
		if tool == "ssh_upload_file" {
			j.Source = &transfer{[]byte(body), hash([]byte(body))}
		}
		v := dst.dispatch(ctx, j)
		if (want == "" && v.Status != "succeeded") || v.Code != want {
			t.Fatalf("%s returned %s %s, wanted %q", tool, v.Status, v.Code, want)
		}
		return v
	}
	a := arguments{RootID: "project", Path: "."}
	list := call("ssh_list_files", a, "", "")
	if entries, ok := list.Result["entries"].([]any); !ok || len(entries) != 0 {
		t.Fatal("private directory listing exposed hidden, linked or public files")
	}
	a.Path = "public.txt"
	call("ssh_read_file", a, "", "read_failed")
	a.Path = "redirect/test.txt"
	call("ssh_upload_file", a, "ignored", "path_denied")
	a.Path = "test.txt"
	created := call("ssh_upload_file", a, "alpha", "")
	if created.Result["after"] != "created" {
		t.Fatal("missing creation evidence")
	}
	call("ssh_upload_file", a, "conflict", "create_conflict")
	before := call("ssh_read_file", a, "", "")
	if before.Result["text"] != "alpha" || before.Result["version"] != hash([]byte("alpha")) {
		t.Fatal("managed read failure")
	}
	a.Mode = "replace"
	a.ExpectedVersion = hash([]byte("alpha"))
	after := call("ssh_upload_file", a, "beta", "")
	if after.Result["before"] != "present" || after.Result["after"] != "replaced" {
		t.Fatal("missing replacement evidence")
	}
	call("ssh_upload_file", a, "ignored", "version_conflict")
	a.Mode = ""
	a.ExpectedVersion = hash([]byte("beta"))
	download := call("ssh_download_file", a, "", "")
	if download.File == nil || string(download.File.Data) != "beta" {
		t.Fatal("managed download mismatch")
	}
}
