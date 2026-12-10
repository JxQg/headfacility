package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/JxQg/headfacility/core/internal/api"
	"github.com/JxQg/headfacility/core/internal/config"
	"github.com/JxQg/headfacility/core/internal/engine"
	"github.com/JxQg/headfacility/core/internal/model"
	"tailscale.com/envknob"
)

func main() {
	if err := execute(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func execute(args []string) error {
	if len(args) == 0 {
		return errors.New("expected serve, run, or version")
	}
	mode := args[0]
	if mode == "version" && len(args) == 1 {
		fmt.Println(model.Version)
		return nil
	}
	if mode != "serve" && mode != "run" {
		return errors.New("expected serve, run, or version")
	}
	f := flag.NewFlagSet(mode, flag.ContinueOnError)
	dir := f.String("data-dir", "", "configuration and Tailnet state directory")
	var listen, profile string
	var parent int
	if mode == "serve" {
		f.StringVar(&listen, "listen", "127.0.0.1:0", "loopback address for the local API")
		f.IntVar(&parent, "parent-pid", 0, "PID of the supervising process")
	} else {
		f.StringVar(&profile, "profile", "", "profile ID (defaults to the auto-connect profile or first profile)")
	}
	if err := f.Parse(args[1:]); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if *dir == "" || f.NArg() != 0 || parent < 0 || parent == os.Getpid() {
		return errors.New("invalid arguments: --data-dir is required")
	}
	// Only request keys may register nodes; never let an inherited debug setting dump them.
	for _, k := range []string{"TS_AUTHKEY", "TS_AUTH_KEY", "TS_CLIENT_SECRET", "TS_CLIENT_ID", "TS_ID_TOKEN", "TS_AUDIENCE", "TSNET_FORCE_LOGIN", "ALL_PROXY", "all_proxy"} {
		os.Unsetenv(k)
	}
	envknob.Setenv("TS_DEBUG_REGISTER", "false")
	envknob.SetNoLogsNoSupport()
	store, err := config.Open(*dir)
	if err != nil {
		return fmt.Errorf("open configuration: %w", err)
	}
	sigCtx, stopSignals := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stopSignals()
	ctx, cancel := context.WithCancel(sigCtx)
	defer cancel()
	e := engine.New(ctx, store, nil)
	if mode == "run" {
		return run(ctx, e, profile)
	}
	return serve(ctx, cancel, e, listen, parent)
}

func serve(ctx context.Context, cancel context.CancelFunc, e *engine.Engine, addr string, parent int) error {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return errors.New("--listen must be a loopback host:port")
	}
	if strings.EqualFold(host, "localhost") {
		host = "127.0.0.1"
	}
	if !net.ParseIP(host).IsLoopback() {
		return errors.New("--listen must be a loopback host:port")
	}
	l, err := net.Listen("tcp", net.JoinHostPort(host, port))
	if err != nil {
		return fmt.Errorf("listen: %w", err)
	}
	defer l.Close()
	var secret [32]byte
	rand.Read(secret[:])
	token := hex.EncodeToString(secret[:])
	handshake := struct {
		Port    int    `json:"port"`
		Token   string `json:"token"`
		Version string `json:"version"`
		PID     int    `json:"pid"`
	}{l.Addr().(*net.TCPAddr).Port, token, model.Version, os.Getpid()}
	out := bufio.NewWriter(os.Stdout)
	if err := json.NewEncoder(out).Encode(handshake); err != nil {
		return err
	}
	if err := out.Flush(); err != nil {
		return err
	}
	srv := &http.Server{Handler: api.New(ctx, e, token, cancel), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16 << 10, ErrorLog: log.New(io.Discard, "", 0), BaseContext: func(net.Listener) context.Context { return ctx }}
	go func() { _, _ = io.Copy(io.Discard, os.Stdin); cancel() }()
	if parent != 0 {
		go func() { watchParent(ctx, parent); cancel() }()
	}
	errCh := make(chan error, 1)
	go func() { errCh <- srv.Serve(l) }()
	go func() {
		if err := e.AutoConnect("", false); err != nil && ctx.Err() == nil {
			fmt.Fprintln(os.Stderr, err)
		}
	}()
	select {
	case <-ctx.Done():
	case err := <-errCh:
		cancel()
		return errors.Join(err, shutdown(e, srv))
	}
	return shutdown(e, srv)
}

func run(ctx context.Context, e *engine.Engine, profile string) error {
	q, unsub := e.Hub.Subscribe()
	defer unsub()
	if err := e.AutoConnect(profile, true); err != nil {
		return err
	}
	for {
		select {
		case <-ctx.Done():
			return shutdown(e, nil)
		case ev, open := <-q:
			if !open {
				return errors.Join(errors.New("core event monitor fell behind"), shutdown(e, nil))
			}
			switch v := ev.Data.(type) {
			case model.LoginEvent:
				fmt.Fprintln(os.Stderr, "Open this URL to authenticate:", v.URL)
			case model.LogEntry:
				fmt.Fprintln(os.Stderr, v.Level, v.Category, v.Message)
			case model.NodeStatus:
				if v.State == model.Error {
					return errors.Join(errors.New(v.LastError), shutdown(e, nil))
				}
			}
		}
	}
}

func shutdown(e *engine.Engine, srv *http.Server) error {
	ctx, cancel := context.WithTimeout(context.Background(), 4750*time.Millisecond)
	defer cancel()
	done := make(chan struct{})
	go func() { defer close(done); _, _ = e.Disconnect("") }()
	if srv != nil {
		if err := srv.Shutdown(ctx); err != nil {
			_ = srv.Close()
		}
	}
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return errors.New("graceful shutdown deadline reached")
	}
}
