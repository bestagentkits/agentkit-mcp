// Copyright AgentKit contributors. SPDX-License-Identifier: Apache-2.0
package main

import (
	"context"
	"os/exec"
	"strings"

	"golang.org/x/sys/unix"
)

func disk() (uint64, uint64, error) {
	var stat unix.Statfs_t
	err := unix.Statfs("/", &stat)
	return uint64(stat.Bsize) * stat.Blocks, uint64(stat.Bsize) * stat.Bavail, err
}

func systemctl(ctx context.Context, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "/usr/bin/systemctl", args...)
	cmd.Env = []string{"LANG=C"}
	return cmd
}

func status(ctx context.Context, name string) (string, error) {
	out, err := systemctl(ctx, "--no-pager", "show", "--property=LoadState,ActiveState", "--", name+".service").Output()
	if err != nil {
		return "", err
	}
	state := map[string]string{}
	for _, line := range strings.Split(string(out), "\n") {
		k, v, _ := strings.Cut(line, "=")
		state[k] = v
	}
	if state["LoadState"] != "loaded" || state["ActiveState"] == "" {
		return "", errInvalid
	}
	switch state["ActiveState"] {
	case "active":
		return "running", nil
	case "inactive":
		return "stopped", nil
	case "failed":
		return "failed", nil
	default:
		return "transitioning", nil
	}
}

// A restricted helper cannot query detailed polkit decisions for arbitrary
// units. Check systemd support and the helper's own allowlist before pairing.
// systemd still authorizes the exact service and verb at execution.
func canRestart(ctx context.Context, name string) bool {
	out, err := systemctl(ctx, "--no-pager", "show", "--property=CanStart,CanStop", "--", name+".service").Output()
	if err != nil {
		return false
	}
	var start, stop bool
	for _, line := range strings.Split(string(out), "\n") {
		switch line {
		case "CanStart=yes":
			start = true
		case "CanStop=yes":
			stop = true
		}
	}
	return start && stop
}

func restart(ctx context.Context, name string) error {
	return systemctl(ctx, "--no-ask-password", "restart", "--", name+".service").Run()
}
