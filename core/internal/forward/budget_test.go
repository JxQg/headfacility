package forward

import (
	"context"
	"errors"
	"net"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/JxQg/headfacility/core/internal/model"
	"github.com/JxQg/headfacility/core/internal/telemetry"
	"github.com/JxQg/headfacility/core/internal/testutil"
)

func TestListenerBudgetBeforeBinding(t *testing.T) {
	for _, tc := range []struct {
		name     string
		selected []string
		limit    int
		kind     string
	}{
		{"TCP and HTTP count once", []string{"tcp", "http"}, model.MaxInboundTCPPorts, "TCP/HTTP"},
		{"UDP", []string{"udp"}, model.MaxInboundUDPPorts, "UDP"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var b Budget
			logicalPort := 8000
			rule := model.InboundRule{Protocols: tc.selected, ListenPort: logicalPort, ListenPortEnd: logicalPort + tc.limit - 1}
			if err := b.reservePorts(rule.PortUsage()); err != nil {
				t.Fatalf("could not reserve exactly the limit: %v", err)
			}
			t.Cleanup(func() { b.releasePorts(rule.PortUsage()) })
			other := model.InboundRule{Protocols: tc.selected, ListenPort: rule.ListenEnd() + 1}
			// A nil listener must not be reached, even when only the aggregate limit is exceeded.
			if _, err := b.Start(nil, other, nil, nil, nil, nil); err == nil || !strings.Contains(err.Error(), tc.kind) {
				t.Fatalf("want %s budget error, got %v", tc.kind, err)
			}
			var empty Budget
			rule.ListenPortEnd++
			if _, err := empty.Start(nil, rule, nil, nil, nil, nil); err == nil || !strings.Contains(err.Error(), tc.kind) {
				t.Fatalf("want %s bound on a single range, got %v", tc.kind, err)
			}
		})
	}
}

func TestBatchBindRollbackAndRebuild(t *testing.T) {
	var budget Budget
	registry := &telemetry.Connections{}
	stats := &telemetry.Counter{}
	logs := telemetry.NewLogs(10, &telemetry.Hub{})
	upTCP, upUDP := testutil.EchoTCP(t), testutil.UDP(t)
	go echoUDP(upUDP)
	r := model.InboundRule{ID: "batch", Protocols: []string{"tcp", "http", "udp"}, ListenPort: 8000, ListenPortEnd: 8001,
		TargetHost: "127.0.0.1", TargetPort: 9000}
	failure := errors.New("second TCP bind failed")
	var tcp map[int]*net.TCPListener
	var udp map[int]*net.UDPConn
	var failSecond bool
	fixture := listenerFuncs{
		tcp: func(_, addr string) (net.Listener, error) {
			_, port, _ := net.SplitHostPort(addr)
			n, _ := strconv.Atoi(port)
			if n == r.ListenEnd() && failSecond {
				return nil, failure
			}
			tcp[n] = testutil.TCP(t)
			return tcp[n], nil
		},
		udp: func(port int) ([]net.PacketConn, error) {
			udp[port] = testutil.UDP(t)
			return []net.PacketConn{udp[port]}, nil
		},
	}
	dial := (&net.Dialer{}).DialContext
	tcp, udp = map[int]*net.TCPListener{}, map[int]*net.UDPConn{}
	failSecond = true
	if inst, err := budget.Start(fixture, r, dial, stats, registry, logs); inst != nil || !errors.Is(err, failure) {
		t.Fatalf("partial bind = %v, %v", inst, err)
	}
	if len(tcp) != 1 || len(udp) != 2 {
		t.Fatalf("did not bind before failure: %d TCP, %d UDP", len(tcp), len(udp))
	}
	assertClosed := func() {
		for _, l := range tcp {
			if err := l.SetDeadline(time.Time{}); !errors.Is(err, net.ErrClosed) {
				t.Fatalf("TCP listener still open: %v", err)
			}
		}
		for _, l := range udp {
			if err := l.SetReadDeadline(time.Time{}); !errors.Is(err, net.ErrClosed) {
				t.Fatalf("UDP listener still open: %v", err)
			}
		}
		if budget.ports != (model.InboundPortUsage{}) || budget.udpSessions != 0 {
			t.Fatalf("budget not released: %+v, UDP sessions %d", budget.ports, budget.udpSessions)
		}
		if got := registry.List(); len(got) != 0 {
			t.Fatalf("connections not released: %+v", got)
		}
	}
	assertClosed()
	failSecond = false
	for range 2 {
		tcp, udp = map[int]*net.TCPListener{}, map[int]*net.UDPConn{}
		// The logical ports map to loopback fixtures, so port selection is deterministic.
		inst, err := budget.Start(fixture, r, func(ctx context.Context, network, _ string) (net.Conn, error) {
			addr := upTCP.Addr().String()
			if network == "udp" {
				addr = upUDP.LocalAddr().String()
			}
			return dial(ctx, network, addr)
		}, stats, registry, logs)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(inst.Close)
		for port, l := range tcp {
			c := testutil.Dial(t, "tcp", l.Addr().String())
			assertEcho(t, c, "\x00tcp")
			assertEcho(t, testutil.Dial(t, "udp", udp[port].LocalAddr().String()), "udp")
			c.Close()
		}
		inst.Close()
		inst.Close() // Repeated stop must not return the budget twice.
		testutil.Eventually(t, func() bool { return len(registry.List()) == 0 })
		assertClosed()
	}
}

func TestUDPSessionBudgetSharedAcrossRules(t *testing.T) {
	var budget Budget
	for range maxUDPSessions - 1 {
		if !budget.acquireUDP() {
			t.Fatal("could not reserve session slots for fixture")
		}
	}
	registry := &telemetry.Connections{}
	up := testutil.UDP(t)
	go echoUDP(up)
	start := func(id string) (*Instance, net.Conn) {
		t.Helper()
		edge := testutil.UDP(t)
		r := model.InboundRule{ID: id, Protocol: "udp", ListenPort: edge.LocalAddr().(*net.UDPAddr).Port,
			TargetHost: "127.0.0.1", TargetPort: up.LocalAddr().(*net.UDPAddr).Port}
		inst, err := budget.Start(listeners{udp: edge}, r, (&net.Dialer{}).DialContext,
			&telemetry.Counter{}, registry, telemetry.NewLogs(10, &telemetry.Hub{}))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(inst.Close)
		return inst, testutil.Dial(t, "udp", edge.LocalAddr().String())
	}
	first, c1 := start("first")
	second, c2 := start("second")
	assertEcho(t, c1, "last slot")
	if _, err := c2.Write([]byte("no slot")); err != nil {
		t.Fatal(err)
	}
	if err := c2.SetReadDeadline(time.Now().Add(200 * time.Millisecond)); err != nil {
		t.Fatal(err)
	}
	var b [16]byte
	if _, err := c2.Read(b[:]); !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("expected no reply at session limit, got %v", err)
	}
	if sessions := registry.List(); len(sessions) != 1 || sessions[0].RuleID != "first" {
		t.Fatalf("unexpected sessions: %+v", sessions)
	}
	first.Close()
	if err := c2.SetReadDeadline(time.Now().Add(3 * time.Second)); err != nil {
		t.Fatal(err)
	}
	assertEcho(t, c2, "slot reused")
	second.Close()
	if budget.udpSessions != maxUDPSessions-1 {
		t.Fatalf("UDP session not released: %d", budget.udpSessions)
	}
}
