// Copyright AgentKit contributors. SPDX-License-Identifier: Apache-2.0
package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

var raw = base64.RawURLEncoding

type claim struct {
	JobID  string `json:"jobId"`
	Digest string `json:"digest"`
}

type transfer struct {
	Data   []byte `json:"data"`
	SHA256 string `json:"sha256"`
}

type arguments struct {
	TaskDigest      string `json:"taskDigest,omitempty"`
	RootID          string `json:"rootId"`
	Path            string `json:"path"`
	ExpectedVersion string `json:"expectedVersion"`
	Mode            string `json:"mode"`
	Offset          int    `json:"offset"`
	MaxBytes        int    `json:"maxBytes"`
	ArtifactID      string `json:"artifactId"`
	ActionID        string `json:"actionId"`
	Params          struct {
		ServiceID string `json:"serviceId"`
	} `json:"params"`
}

type job struct {
	claim
	TargetID string    `json:"targetId"`
	HostKey  string    `json:"hostKey"`
	Tool     string    `json:"tool"`
	Args     arguments `json:"args"`
	Deadline int64     `json:"deadline"`
	Source   *transfer `json:"source,omitempty"`
}

type fields = map[string]any
type outcome struct {
	Status string    `json:"status"`
	Code   string    `json:"code,omitempty"`
	Result fields    `json:"result,omitempty"`
	File   *transfer `json:"file,omitempty"`
}

func failure(code string) outcome { return outcome{Status: "failed", Code: code} }
func success(f fields) outcome    { return outcome{Status: "succeeded", Result: f} }
func uncertain() outcome          { return outcome{Status: "outcome_unknown", Code: "outcome_unknown"} }

type runner struct {
	config
	state  string
	key    ed25519.PrivateKey
	client *http.Client
}

func newRunner(c config, path string) runner {
	return runner{config: c, state: path + ".state", client: &http.Client{
		Timeout:       38 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
}

func (r *runner) post(ctx context.Context, op string, in, out any) error {
	body, err := json.Marshal(in)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, "POST", r.Gateway+"/api/v1/ssh/runner/"+op, bytes.NewReader(body))
	if err != nil {
		return err
	}
	var b [24]byte
	rand.Read(b[:])
	nonce := raw.EncodeToString(b[:])
	now := fmt.Sprint(time.Now().Unix())
	signed := append([]byte("ak-ssh-v1\n"+op+"\n"+now+"\n"+nonce+"\n"), body...)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-SSH-Key", raw.EncodeToString(r.key.Public().(ed25519.PublicKey)))
	req.Header.Set("X-SSH-Time", now)
	req.Header.Set("X-SSH-Nonce", nonce)
	req.Header.Set("X-SSH-Signature", raw.EncodeToString(ed25519.Sign(r.key, signed)))
	res, err := r.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 && res.StatusCode != 201 {
		return fmt.Errorf("%s refused (%d)", op, res.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, 2*maxFile+1))
	if err != nil || len(data) > 2*maxFile || bytes.Equal(bytes.TrimSpace(data), []byte("null")) {
		return errors.New("invalid response")
	}
	return json.Unmarshal(data, out)
}

type registration struct {
	Revision string
	Seed     []byte
}

func (r *runner) pair(ctx context.Context, code string) error {
	// Store the private seed locally before registration. Never replace an existing
	// identity silently. If registration fails, revoke before changing state.
	if code == "" || len(code) > 256 || os.Mkdir(r.state, 0700) != nil {
		return errInvalid
	}
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return err
	}
	r.key = key
	data, err := json.Marshal(registration{r.revision, key.Seed()})
	if err != nil {
		return err
	}
	if err = os.WriteFile(filepath.Join(r.state, "identity"), data, 0600); err != nil {
		return err
	}
	var targets []manifest
	for _, t := range r.Targets {
		targets = append(targets, t.manifest)
	}
	var reply fields
	return r.post(ctx, "pair", fields{"code": code, "targets": targets}, &reply)
}

func (r *runner) restore() error {
	data, err := readPrivate(filepath.Join(r.state, "identity"))
	var s registration
	if err != nil || decode(data, &s) != nil || s.Revision != r.revision || len(s.Seed) != ed25519.SeedSize {
		return errInvalid
	}
	r.key = ed25519.NewKeyFromSeed(s.Seed)
	return nil
}

// Persist a one-use marker before contacting any target. It is deliberately never
// removed or reused for another job, including after an interrupted write.
func (r *runner) mark(c claim) error {
	f, err := os.OpenFile(filepath.Join(r.state, hash([]byte(c.JobID))), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	if err = f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	dir, err := os.Open(r.state)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

func (r *runner) monitor(ctx context.Context, c claim, stop context.CancelFunc) {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			var response struct {
				Cancel *bool `json:"cancel"`
			}
			ping, done := context.WithTimeout(ctx, 4*time.Second)
			err := r.post(ping, "heartbeat", c, &response)
			done()
			if err != nil || response.Cancel == nil || *response.Cancel {
				stop()
				return
			}
		}
	}
}

func (r *runner) execute(ctx context.Context, j job) outcome {
	until := time.UnixMilli(j.Deadline)
	if until.Before(time.Now()) || time.Until(until) > 65*time.Second {
		return failure("expired")
	}
	for i := range r.Targets {
		t := &r.Targets[i]
		if t.TargetID != j.TargetID {
			continue
		}
		if t.HostKey != j.HostKey {
			return failure("host_key_changed")
		}
		suspended := filepath.Join(r.state, "suspended-"+t.TargetID)
		if _, err := os.Lstat(suspended); !os.IsNotExist(err) {
			return failure("host_key_changed")
		}
		if err := r.mark(j.claim); err != nil {
			return uncertain()
		}
		call, stop := context.WithDeadline(ctx, until)
		defer stop()
		go r.monitor(call, j.claim, stop)
		result := t.dispatch(call, j)
		if result.Code == "host_key_changed" {
			if os.WriteFile(suspended, nil, 0600) != nil {
				return failure("host_key_changed")
			}
		}
		return result
	}
	return failure("target_denied")
}

func (r *runner) poll(ctx context.Context) error {
	var c claim
	if err := r.post(ctx, "poll", fields{}, &c); err != nil {
		return err
	}
	if c.JobID == "" {
		return nil
	}
	var j job
	if c.Digest == "" || len(c.JobID) > 128 || len(c.Digest) > 128 {
		return errInvalid
	}
	if err := r.post(ctx, "confirm", c, &j); err != nil {
		return err
	}
	if j.claim != c {
		return errInvalid
	}
	report := struct {
		claim
		outcome
	}{c, r.execute(ctx, j)}
	// Retry only delivery of the same receipt, never execution.
	for attempt := range 3 {
		var ack struct {
			OK bool `json:"ok"`
		}
		if r.post(ctx, "result", report, &ack) == nil && ack.OK {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Second << attempt):
		}
	}
	return errors.New("receipt unavailable")
}
