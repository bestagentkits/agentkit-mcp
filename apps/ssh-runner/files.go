// Copyright AgentKit contributors. SPDX-License-Identifier: Apache-2.0
package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"io"
	"os"
	"path"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/pkg/sftp"
)

var deviceName = regexp.MustCompile(`(?i)^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$`)

// Portable relative paths only. Every root gets its own OS identity and
// server-enforced SFTP jail. No path rewriting, hidden names or alternate streams.
func segment(s string) bool {
	base, _, _ := strings.Cut(s, ".")
	if !utf8.ValidString(s) || s == "" || len(s) > 255 || strings.HasPrefix(s, ".") || s != strings.TrimSpace(s) ||
		strings.HasSuffix(s, ".") || deviceName.MatchString(strings.TrimSpace(base)) || strings.ContainsAny(s, `/\:*?"<>|~`) {
		return false
	}
	for _, r := range s {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return false
		}
	}
	return true
}

func validPath(p string, listing bool) bool {
	if p == "." && listing {
		return true
	}
	if len(p) > 512 {
		return false
	}
	for _, s := range strings.Split(p, "/") {
		if !segment(s) {
			return false
		}
	}
	return true
}

func (t *target) fileAllowed(j job) bool {
	a := j.Args
	if !validPath(a.Path, j.Tool == "ssh_list_files") {
		return false
	}
	for _, r := range t.Roots {
		if r.RootID != a.RootID || !r.valid(strings.ToLower(t.OS)) {
			continue
		}
		switch j.Tool {
		case "ssh_read_file":
			return r.Read && a.Offset >= 0 && a.Offset <= maxFile && a.MaxBytes >= 0 && a.MaxBytes <= maxText
		case "ssh_list_files":
			return r.Read
		case "ssh_download_file":
			return r.Read && r.Export
		case "ssh_upload_file":
			if !r.Write || j.Source == nil || len(j.Source.Data) > maxFile || hash(j.Source.Data) != j.Source.SHA256 {
				return false
			}
			if a.Mode == "replace" {
				return r.Replace && versionDigest.MatchString(a.ExpectedVersion)
			}
			return (a.Mode == "" || a.Mode == "create") && a.ExpectedVersion == ""
		}
	}
	return false
}

func safeParent(fs *sftp.Client, p string) bool {
	parent := path.Dir(p)
	for parent != "/" {
		info, err := fs.Lstat(parent)
		if err != nil || !info.IsDir() {
			return false
		}
		parent = path.Dir(parent)
	}
	return true
}

func readRegular(fs *sftp.Client, p string) ([]byte, bool) {
	info, err := fs.Lstat(p)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxFile {
		return nil, false
	}
	f, err := fs.Open(p)
	if err != nil {
		return nil, false
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxFile+1))
	if err != nil || len(data) > maxFile || int64(len(data)) != info.Size() {
		return nil, false
	}
	after, err := f.Stat()
	if err != nil || !after.Mode().IsRegular() || info.Size() != after.Size() || !after.ModTime().Equal(info.ModTime()) {
		return nil, false
	}
	return data, true
}

func files(ctx context.Context, fs *sftp.Client, j job) outcome {
	a := j.Args
	p := path.Join("/", a.Path)
	if !safeParent(fs, p) {
		return failure("path_denied")
	}
	switch j.Tool {
	case "ssh_upload_file":
		return createOnly(ctx, fs, p, j.Source)
	case "ssh_list_files":
		info, err := fs.Lstat(p)
		if err != nil || !info.IsDir() {
			return failure("path_denied")
		}
		entries, err := fs.ReadDirContext(ctx, p)
		if err != nil {
			return failure("read_failed")
		}
		listed := []fields{}
		truncated := false
		for _, e := range entries {
			if !segment(e.Name()) || (!e.Mode().IsRegular() && !e.IsDir()) {
				continue
			}
			if len(listed) == maxEntries {
				truncated = true
				break
			}
			listed = append(listed, fields{"name": e.Name(), "size": e.Size(), "directory": e.IsDir()})
		}
		return success(fields{"entries": listed, "truncated": truncated})
	case "ssh_read_file", "ssh_download_file":
		data, ok := readRegular(fs, p)
		if !ok {
			return failure("read_failed")
		}
		return fileRead(j, data)
	default:
		return failure("unsupported_capability")
	}
}

func fileRead(j job, data []byte) outcome {
	a := j.Args
	version := hash(data)
	if a.ExpectedVersion != "" && a.ExpectedVersion != version {
		return failure("version_conflict")
	}
	if j.Tool == "ssh_download_file" {
		out := success(fields{"size": len(data), "sha256": version, "verified": true})
		out.File = &transfer{data, version}
		return out
	}
	if !utf8.Valid(data) || bytes.IndexByte(data, 0) != -1 {
		return failure("binary_file")
	}
	if a.Offset > len(data) || (a.Offset < len(data) && !utf8.RuneStart(data[a.Offset])) {
		return failure("invalid_range")
	}
	n := a.MaxBytes
	if n == 0 {
		n = maxText
	}
	end := min(a.Offset+n, len(data))
	// Encoded control characters can exceed the gateway's result envelope.
	for {
		encoded, _ := json.Marshal(string(data[a.Offset:end]))
		if len(encoded) < 120*1024 {
			break
		}
		end = a.Offset + (end-a.Offset)/2
	}
	for end > a.Offset && end < len(data) && !utf8.RuneStart(data[end]) {
		end--
	}
	if end == a.Offset && end < len(data) {
		return failure("invalid_range")
	}
	return success(fields{"text": string(data[a.Offset:end]), "version": version, "nextOffset": end, "truncated": end < len(data), "encoding": "utf-8"})
}

// hardlink@openssh.com publishes a complete file atomically only if the destination
// is absent. Never fall back to POSIX rename, which can overwrite another writer.
func createOnly(ctx context.Context, fs *sftp.Client, p string, source *transfer) outcome {
	if v, ok := fs.HasExtension("hardlink@openssh.com"); !ok || v != "1" {
		return failure("unsupported_capability")
	}
	var random [24]byte
	rand.Read(random[:])
	tmp := path.Join(path.Dir(p), ".ak-"+raw.EncodeToString(random[:]))
	f, err := fs.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY)
	if err != nil {
		return failure("write_failed")
	}
	defer fs.Remove(tmp)
	n, writeErr := f.Write(source.Data)
	if f.Close() != nil || writeErr != nil || n != len(source.Data) {
		return failure("write_failed")
	}
	verify := func(filename string) bool {
		data, ok := readRegular(fs, filename)
		return ok && hash(data) == source.SHA256
	}
	if !verify(tmp) {
		return failure("file_integrity_failed")
	}
	if ctx.Err() != nil {
		return outcome{Status: "cancelled"}
	}
	if err = fs.Link(tmp, p); err != nil {
		if _, ok := err.(*sftp.StatusError); ok {
			return failure("create_conflict")
		}
		return uncertain()
	}
	if !verify(p) {
		return uncertain()
	}
	return success(fields{"size": n, "sha256": source.SHA256, "verified": true, "before": "absent", "after": "created"})
}
