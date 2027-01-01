// Copyright AgentKit contributors. SPDX-License-Identifier: Apache-2.0
package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/netip"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf16"

	"golang.org/x/crypto/ssh"
)

const maxFile = 1 << 20
const maxText = 64 << 10
const maxEntries = 100

func hash(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

var errInvalid = errors.New("invalid runner configuration")
var id = regexp.MustCompile("^[a-zA-Z0-9_-]{1,64}$")

func label(s string) bool {
	return s != "" && s == strings.TrimSpace(s) && len(utf16.Encode([]rune(s))) <= 64 && strings.IndexFunc(s, func(r rune) bool { return unicode.IsControl(r) || unicode.Is(unicode.Cf, r) }) < 0
}

func decode(data []byte, out any) error {
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if d.Decode(out) != nil || d.Decode(new(any)) != io.EOF {
		return errInvalid
	}
	return nil
}

type credential struct {
	User         string `json:"user"`
	IdentityFile string `json:"identityFile"`
	signer       ssh.Signer
}

type root struct {
	RootID  string `json:"rootId"`
	Read    bool   `json:"read"`
	Write   bool   `json:"write"`
	Export  bool   `json:"export"`
	Backend string `json:"backend,omitempty"`
	Replace bool   `json:"replace,omitempty"`
}

type action struct {
	ActionID string   `json:"actionId"`
	Services []string `json:"services,omitempty"`
}

type manifest struct {
	TaskDigests map[string]string `json:"taskDigests,omitempty"`
	TargetID    string            `json:"targetId"`
	Alias       string            `json:"alias"`
	Environment string            `json:"environment"`
	OS          string            `json:"os"`
	HostKey     string            `json:"hostKey"`
	Roots       []root            `json:"roots"`
	Actions     []action          `json:"actions"`
}

// Keep anything needed to locate and access a host out of the registration payload.
type target struct {
	manifest
	Address string                `json:"address"`
	SFTP    map[string]credential `json:"sftp"`
	Helper  *credential           `json:"helper,omitempty"`
}

type config struct {
	Gateway  string   `json:"gateway"`
	Targets  []target `json:"targets"`
	revision string
}

func readPrivate(path string) ([]byte, error) {
	stat, err := os.Lstat(path)
	if err != nil || !stat.Mode().IsRegular() || stat.Mode().Perm()&0077 != 0 || stat.Size() > maxFile {
		return nil, errInvalid
	}
	return os.ReadFile(path)
}

func loadConfig(file string) (config, error) {
	var c config
	data, err := readPrivate(file)
	if err != nil || decode(data, &c) != nil || len(c.Targets) == 0 || len(c.Targets) > 64 {
		return c, errInvalid
	}
	u, err := url.Parse(c.Gateway)
	if err != nil || u.Hostname() == "" || u.User != nil || c.Gateway != u.Scheme+"://"+u.Host {
		return c, errInvalid
	}
	if u.Scheme != "https" && !(u.Scheme == "http" && (u.Hostname() == "127.0.0.1" || u.Hostname() == "::1")) {
		return c, errInvalid
	}
	// Bind the runner identity to the local policy and public key material. Changing
	// an endpoint, credential or even an unadvertised capability requires pairing again.
	revision := sha256.New()
	revision.Write(data)
	targets := map[string]bool{}
	for i := range c.Targets {
		t := &c.Targets[i]
		addr, err := netip.ParseAddrPort(t.Address)
		if err != nil || addr.Port() == 0 || addr.Addr().Zone() != "" || !addr.Addr().Unmap().IsGlobalUnicast() || addr.Addr().Unmap() == netip.MustParseAddr("100.100.100.200") {
			return c, errInvalid
		}
		key, err := base64.RawStdEncoding.Strict().DecodeString(strings.TrimPrefix(t.HostKey, "SHA256:"))
		if err != nil || len(key) != 32 || !strings.HasPrefix(t.HostKey, "SHA256:") {
			return c, errInvalid
		}
		if !id.MatchString(t.TargetID) || targets[t.TargetID] || !label(t.Alias) || !label(t.Environment) {
			return c, errInvalid
		}
		osType := strings.ToLower(t.OS)
		if (osType != "linux" && osType != "windows") || len(t.Roots) > 32 {
			return c, errInvalid
		}
		targets[t.TargetID] = true
		users := map[string]bool{}
		register := func(v *credential) bool {
			if v == nil || v.User == "" || users[strings.ToLower(v.User)] {
				return false
			}
			users[strings.ToLower(v.User)] = true
			raw, err := readPrivate(v.IdentityFile)
			if err != nil {
				return false
			}
			v.signer, err = ssh.ParsePrivateKey(raw)
			if err != nil {
				return false
			}
			revision.Write(v.signer.PublicKey().Marshal())
			return true
		}
		if len(t.Actions)+len(t.Roots) == 0 || len(t.Roots) != len(t.SFTP) || (len(t.Actions) > 0 && !register(t.Helper)) {
			return c, errInvalid
		}
		if t.Roots == nil {
			t.Roots = []root{}
		}
		if t.Actions == nil {
			t.Actions = []action{}
		}
		for _, r := range t.Roots {
			v := t.SFTP[r.RootID]
			if !r.valid(osType) || !register(&v) {
				return c, errInvalid
			}
			t.SFTP[r.RootID] = v
		}
		if len(t.Actions) > 32 {
			return c, errInvalid
		}
		tasks := 0
		seen := map[string]bool{}
		for _, a := range t.Actions {
			if seen[a.ActionID] {
				return c, errInvalid
			}
			seen[a.ActionID] = true
			switch a.ActionID {
			case "system.summary", "disk.usage":
				if len(a.Services) > 0 {
					return c, errInvalid
				}
			case "service.status", "service.restart":
				if len(a.Services) == 0 || len(a.Services) > 64 {
					return c, errInvalid
				}
				services := map[string]bool{}
				for _, svc := range a.Services {
					if !id.MatchString(svc) || services[svc] {
						return c, errInvalid
					}
					services[svc] = true
				}
			default:
				if !taskID.MatchString(a.ActionID) || len(a.Services) != 0 || !versionDigest.MatchString(t.TaskDigests[a.ActionID]) {
					return c, errInvalid
				}
				tasks++
			}
		}
		if len(t.TaskDigests) != tasks {
			return c, errInvalid
		}
	}
	c.revision = hex.EncodeToString(revision.Sum(nil))
	return c, nil
}

func (t *target) allows(request actionRequest) bool {
	for _, a := range t.Actions {
		if a.ActionID == request.ActionID {
			if len(a.Services) == 0 || len(a.Services) > 64 {
				return request.ServiceID == ""
			}
			return slices.Contains(a.Services, request.ServiceID)
		}
	}
	return false
}
