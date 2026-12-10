package forward

import (
	"context"
	"errors"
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
	mu   sync.Mutex
	err  string
}

func (i *Instance) Close()        { i.stop() }
func (i *Instance) Error() string { i.mu.Lock(); defer i.mu.Unlock(); return i.err }

func Start(l Listener, rule model.InboundRule, dial stream.Dial, stats *telemetry.Counter, registry *telemetry.Connections, logs *telemetry.Logs) (*Instance, error) {
	target := net.JoinHostPort(rule.TargetHost, strconv.Itoa(rule.TargetPort))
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
	if rule.Protocol == "udp" {
		packets, err := l.ListenUDP(rule.ListenPort)
		if err != nil {
			return nil, err
		}
		ctx, cancel := context.WithCancel(context.Background())
		i.stop = func() {
			cancel()
			for _, p := range packets {
				p.Close()
			}
		}
		for _, p := range packets {
			go udp(ctx, p, rule, target, dial, stats, registry, failed)
		}
		return i, nil
	}
	ln, err := l.Listen("tcp", net.JoinHostPort("", strconv.Itoa(rule.ListenPort)))
	if err != nil {
		return nil, err
	}
	s := stream.New(ln)
	i.stop = func() { s.Close() }
	if rule.Protocol == "http" {
		i.stop = serveHTTP(s, rule, target, dial, stats, registry, logs, failed)
		return i, nil
	}
	go s.Serve(func(ctx context.Context, c net.Conn) {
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
	return i, nil
}

func dialTarget(ctx context.Context, dial stream.Dial, network, addr string) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, stream.DialTimeout)
	defer cancel()
	return dial(ctx, network, addr)
}

func Probe(ctx context.Context, rule model.InboundRule, dial stream.Dial) model.ProbeResult {
	start := time.Now()
	network := "tcp"
	if rule.Protocol == "udp" {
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
			c.SetDeadline(deadline)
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
