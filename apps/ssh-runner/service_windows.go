// Copyright AgentKit contributors. SPDX-License-Identifier: Apache-2.0
package main

import (
	"context"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
)

func disk() (uint64, uint64, error) {
	mount, err := windows.UTF16PtrFromString(`C:\`)
	if err != nil {
		return 0, 0, err
	}
	var total, available uint64
	err = windows.GetDiskFreeSpaceEx(mount, &available, &total, nil)
	return total, available, err
}

func openService(name string, access uint32) (windows.Handle, error) {
	text, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return 0, err
	}
	mgr, err := windows.OpenSCManager(nil, nil, windows.SC_MANAGER_CONNECT)
	if err != nil {
		return 0, err
	}
	defer windows.CloseServiceHandle(mgr)
	return windows.OpenService(mgr, text, access)
}

func status(ctx context.Context, name string) (string, error) {
	h, err := openService(name, windows.SERVICE_QUERY_STATUS)
	if err != nil {
		return "", err
	}
	defer windows.CloseServiceHandle(h)
	state, err := (&svcHandle{Handle: h}).query()
	if err != nil {
		return "", err
	}
	switch svc.State(state) {
	case svc.Running:
		return "running", nil
	case svc.Stopped:
		return "stopped", nil
	default:
		return "transitioning", nil
	}
}

type svcHandle struct{ windows.Handle }

func (h svcHandle) query() (uint32, error) {
	var state windows.SERVICE_STATUS
	err := windows.QueryServiceStatus(h.Handle, &state)
	return state.CurrentState, err
}

func canRestart(_ context.Context, name string) bool {
	h, err := openService(name, windows.SERVICE_QUERY_STATUS|windows.SERVICE_START|windows.SERVICE_STOP)
	if err != nil {
		return false
	}
	windows.CloseServiceHandle(h)
	return true
}

func restart(ctx context.Context, name string) error {
	h, err := openService(name, windows.SERVICE_QUERY_STATUS|windows.SERVICE_START|windows.SERVICE_STOP)
	if err != nil {
		return err
	}
	defer windows.CloseServiceHandle(h)
	wait := func(want svc.State) error {
		for {
			current, err := (svcHandle{h}).query()
			if err != nil || svc.State(current) == want {
				return err
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(200 * time.Millisecond):
			}
		}
	}
	current, err := (svcHandle{h}).query()
	if err != nil {
		return err
	}
	if svc.State(current) != svc.Stopped {
		var state windows.SERVICE_STATUS
		if err = windows.ControlService(h, windows.SERVICE_CONTROL_STOP, &state); err != nil {
			return err
		}
	}
	if err = wait(svc.Stopped); err != nil {
		return err
	}
	if err = windows.StartService(h, 0, nil); err != nil {
		return err
	}
	return wait(svc.Running)
}
