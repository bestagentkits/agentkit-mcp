// Copyright AgentKit contributors. SPDX-License-Identifier: Apache-2.0
package main

import (
	"context"
	"crypto/ed25519"
	"fmt"
	"io"
	"os"
	"os/signal"
	"runtime"
	"strings"
	"syscall"
	"time"
)

func main() {
	if len(os.Args) != 3 {
		fmt.Fprintln(os.Stderr, "usage: ssh-runner check|pair|run|helper|file-helper|task-digests <config.json>")
		os.Exit(2)
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if run(ctx, os.Args[1], os.Args[2]) != nil {
		fmt.Fprintln(os.Stderr, "SSH configuration or registration failed. Check permissions, pairing and the local policy.")
		os.Exit(1)
	}
}

func run(ctx context.Context, command, path string) error {
	if command == "task-digests" {
		return taskDigests(path, os.Stdout)
	}
	if command == "file-helper" {
		return fileHelper(ctx, path, os.Stdin, os.Stdout)
	}
	if command == "helper" {
		return helper(ctx, path, os.Stdin, os.Stdout)
	}
	// The long-running runner stores secrets under POSIX permissions. A
	// Windows build is strictly a target helper and never stores a runner key.
	if runtime.GOOS != "linux" {
		return errInvalid
	}
	c, err := loadConfig(path)
	if err != nil {
		return err
	}
	r := newRunner(c, path)
	if command == "check" || command == "pair" {
		if err := c.preflight(ctx); err != nil {
			fmt.Fprintln(os.Stderr, err)
			return err
		}
	}
	switch command {
	case "check":
		fmt.Println("Read-only probes passed. Verify SSH confinement and filesystem ACLs locally.")
		return nil
	case "pair":
		input, err := io.ReadAll(io.LimitReader(os.Stdin, 512))
		if err != nil || len(input) == 512 {
			return errInvalid
		}
		if err := r.pair(ctx, strings.TrimSpace(string(input))); err != nil {
			return err
		}
		fmt.Println("Verify the runner public-key digest before approving:", hash(r.key.Public().(ed25519.PublicKey)))
		return nil
	case "run":
		if err := r.restore(); err != nil {
			return err
		}
		delay := 5 * time.Second
		for {
			if err := r.poll(ctx); err != nil {
				if ctx.Err() != nil {
					return nil
				}
				fmt.Fprintln(os.Stderr, "Runner request failed. Check pairing and gateway availability.")
				delay = min(delay*2, time.Minute)
			} else {
				delay = 5 * time.Second
			}
			select {
			case <-ctx.Done():
				return nil
			case <-time.After(delay):
			}
		}
	default:
		return errInvalid
	}
}
