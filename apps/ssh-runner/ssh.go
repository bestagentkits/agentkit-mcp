// Copyright AgentKit contributors. SPDX-License-Identifier: Apache-2.0
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"strings"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

var changed = errors.New("host key changed")

func (t *target) dispatch(ctx context.Context, j job) outcome {
	var cred credential
	a := j.Args
	act := actionRequest{a.ActionID, a.Params.ServiceID}
	if j.Tool == "ssh_run_action" {
		if t.Helper == nil || !t.allows(act) || t.TaskDigests[a.ActionID] != a.TaskDigest {
			return failure("policy_denied")
		}
		cred = *t.Helper
	} else {
		if !t.fileAllowed(j) {
			return failure("policy_denied")
		}
		cred = t.SFTP[a.RootID]
	}
	return t.withSession(ctx, cred, func(session *ssh.Session) outcome {
		if j.Tool == "ssh_run_action" {
			v := t.runAction(session, act)
			// These diagnostics are local preflight details. Receipts only use
			// the gateway error vocabulary.
			if v.Code == "os_mismatch" || v.Code == "restart_not_authorized" {
				return failure("unsupported_capability")
			}
			return v
		}
		for _, r := range t.Roots {
			if r.RootID == a.RootID && r.Backend == "managed" {
				return t.managedSession(session, r, j)
			}
		}
		return withFiles(session, func(fs *sftp.Client) outcome { return files(ctx, fs, j) })
	})
}

func (t *target) withSession(ctx context.Context, cred credential, operation func(*ssh.Session) outcome) outcome {
	// No DNS, proxy, environment, agent, forwarding, PTY, host or user overrides.
	d := net.Dialer{Timeout: 8 * time.Second}
	conn, err := d.DialContext(ctx, "tcp", t.Address)
	if err != nil {
		return failure("unreachable")
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	cfg := &ssh.ClientConfig{
		User: cred.User,
		Auth: []ssh.AuthMethod{ssh.PublicKeys(cred.signer)},
		HostKeyCallback: func(_ string, _ net.Addr, k ssh.PublicKey) error {
			if ssh.FingerprintSHA256(k) != t.HostKey {
				return changed
			}
			return nil
		},
	}
	client, chans, reqs, err := ssh.NewClientConn(conn, t.Address, cfg)
	if errors.Is(err, changed) {
		return failure("host_key_changed")
	}
	if err != nil {
		return failure("connection_failed")
	}
	_ = conn.SetDeadline(time.Time{})
	remote := ssh.NewClient(client, chans, reqs)
	defer remote.Close()
	session, err := remote.NewSession()
	if err != nil {
		return failure("session_failed")
	}
	defer session.Close()
	if ctx.Err() != nil {
		return outcome{Status: "cancelled"}
	}
	return operation(session)
}

func withFiles(session *ssh.Session, operation func(*sftp.Client) outcome) outcome {
	stdin, err := session.StdinPipe()
	if err != nil {
		return failure("session_failed")
	}
	stdout, err := session.StdoutPipe()
	if err != nil || session.RequestSubsystem("sftp") != nil {
		return failure("unsupported_capability")
	}
	// Limit the entire channel as well as each payload. ReadDirContext buffers its
	// complete response even when the caller will only display a single page.
	fs, err := sftp.NewClientPipe(io.LimitReader(stdout, 4*maxFile), stdin)
	if err != nil {
		return failure("session_failed")
	}
	defer fs.Close()
	return operation(fs)
}

func (t *target) runAction(session *ssh.Session, request actionRequest) outcome {
	osType := strings.ToLower(t.OS)
	b, err := json.Marshal(helperRequest{actionRequest: request, RequiredOS: osType, TaskDigest: t.TaskDigests[strings.TrimPrefix(request.ActionID, "probe.")]})
	if err != nil {
		return failure("invalid_request")
	}
	session.Stdin = bytes.NewReader(b)
	stdout, err := session.StdoutPipe()
	if err != nil {
		return failure("session_failed")
	}
	failed := failure("helper_failed")
	if request.ActionID == "service.restart" || taskID.MatchString(request.ActionID) {
		failed = uncertain()
	}
	// Constant command. The server must enforce the helper with ForceCommand.
	if session.Start("agentkit-ssh-v1") != nil {
		return failed
	}
	data, err := io.ReadAll(io.LimitReader(stdout, 2049))
	if err != nil || len(data) > 2048 || session.Wait() != nil {
		return failed
	}
	var obs observation
	if decode(data, &obs) != nil {
		return failed
	}
	switch obs.Code {
	case "policy_denied", "unsupported_capability", "restart_not_authorized", "os_mismatch":
		return failure(obs.Code)
	case "":
	default:
		return failed
	}
	if !obs.Verified || obs.OS != osType || (obs.OS != "linux" && obs.OS != "windows") {
		return failed
	}
	if taskID.MatchString(request.ActionID) {
		if obs.Before != "ready" || obs.After != "verified" {
			return failed
		}
		return success(fields{"before": obs.Before, "after": obs.After, "verified": true})
	}
	if strings.HasPrefix(request.ActionID, "probe.task.") && obs.After == "ready" {
		return success(nil)
	}
	switch request.ActionID {
	case "service.status", "service.restart", "service.can_restart":
		if !knownState(obs.After) {
			return failed
		}
		f := fields{"after": obs.After, "verified": true}
		if request.ActionID == "service.restart" {
			if obs.After != "running" || !knownState(obs.Before) {
				return failed
			}
			f["before"] = obs.Before
		}
		return success(f)
	case "system.summary":
		if !id.MatchString(obs.Arch) || obs.CPUs < 1 {
			return failed
		}
		return success(fields{"os": obs.OS, "arch": obs.Arch, "cpus": obs.CPUs, "verified": true})
	case "disk.usage":
		if obs.Total == 0 || obs.Available > obs.Total {
			return failed
		}
		return success(fields{"totalBytes": obs.Total, "availableBytes": obs.Available, "verified": true})
	default:
		return failed
	}
}

func knownState(s string) bool {
	switch s {
	case "running", "stopped", "failed", "transitioning":
		return true
	}
	return false
}
