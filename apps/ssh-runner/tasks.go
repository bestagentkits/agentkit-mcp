// Copyright AgentKit contributors. SPDX-License-Identifier: Apache-2.0
package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
)

// Local operators own both programs and their parent directories. A task takes
// no agent-supplied arguments, paths, stdin, environment or output channel.
type task struct {
	Run    string `json:"run"`
	Verify string `json:"verify"`
}

var taskID = regexp.MustCompile("^task[.][a-zA-Z0-9_-]{1,48}$")

func (t task) digest(name string) (string, error) {
	if !taskID.MatchString(name) || t.Run == t.Verify {
		return "", errInvalid
	}
	h := sha256.New()
	data, _ := json.Marshal([]string{"ak-task-v1", name, t.Run, t.Verify})
	h.Write(data)
	var runInfo os.FileInfo
	for _, path := range []string{t.Run, t.Verify} {
		if !filepath.IsAbs(path) || path != filepath.Clean(path) || strings.HasPrefix(path, `\\`) {
			return "", errInvalid
		}
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() || isReparse(info) || info.Size() == 0 || info.Size() > 64<<20 {
			return "", errInvalid
		}
		if runInfo != nil && os.SameFile(info, runInfo) {
			return "", errInvalid
		}
		runInfo = info
		if runtime.GOOS == "windows" {
			if !strings.EqualFold(filepath.Ext(path), ".exe") || strings.Contains(path[2:], ":") {
				return "", errInvalid
			}
		} else if info.Mode().Perm()&0111 == 0 || info.Mode().Perm()&0022 != 0 || info.Mode()&(os.ModeSetuid|os.ModeSetgid) != 0 {
			return "", errInvalid
		}
		f, err := os.Open(path)
		if err != nil {
			return "", errInvalid
		}
		sum := sha256.New()
		n, err := io.Copy(sum, io.LimitReader(f, (64<<20)+1))
		f.Close()
		if err != nil || n != info.Size() {
			return "", errInvalid
		}
		h.Write(sum.Sum(nil))
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func taskDigests(file string, output io.Writer) error {
	raw, err := os.ReadFile(file)
	var policy helperPolicy
	if err != nil || decode(raw, &policy) != nil || len(policy.Tasks) == 0 {
		return errInvalid
	}
	result := make(map[string]string)
	for name, t := range policy.Tasks {
		d, err := t.digest(name)
		if err != nil {
			return err
		}
		result[name] = d
	}
	return json.NewEncoder(output).Encode(result)
}

func (p helperPolicy) runTask(ctx context.Context, a helperRequest) observation {
	denied := observation{Code: "policy_denied"}
	name := strings.TrimPrefix(a.ActionID, "probe.")
	t, ok := p.Tasks[name]
	if !ok || a.ServiceID != "" || a.RequiredOS != runtime.GOOS || ctx.Err() != nil {
		return denied
	}
	digest, err := t.digest(name)
	if err != nil || digest != a.TaskDigest {
		return denied
	}
	if name != a.ActionID {
		return observation{Verified: true, After: "ready"}
	}
	for _, path := range []string{t.Run, t.Verify} {
		cmd := exec.CommandContext(ctx, path)
		cmd.Env = []string{"LANG=C"}
		cmd.Dir = filepath.Dir(path)
		// A nonzero exit or a lost post-check may follow a committed change.
		if cmd.Run() != nil {
			return observation{Code: "outcome_unknown"}
		}
	}
	return observation{Verified: true, Before: "ready", After: "verified"}
}
