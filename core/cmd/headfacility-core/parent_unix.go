//go:build !windows

package main

import (
	"context"
	"errors"
	"syscall"
	"time"
)

func watchParent(ctx context.Context, pid int) {
	t := time.NewTicker(250 * time.Millisecond)
	defer t.Stop()
	for {
		if errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}
