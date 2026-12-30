// Copyright AgentKit contributors. SPDX-License-Identifier: Apache-2.0
package main

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"regexp"
	"runtime"
	"time"
)

type actionRequest struct {
	ActionID  string `json:"actionId"`
	ServiceID string `json:"serviceId,omitempty"`
}

type helperRequest struct {
	TaskDigest string `json:"taskDigest,omitempty"`
	actionRequest
	RequiredOS string `json:"requiredOS,omitempty"`
}

type service struct {
	Name    string `json:"name"`
	Restart bool   `json:"restart"`
}

type helperPolicy struct {
	Tasks    map[string]task    `json:"tasks,omitempty"`
	Summary  bool               `json:"summary"`
	Disk     bool               `json:"disk"`
	Services map[string]service `json:"services"`
}

type observation struct {
	OS        string `json:"os,omitempty"`
	Arch      string `json:"arch,omitempty"`
	CPUs      int    `json:"cpus,omitempty"`
	Total     uint64 `json:"totalBytes,omitempty"`
	Available uint64 `json:"availableBytes,omitempty"`
	Before    string `json:"before,omitempty"`
	After     string `json:"after,omitempty"`
	Verified  bool   `json:"verified"`
	Code      string `json:"code,omitempty"`
}

var namePattern = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]{0,126}$`)

func (p helperPolicy) handle(ctx context.Context, a actionRequest) observation {
	unavailable := observation{Code: "unsupported_capability"}
	switch a.ActionID {
	case "system.summary":
		if p.Summary && a.ServiceID == "" {
			return observation{OS: runtime.GOOS, Arch: runtime.GOARCH, CPUs: runtime.NumCPU(), Verified: true}
		}
	case "disk.usage":
		if p.Disk && a.ServiceID == "" {
			total, available, err := disk()
			if err == nil {
				return observation{Total: total, Available: available, Verified: true}
			}
			return unavailable
		}
	case "service.status", "service.restart", "service.can_restart":
		s, ok := p.Services[a.ServiceID]
		if ok && id.MatchString(a.ServiceID) && namePattern.MatchString(s.Name) && (a.ActionID == "service.status" || s.Restart) {
			before, err := status(ctx, s.Name)
			if err != nil {
				return unavailable
			}
			// A separate operation keeps older helpers fail-closed. Never send a
			// restart request with a probe flag an old helper might ignore.
			if a.ActionID == "service.can_restart" {
				if !canRestart(ctx, s.Name) {
					return observation{Code: "restart_not_authorized"}
				}
				return observation{After: before, Verified: true}
			}
			if a.ActionID == "service.status" {
				return observation{After: before, Verified: true}
			}
			if restart(ctx, s.Name) != nil {
				return observation{Before: before, Code: "outcome_unknown"}
			}
			after, err := status(ctx, s.Name)
			if err != nil || after != "running" {
				return observation{Before: before, After: after, Code: "outcome_unknown"}
			}
			return observation{Before: before, After: after, Verified: true}
		}
	}
	return observation{Code: "policy_denied"}
}

// Invoke only as the server-enforced fixed command for a dedicated OS user.
// Never consult SSH_ORIGINAL_COMMAND, environment variables or a shell.
func helper(ctx context.Context, file string, input io.Reader, output io.Writer) error {
	raw, err := os.ReadFile(file)
	var policy helperPolicy
	if err != nil || decode(raw, &policy) != nil {
		return errInvalid
	}
	req, err := io.ReadAll(io.LimitReader(input, 1025))
	var a helperRequest
	if err != nil || len(req) > 1024 || decode(req, &a) != nil {
		return errInvalid
	}
	bounded, stop := context.WithTimeout(ctx, 30*time.Second)
	defer stop()
	if a.RequiredOS != "" && a.RequiredOS != runtime.GOOS {
		return json.NewEncoder(output).Encode(observation{Code: "os_mismatch"})
	}
	var response observation
	if a.TaskDigest != "" {
		response = policy.runTask(bounded, a)
	} else {
		response = policy.handle(bounded, a.actionRequest)
	}
	response.OS = runtime.GOOS
	return json.NewEncoder(output).Encode(response)
}
