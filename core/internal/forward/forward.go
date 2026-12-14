package forward

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/JxQg/headfacility/core/internal/model"
	"github.com/JxQg/headfacility/core/internal/stream"
	"github.com/JxQg/headfacility/core/internal/telemetry"
)

type Listener interface {
	Listen(network, address string) (net.Listener, error)
	ListenUDP(port int) ([]net.PacketConn, error)
}

type Instance struct {
	stop func()
	mu   sync.Mutex
	err  string
}

func (i *Instance) Close()        { i.stop() }
func (i *Instance) Error() string { i.mu.Lock(); defer i.mu.Unlock(); return i.err }

func Start(l Listener, rule model.InboundRule, dial stream.Dial, stats *telemetry.Counter, registry *telemetry.Connections, logs *telemetry.Logs) (*Instance, error) {
	i := &Instance{}
	failed := func(err error) {
		if errors.Is(err, net.ErrClosed) {
			return
		}
		msg := "Inbound listener failed"
		i.mu.Lock()
		i.err = msg
		i.mu.Unlock()
		logs.Add("error", "inbound", rule.ID, msg, nil)
	}
	var stops []func()
	addStop := func(fn func()) { stops = append(stops, fn) }
	cleanup := func() {
		for j := len(stops) - 1; j >= 0; j-- {
			stops[j]()
		}
	}
	i.stop = cleanup

	listenStart := rule.ListenPort
	listenEnd := rule.ListenEnd()
	useHTTP := rule.UsesHTTP()
	useTCP := rule.HasProtocol("tcp")
	useUDP := rule.UsesUDP()
	if !useTCP && !useHTTP && !useUDP {
		return nil, errors.New("inbound rule has no protocols")
	}

	for port := listenStart; port <= listenEnd; port++ {
		target := net.JoinHostPort(rule.TargetHost, strconv.Itoa(rule.TargetPortForListen(port)))
		if useUDP {
			packets, err := l.ListenUDP(port)
			if err != nil {
				cleanup()
				return nil, err
			}
			ctx, cancel := context.WithCancel(context.Background())
			addStop(func() {
				cancel()
				for _, p := range packets {
					_ = p.Close()
				}
			})
			for _, p := range packets {
				go udp(ctx, p, rule, target, dial, stats, registry, failed)
			}
		}
		if !useTCP && !useHTTP {
			continue
		}
		ln, err := l.Listen("tcp", net.JoinHostPort("", strconv.Itoa(port)))
		if err != nil {
			cleanup()
			return nil, err
		}
		s := stream.New(ln)
		switch {
		case useHTTP && !useTCP:
			addStop(serveHTTP(s, rule, target, dial, stats, registry, logs, failed))
		case useTCP && !useHTTP:
			addStop(func() { s.Close() })
			go serveTCP(s, rule, target, dial, stats, registry, logs, failed)
		default:
			addStop(serveSniff(s, rule, target, dial, stats, registry, logs, failed))
		}
	}
	return i, nil
}

func serveTCP(s *stream.Server, rule model.InboundRule, target string, dial stream.Dial, stats *telemetry.Counter, registry *telemetry.Connections, logs *telemetry.Logs, failed func(error)) {
	s.Serve(func(ctx context.Context, c net.Conn) {
		ctr := registry.Open(stats, "inbound", rule.ID, rule.Name, "tcp", c.RemoteAddr().String(), target)
		defer ctr.Close()
		up, err := dialTarget(ctx, dial, "tcp", target)
		if err != nil {
			if ctx.Err() == nil {
				logs.Add("warn", "inbound", rule.ID, "TCP target dial failed", nil)
			}
			return
		}
		defer up.Close()
		stream.Relay(ctx, c, c, up, ctr)
	}, failed)
}

