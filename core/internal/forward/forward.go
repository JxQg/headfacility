package forward

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"os"
	"strconv"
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
	once sync.Once
	mu   sync.Mutex
	err  string
}

func (i *Instance) Close()        { i.once.Do(i.stop) }
func (i *Instance) Error() string { i.mu.Lock(); defer i.mu.Unlock(); return i.err }

type boundPort struct {
	tcp     net.Listener
	packets []net.PacketConn
}

const maxUDPSocketsPerPort = 2 // one socket per Tailnet address family

// Start binds a standalone rule. Running nodes use a shared Budget instead.
func Start(l Listener, rule model.InboundRule, dial stream.Dial, stats *telemetry.Counter, registry *telemetry.Connections, logs *telemetry.Logs) (*Instance, error) {
	return new(Budget).Start(l, rule, dial, stats, registry, logs)
}

func (b *Budget) Start(l Listener, rule model.InboundRule, dial stream.Dial, stats *telemetry.Counter, registry *telemetry.Connections, logs *telemetry.Logs) (*Instance, error) {
	start, end := rule.ListenPort, rule.ListenEnd()
	if start < 1 || end < start || end > 65535 {
		return nil, errors.New("invalid inbound listen range")
	}
	useHTTP, useTCP, useUDP := rule.UsesHTTP(), rule.HasProtocol("tcp"), rule.UsesUDP()
	if !useTCP && !useHTTP && !useUDP {
		return nil, errors.New("inbound rule has no protocols")
	}
	usage := rule.PortUsage()
	if err := b.reservePorts(usage); err != nil {
		return nil, err
	}
	ports := make([]boundPort, end-start+1)
	closePackets := func() {
		for _, p := range ports {
			for _, conn := range p.packets {
				_ = conn.Close()
			}
		}
	}
	rollback := func() {
		closePackets()
		for _, p := range ports {
			if p.tcp != nil {
				_ = p.tcp.Close()
			}
		}
		b.releasePorts(usage)
	}
	// No port serves until every transport in the rule's range has bound successfully.
	for offset := range ports {
		port, p := start+offset, &ports[offset]
		var err error
		if useUDP {
			p.packets, err = l.ListenUDP(port)
			if err == nil && (len(p.packets) == 0 || len(p.packets) > maxUDPSocketsPerPort) {
				err = errors.New("unexpected UDP socket count for inbound port")
			}
		}
		if err == nil && (useTCP || useHTTP) {
			p.tcp, err = l.Listen("tcp", net.JoinHostPort("", strconv.Itoa(port)))
		}
		if err != nil {
			rollback()
			return nil, err
		}
	}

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
	var udpWorkers sync.WaitGroup
	ctx, cancel := context.WithCancel(context.Background())
	for offset, p := range ports {
		target := net.JoinHostPort(rule.TargetHost, strconv.Itoa(rule.TargetPortForListen(start+offset)))
		for _, conn := range p.packets {
			udpWorkers.Go(func() { udp(ctx, conn, rule, target, dial, stats, registry, failed, b) })
		}
		if p.tcp != nil {
			s := stream.New(p.tcp)
			relayTCP := tcpRelay(rule, target, dial, stats, registry, logs)
			switch {
			case useHTTP && !useTCP:
				stops = append(stops, serveHTTP(s, rule, target, dial, stats, registry, logs, failed))
			case useTCP && !useHTTP:
				stops = append(stops, func() { _ = s.Close() })
				go s.Serve(func(ctx context.Context, c net.Conn) { relayTCP(ctx, c, c) }, failed)
			default:
				stops = append(stops, serveSniff(s, relayTCP, func(httpServer *stream.Server) func() {
					return serveHTTP(httpServer, rule, target, dial, stats, registry, logs, failed)
				}, failed))
			}
		}
	}
	i.stop = func() {
		cancel()
		closePackets()
		for _, stop := range stops {
			stop()
		}
		udpWorkers.Wait()
		b.releasePorts(usage)
	}
	return i, nil
}

func tcpRelay(rule model.InboundRule, target string, dial stream.Dial, stats *telemetry.Counter, registry *telemetry.Connections, logs *telemetry.Logs) func(context.Context, net.Conn, io.Reader) {
	return func(ctx context.Context, c net.Conn, src io.Reader) {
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
	}
}

func serveSniff(s *stream.Server, relayTCP func(context.Context, net.Conn, io.Reader), startHTTP func(*stream.Server) func(), failed func(error)) func() {
	httpCh := make(chan net.Conn)
	httpLn := &chanListener{addr: s.Addr(), ch: httpCh, done: make(chan struct{})}
	httpServer := stream.New(httpLn)
	httpStop := startHTTP(httpServer)
	go s.Serve(func(ctx context.Context, c net.Conn) {
		prefix, isHTTP, err := sniffHTTPRequest(c)
		if err != nil || ctx.Err() != nil {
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
		relayTCP(ctx, c, src)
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
