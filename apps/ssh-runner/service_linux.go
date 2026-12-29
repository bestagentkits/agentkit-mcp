// Copyright AgentKit contributors. SPDX-License-Identifier: Apache-2.0
package main

import (
	"context"
	"fmt"
	"os"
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

// Ask polkit about this exact unit and verb, without an authentication prompt.
// Pin the process identity with /proc start time and UID to avoid PID reuse.
func canRestart(ctx context.Context, name string) bool {
	stat, err := os.ReadFile("/proc/self/stat")
	if err != nil {
		return false
	}
	fields := strings.Fields(string(stat[strings.LastIndexByte(string(stat), ')')+1:]))
	// The fields after comm start at #3. starttime is field #22.
	if len(fields) < 20 {
		return false
	}
	subject := fmt.Sprintf("%d,%s,%d", os.Getpid(), fields[19], os.Getuid())
	cmd := exec.CommandContext(ctx, "/usr/bin/pkcheck", "--action-id", "org.freedesktop.systemd1.manage-units",
		"--process", subject, "--detail", "unit", name+".service", "--detail", "verb", "restart")
	cmd.Env = []string{"LANG=C"}
	return cmd.Run() == nil
}

func restart(ctx context.Context, name string) error {
	return systemctl(ctx, "--no-ask-password", "restart", "--", name+".service").Run()
}
