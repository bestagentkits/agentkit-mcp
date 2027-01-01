// Copyright AgentKit contributors. SPDX-License-Identifier: Apache-2.0
package main

import (
	"os"
	"syscall"

	"golang.org/x/sys/unix"
)

func isReparse(info os.FileInfo) bool { return info.Mode()&os.ModeSymlink != 0 }

func privateEntry(dir *os.Root, name string, directory bool) bool {
	info, err := dir.Lstat(name)
	if err != nil || info.IsDir() != directory || (!directory && !info.Mode().IsRegular()) {
		return false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && int(stat.Uid) == os.Geteuid() && info.Mode().Perm()&0077 == 0 && (directory || stat.Nlink == 1)
}

func acquireLock(f *os.File) bool { return unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB) == nil }
