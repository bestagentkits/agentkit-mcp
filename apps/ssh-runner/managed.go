// Copyright AgentKit contributors. SPDX-License-Identifier: Apache-2.0
package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"
)

var versionDigest = regexp.MustCompile("^[a-f0-9]{64}$")

func (r root) valid(osType string) bool {
	if !id.MatchString(r.RootID) || (!r.Read && !r.Write) || (r.Export && !r.Read) {
		return false
	}
	switch r.Backend {
	case "":
		return osType == "linux" && !r.Replace
	case "managed":
		return (osType == "linux" || osType == "windows") && (!r.Replace || r.Read && r.Write)
	default:
		return false
	}
}

// A separate SSH identity per root enforces a single local directory and policy.
// The directory and SSH connection details never cross the wire.
type filePolicy struct {
	root
	Directory string `json:"directory"`
}

type fileRequest struct {
	OS       string    `json:"os"`
	Root     root      `json:"root"`
	Tool     string    `json:"tool"`
	Args     arguments `json:"args"`
	Source   *transfer `json:"source,omitempty"`
	Deadline int64     `json:"deadline,omitempty"`
}

func (t *target) managedSession(session *ssh.Session, r root, j job) outcome {
	req := fileRequest{strings.ToLower(t.OS), r, j.Tool, j.Args, j.Source, j.Deadline}
	req.Args.ArtifactID = "" // artifact handles are scoped to the gateway
	data, err := json.Marshal(req)
	if err != nil || len(data) > 2*maxFile {
		return failure("invalid_request")
	}
	session.Stdin = bytes.NewReader(data)
	stdout, err := session.StdoutPipe()
	if err != nil {
		return failure("session_failed")
	}
	failed := failure("helper_failed")
	if j.Tool == "ssh_upload_file" {
		failed = uncertain()
	}
	if session.Start("agentkit-files-v1") != nil {
		return failed
	}
	result, err := io.ReadAll(io.LimitReader(stdout, 2*maxFile+1))
	var out outcome
	if err != nil || len(result) > 2*maxFile || session.Wait() != nil || decode(result, &out) != nil {
		return failed
	}
	if out.Status == "failed" {
		switch out.Code {
		case "path_denied", "policy_denied", "invalid_range", "version_conflict", "binary_file", "file_integrity_failed", "create_conflict", "read_failed", "write_failed", "os_mismatch", "expired":
			return failure(out.Code)
		}
	}
	if out.Status != "succeeded" || out.Code != "" || out.Result == nil {
		return failed
	}
	if j.Tool != "ssh_download_file" && out.File != nil {
		return failed
	}
	switch j.Tool {
	case "probe":
		if out.Result["os"] == req.OS && out.Result["ready"] == true {
			return success(nil)
		}
	case "ssh_download_file":
		if out.File != nil && len(out.File.Data) <= maxFile && hash(out.File.Data) == out.File.SHA256 {
			return fileRead(j, out.File.Data)
		}
	case "ssh_upload_file":
		want := managedReceipt(j)
		if out.Result["verified"] == true && out.Result["sha256"] == j.Source.SHA256 &&
			out.Result["before"] == want.Result["before"] && out.Result["after"] == want.Result["after"] &&
			out.Result["size"] == float64(len(j.Source.Data)) {
			return want
		}
	case "ssh_read_file", "ssh_list_files":
		if len(result) <= 131072 {
			return managedView(j, out.Result)
		}
	}
	return failed
}

// Accept only bounded, tool-specific fields even if the remote helper is faulty.
func managedView(j job, result fields) outcome {
	failed := failure("helper_failed")
	truncated, ok := result["truncated"].(bool)
	if !ok {
		return failed
	}
	if j.Tool == "ssh_read_file" {
		limit := j.Args.MaxBytes
		if limit == 0 {
			limit = maxText
		}
		value, textOK := result["text"].(string)
		version, versionOK := result["version"].(string)
		next := j.Args.Offset + len(value)
		if !textOK || !versionOK || len(value) > limit || next > maxFile || strings.ContainsRune(value, 0) ||
			!versionDigest.MatchString(version) || (j.Args.ExpectedVersion != "" && version != j.Args.ExpectedVersion) ||
			result["encoding"] != "utf-8" || result["nextOffset"] != float64(next) {
			return failed
		}
		return success(fields{"text": value, "version": version, "nextOffset": next, "truncated": truncated, "encoding": "utf-8"})
	}
	entries, ok := result["entries"].([]any)
	if !ok || len(entries) > maxEntries {
		return failed
	}
	for _, rawEntry := range entries {
		entry, ok := rawEntry.(fields)
		name, nameOK := entry["name"].(string)
		size, sizeOK := entry["size"].(float64)
		_, dirOK := entry["directory"].(bool)
		if !ok || len(entry) != 3 || !nameOK || !segment(name) || !sizeOK || size < 0 || !dirOK {
			return failed
		}
	}
	return success(fields{"entries": entries, "truncated": truncated})
}

func managedReceipt(j job) outcome {
	before, after := "absent", "created"
	if j.Args.Mode == "replace" {
		before, after = "present", "replaced"
	}
	return success(fields{"verified": true, "before": before, "after": after, "size": len(j.Source.Data), "sha256": j.Source.SHA256})
}

func fileHelper(ctx context.Context, policy string, in io.Reader, out io.Writer) error {
	data, err := os.ReadFile(policy)
	var p filePolicy
	if err != nil || len(data) > maxText || decode(data, &p) != nil || p.Backend != "managed" || !p.valid(runtime.GOOS) {
		return errInvalid
	}
	var req fileRequest
	input, err := io.ReadAll(io.LimitReader(in, 2*maxFile+1))
	if err != nil || len(input) > 2*maxFile || decode(input, &req) != nil {
		return errInvalid
	}
	return json.NewEncoder(out).Encode(p.handleFiles(ctx, req))
}

