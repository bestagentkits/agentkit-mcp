// Copyright AgentKit contributors. SPDX-License-Identifier: Apache-2.0
package main

import (
	"context"
	"fmt"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

// Check the requested policy without sending target data to the gateway. Refuse
// partial registrations: operators must remove unavailable capabilities locally.
func (c *config) preflight(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	for i := range c.Targets {
		t := &c.Targets[i]
		for _, r := range t.Roots {
			result := t.withSession(ctx, t.SFTP[r.RootID], func(session *ssh.Session) outcome {
				if r.Backend == "managed" {
					return t.managedSession(session, r, job{Tool: "probe"})
				}
				return withFiles(session, func(fs *sftp.Client) outcome {
					info, err := fs.Lstat("/")
					if err != nil || !info.IsDir() {
						return failure("root_unavailable")
					}
					if r.Read {
						if _, err := fs.ReadDirContext(ctx, "/"); err != nil {
							return failure("list_denied")
						}
					}
					if r.Write {
						if v, ok := fs.HasExtension("hardlink@openssh.com"); !ok || v != "1" {
							return failure("hardlink_unavailable")
						}
					}
					return success(nil)
				})
			})
			if result.Status != "succeeded" {
				return fmt.Errorf("target %s root %s preflight failed (%s)", t.TargetID, r.RootID, result.Code)
			}
		}
		for _, a := range t.Actions {
			services := a.Services
			if len(services) == 0 {
				services = []string{""}
			}
			for _, serviceID := range services {
				op := a.ActionID
				if taskID.MatchString(op) {
					op = "probe." + op
				}
				if op == "service.restart" {
					op = "service.can_restart"
				}
				result := t.withSession(ctx, *t.Helper, func(session *ssh.Session) outcome {
					return t.runAction(session, actionRequest{op, serviceID})
				})
				if result.Status != "succeeded" {
					return fmt.Errorf("target %s action %s %s preflight failed (%s)", t.TargetID, a.ActionID, serviceID, result.Code)
				}
			}
		}
	}
	return nil
}