func serveSniff(s *stream.Server, rule model.InboundRule, target string, dial stream.Dial, stats *telemetry.Counter, registry *telemetry.Connections, logs *telemetry.Logs, failed func(error)) func() {
	httpCh := make(chan net.Conn)
	httpLn := &chanListener{addr: s.Addr(), ch: httpCh, done: make(chan struct{})}
	httpServer := stream.New(httpLn)
	httpStop := serveHTTP(httpServer, rule, target, dial, stats, registry, logs, failed)
	go s.Serve(func(ctx context.Context, c net.Conn) {
		prefix, isHTTP, err := sniffHTTPRequest(c)
		if err != nil {
			return
		}
		var src io.Reader = c
		if len(prefix) > 0 {
			src = io.MultiReader(bytes.NewReader(prefix), c)
		}
		if isHTTP {
			done := make(chan struct{})
			wrapped := &prefixConn{Conn: c, r: src, done: done}
			select {
			case <-ctx.Done():
				_ = wrapped.Close()
			case <-httpLn.done:
				_ = wrapped.Close()
			case httpCh <- wrapped:
				select {
				case <-done:
				case <-ctx.Done():
					_ = wrapped.Close()
				case <-httpLn.done:
					_ = wrapped.Close()
				}
			}
			return
		}
		ctr := registry.Open(stats, "inbound", rule.ID, rule.Name, "tcp", c.RemoteAddr().String(), target)
		defer ctr.Close()
		up, err := dialTarget(ctx, dial, "tcp", target)
		if err != nil {
			if ctx.Err() == nil {
				logs.Add("warn", "inbound", rule.ID, "TCP target dial failed", nil)
			}
			return
		}
		defer up.Close()
		stream.Relay(ctx, c, src, up, ctr)
	}, failed)
	return func() {
		s.Close()
		_ = httpLn.Close()
		httpStop()
	}
}

type prefixConn struct {
	net.Conn
	r    io.Reader
	done chan struct{}
	once sync.Once
}

func (c *prefixConn) Read(p []byte) (int, error) { return c.r.Read(p) }

func (c *prefixConn) Close() error {
	err := c.Conn.Close()
	c.once.Do(func() { close(c.done) })
	return err
}

type chanListener struct {
	addr net.Addr
	ch   chan net.Conn
	done chan struct{}
	once sync.Once
}

func (l *chanListener) Accept() (net.Conn, error) {
	select {
	case <-l.done:
		return nil, net.ErrClosed
	case c, ok := <-l.ch:
		if !ok {
			return nil, net.ErrClosed
		}
		return c, nil
	}
}

func (l *chanListener) Close() error {
	l.once.Do(func() { close(l.done) })
	return nil
}

func (l *chanListener) Addr() net.Addr { return l.addr }

var httpMethods = []string{"GET ", "HEAD ", "POST ", "PUT ", "PATCH ", "DELETE ", "OPTIONS ", "CONNECT ", "TRACE "}

func sniffHTTPRequest(c net.Conn) ([]byte, bool, error) {
	_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
	defer func() { _ = c.SetReadDeadline(time.Time{}) }()
	var prefix []byte
	buf := make([]byte, 1)
	for len(prefix) < 8 {
		n, err := c.Read(buf)
		if n > 0 {
			prefix = append(prefix, buf[0])
			if looksLikeHTTP(prefix) {
				return prefix, true, nil
			}
			if !couldBecomeHTTP(prefix) {
				return prefix, false, nil
			}
		}
		if err != nil {
			if len(prefix) > 0 {
				return prefix, looksLikeHTTP(prefix), nil
			}
			return nil, false, err
		}
	}
	return prefix, looksLikeHTTP(prefix), nil
}

func looksLikeHTTP(prefix []byte) bool {
	upper := strings.ToUpper(string(prefix))
	for _, method := range httpMethods {
		if strings.HasPrefix(upper, method) {
			return true
		}
	}
	return false
}

func couldBecomeHTTP(prefix []byte) bool {
	upper := strings.ToUpper(string(prefix))
	for _, method := range httpMethods {
		if strings.HasPrefix(method, upper) {
			return true
		}
	}
	return false
}

func dialTarget(ctx context.Context, dial stream.Dial, network, addr string) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, stream.DialTimeout)
	defer cancel()
	return dial(ctx, network, addr)
}

func Probe(ctx context.Context, rule model.InboundRule, dial stream.Dial) model.ProbeResult {
	start := time.Now()
	network := "tcp"
	if rule.UsesUDP() && !rule.UsesTCP() {
		network = "udp"
	}
	addr := net.JoinHostPort(rule.TargetHost, strconv.Itoa(rule.TargetPort))
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	c, err := dial(ctx, network, addr)
	if err == nil {
		defer c.Close()
		if network == "udp" {
			deadline, _ := ctx.Deadline()
			_ = c.SetDeadline(deadline)
			stop := context.AfterFunc(ctx, func() { c.Close() })
			defer stop()
			// A connected UDP socket alone cannot demonstrate reachability.
			if _, err = c.Write([]byte{}); err == nil {
				var b [1]byte
				_, err = c.Read(b[:])
			}
		}
	}
	r := model.ProbeResult{Reachable: err == nil, LatencyMS: float64(time.Since(start)) / float64(time.Millisecond)}
	if err != nil {
		r.Error = "Target connection failed"
		if network == "udp" && (errors.Is(err, os.ErrDeadlineExceeded) || ctx.Err() == context.DeadlineExceeded) {
			r.Error = "No response to empty UDP probe"
		}
	}
	return r
}