func (p filePolicy) handleFiles(ctx context.Context, req fileRequest) outcome {
	if req.OS != runtime.GOOS {
		return failure("os_mismatch")
	}
	if req.Root != p.root {
		return failure("policy_denied")
	}
	j := job{Tool: req.Tool, Args: req.Args, Source: req.Source, Deadline: req.Deadline}
	target := target{manifest: manifest{OS: runtime.GOOS, Roots: []root{p.root}}}
	if j.Tool != "probe" && !target.fileAllowed(j) {
		return failure("policy_denied")
	}
	if !filepath.IsAbs(p.Directory) || filepath.Clean(p.Directory) != p.Directory || strings.HasPrefix(p.Directory, `\\`) {
		return failure("path_denied")
	}
	// No symlinks or junctions in the administrator-chosen path to the jail.
	for name := p.Directory; ; name = filepath.Dir(name) {
		info, err := os.Lstat(name)
		if err != nil || !info.IsDir() || isReparse(info) {
			return failure("path_denied")
		}
		if name == filepath.Dir(name) {
			break
		}
	}
	dir, err := os.OpenRoot(p.Directory)
	if err != nil {
		return failure("path_denied")
	}
	defer dir.Close()
	if !privateEntry(dir, ".", true) {
		return failure("path_denied")
	}
	// The lock is provisioned once. Probes and read-only operations never create files.
	if p.Write {
		if !privateEntry(dir, ".ak.lock", false) {
			return failure("path_denied")
		}
		lock, err := dir.Open(".ak.lock")
		if err != nil {
			return failure("path_denied")
		}
		defer lock.Close()
		if !acquireLock(lock) {
			return failure("write_failed")
		}
	}
	if j.Tool == "probe" {
		return success(fields{"os": runtime.GOOS, "ready": true})
	}
	name := filepath.FromSlash(j.Args.Path)
	parent := "."
	parts := strings.Split(j.Args.Path, "/")
	for _, part := range parts[:len(parts)-1] {
		parent = filepath.Join(parent, part)
		if !privateEntry(dir, parent, true) {
			return failure("path_denied")
		}
	}
	switch j.Tool {
	case "ssh_list_files":
		return managedList(dir, name)
	case "ssh_upload_file":
		return managedWrite(ctx, dir, name, j)
	default:
		data, ok := managedRead(dir, name)
		if !ok {
			return failure("read_failed")
		}
		return fileRead(j, data)
	}
}

func managedList(dir *os.Root, name string) outcome {
	if !privateEntry(dir, name, true) {
		return failure("path_denied")
	}
	f, err := dir.Open(name)
	if err != nil {
		return failure("read_failed")
	}
	defer f.Close()
	entries, err := f.ReadDir(4 * maxEntries)
	if err != nil && err != io.EOF {
		return failure("read_failed")
	}
	listed := []fields{}
	truncated := len(entries) == 4*maxEntries
	for _, e := range entries {
		if !segment(e.Name()) || !privateEntry(dir, filepath.Join(name, e.Name()), e.IsDir()) {
			continue
		}
		info, err := dir.Lstat(filepath.Join(name, e.Name()))
		if err != nil {
			continue
		}
		if len(listed) == maxEntries {
			truncated = true
			break
		}
		listed = append(listed, fields{"name": e.Name(), "size": info.Size(), "directory": info.IsDir()})
	}
	return success(fields{"entries": listed, "truncated": truncated})
}

func managedRead(dir *os.Root, name string) ([]byte, bool) {
	if !privateEntry(dir, name, false) {
		return nil, false
	}
	f, err := dir.Open(name)
	if err != nil {
		return nil, false
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxFile+1))
	return data, err == nil && len(data) <= maxFile
}

// The only writer is this root's forced helper, and every instance takes the
// same OS lock before checking the destination or publishing a staged file.
func managedWrite(ctx context.Context, dir *os.Root, name string, j job) outcome {
	var nonce [24]byte
	rand.Read(nonce[:])
	tmp := filepath.Join(filepath.Dir(name), ".ak-"+raw.EncodeToString(nonce[:]))
	f, err := dir.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return failure("write_failed")
	}
	defer dir.Remove(tmp)
	n, err := f.Write(j.Source.Data)
	if err == nil {
		err = f.Sync()
	}
	if f.Close() != nil || err != nil || n != len(j.Source.Data) {
		return failure("write_failed")
	}
	if data, ok := managedRead(dir, tmp); !ok || hash(data) != j.Source.SHA256 {
		return failure("file_integrity_failed")
	}
	replace := j.Args.Mode == "replace"
	if replace {
		data, ok := managedRead(dir, name)
		if !ok || hash(data) != j.Args.ExpectedVersion {
			return failure("version_conflict")
		}
	}
	if ctx.Err() != nil || j.Deadline != 0 && time.Now().UnixMilli() >= j.Deadline {
		return failure("expired")
	}
	if replace {
		if dir.Rename(tmp, name) != nil {
			return failure("write_failed")
		}
	} else {
		if err := dir.Link(tmp, name); err != nil {
			if os.IsExist(err) {
				return failure("create_conflict")
			}
			return failure("write_failed")
		}
		if dir.Remove(tmp) != nil {
			return uncertain()
		}
	}
	if data, ok := managedRead(dir, name); !ok || hash(data) != j.Source.SHA256 {
		return uncertain()
	}
	return managedReceipt(j)
}
