package main

import (
	"context"

	"golang.org/x/sys/windows"
)

func watchParent(ctx context.Context, pid int) {
	if uint64(pid) > uint64(^uint32(0)) {
		return
	}
	h, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
	if err != nil {
		return
	}
	defer windows.CloseHandle(h)
	for ctx.Err() == nil {
		status, err := windows.WaitForSingleObject(h, 250)
		if err != nil || status != uint32(windows.WAIT_TIMEOUT) {
			return
		}
	}
}
