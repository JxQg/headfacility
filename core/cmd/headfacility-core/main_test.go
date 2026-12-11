package main

import (
	"bufio"
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"testing"
	"time"

	"github.com/JxQg/headfacility/core/internal/model"
)

func TestServeProcess(t *testing.T) {
	for _, mode := range []string{"EOF", "shutdown"} {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestSidecarChild$")
			cmd.Env = append(os.Environ(), "HEADFACILITY_TEST_CHILD_DIR="+t.TempDir())
			cmd.Stderr = os.Stderr
			in, err := cmd.StdinPipe()
			if err != nil {
				t.Fatal(err)
			}
			out, err := cmd.StdoutPipe()
			if err != nil {
				t.Fatal(err)
			}
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			defer func() {
				if cmd.ProcessState == nil {
					cancel()
					_ = cmd.Wait()
				}
			}()
			reader := bufio.NewReader(out)
			line, err := reader.ReadBytes('\n')
			if err != nil {
				t.Fatal(err)
			}
			var h struct {
				Port, PID      int
				Token, Version string
			}
			if err := json.Unmarshal(line, &h); err != nil {
				t.Fatal(err)
			}
			if _, err := hex.DecodeString(h.Token); err != nil || len(h.Token) != 64 || h.PID != cmd.Process.Pid || h.Port <= 0 || h.Version != model.Version {
				t.Fatal("invalid sidecar handshake")
			}
			client := &http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{Proxy: nil}}
			defer client.CloseIdleConnections()
			base := fmt.Sprintf("http://127.0.0.1:%d/api/v1", h.Port)
			call := func(method, p string, auth bool, code int) {
				t.Helper()
				r, err := http.NewRequestWithContext(ctx, method, base+p, nil)
				if err != nil {
					t.Fatal(err)
				}
				if auth {
					r.Header.Set("Authorization", "Bearer "+h.Token)
				}
				res, err := client.Do(r)
				if err != nil {
					t.Fatal(err)
				}
				defer res.Body.Close()
				_, _ = io.Copy(io.Discard, res.Body)
				if res.StatusCode != code {
					t.Fatalf("%s %s: %d, want %d", method, p, res.StatusCode, code)
				}
			}
			call("GET", "/health", false, 200)
			call("GET", "/status", false, 401)
			call("GET", "/status", true, 200)
			start := time.Now()
			if mode == "EOF" {
				in.Close()
			} else {
				call("POST", "/shutdown", true, 200)
			}
			b, err := io.ReadAll(reader)
			if err != nil || len(b) != 0 {
				t.Fatalf("unexpected stdout bytes after handshake: %q, %v", b, err)
			}
			if err := cmd.Wait(); err != nil {
				t.Fatal(err)
			}
			if time.Since(start) >= 5*time.Second {
				t.Fatal("shutdown exceeded 5 seconds")
			}
		})
	}
}

func TestSidecarChild(t *testing.T) {
	dir := os.Getenv("HEADFACILITY_TEST_CHILD_DIR")
	if dir == "" {
		return
	}
	if err := execute([]string{"serve", "--data-dir", dir}); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	os.Exit(0)
}
