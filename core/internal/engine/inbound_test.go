package engine

import (
	"context"
	"errors"
	"io"
	"net"
	"os"
	"testing"
	"time"

	"github.com/JxQg/headfacility/core/internal/config"
	"github.com/JxQg/headfacility/core/internal/model"
	"github.com/JxQg/headfacility/core/internal/testutil"
)

type inboundLoopNode struct {
	Node
	ip        string
	listeners []*net.TCPListener
	packets   []*net.UDPConn
	t         *testing.T
}

func (n *inboundLoopNode) Listen(_, _ string) (net.Listener, error) {
	l := testutil.TCP(n.t)
	n.listeners = append(n.listeners, l)
	return l, nil
}

func (n *inboundLoopNode) ListenUDP(_ int) ([]net.PacketConn, error) {
	p := testutil.UDP(n.t)
	n.packets = append(n.packets, p)
	return []net.PacketConn{p}, nil
}

func (n *inboundLoopNode) View(context.Context) (NodeView, error) {
	return NodeView{State: model.Running, IPs: []string{n.ip}}, nil
}

func TestMixedInboundRangeReconcilesAndRebindsUDP(t *testing.T) {
	store, err := config.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	origin := testutil.EchoTCP(t)
	syncPorts := false
	rule := model.InboundRule{
		ID: "mixed", ProfileID: "profile", Name: "mixed", Enabled: true,
		Protocols: []string{"tcp", "http", "udp"}, ListenPort: 8800, ListenPortEnd: 8801,
		TargetHost: "127.0.0.1", TargetPort: origin.Addr().(*net.TCPAddr).Port, TargetPortSync: &syncPorts,
	}
	if err := store.Update(func(d *model.ConfigExportBundle) error {
		d.Profiles = []model.StoredProfile{{ID: rule.ProfileID, ProfileUpsertRequest: model.ProfileUpsertRequest{Name: "Profile", Hostname: "node"}}}
		d.Inbounds = []model.InboundRule{rule}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	n := &inboundLoopNode{t: t, ip: "100.64.0.2"}
	e := New(t.Context(), store, nil)
	a := &activeNode{id: rule.ProfileID, ctx: t.Context(), node: n, in: map[string]*inboundRun{}, out: map[string]*outboundRun{}}
	e.active, e.state = a, model.Running
	t.Cleanup(func() { e.closeRulesLocked(a) })
	e.Reconcile()
	if len(n.listeners) != 2 || len(n.packets) != 2 || !e.Status().InboundStatuses[rule.ID].Listening {
		t.Fatalf("unexpected start: %d TCP, %d UDP, %+v", len(n.listeners), len(n.packets), e.Status().InboundStatuses[rule.ID])
	}
	assertClosed := func(first int) {
		t.Helper()
		for i := first; i < first+2; i++ {
			if err := n.listeners[i].SetDeadline(time.Time{}); !errors.Is(err, net.ErrClosed) {
				t.Fatalf("TCP listener survived reconciliation: %v", err)
			}
			if err := n.packets[i].SetReadDeadline(time.Time{}); !errors.Is(err, net.ErrClosed) {
				t.Fatalf("UDP listener survived reconciliation: %v", err)
			}
		}
	}
	c := testutil.Dial(t, "tcp", n.listeners[0].Addr().String())
	if _, err := c.Write([]byte{0}); err != nil {
		t.Fatal(err)
	}
	var b [1]byte
	if _, err := io.ReadFull(c, b[:]); err != nil || b[0] != 0 {
		t.Fatalf("mixed TCP relay did not start: %x, %v", b, err)
	}
	setEnabled := func(enabled bool) {
		t.Helper()
		if err := store.Update(func(d *model.ConfigExportBundle) error { d.Inbounds[0].Enabled = enabled; return nil }); err != nil {
			t.Fatal(err)
		}
		e.Reconcile()
		if got := e.Status().InboundStatuses[rule.ID].Listening; got != enabled {
			t.Fatalf("toggle %t -> listening=%t", enabled, got)
		}
	}
	setEnabled(false)
	assertClosed(0)
	if _, err := c.Read(b[:]); err == nil || errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("active socket not closed by disable: %v", err)
	}
	setEnabled(true)
	if len(n.listeners) != 4 || len(n.packets) != 4 {
		t.Fatal("enable did not rebuild both ranges")
	}
	a.view.IPs = []string{n.ip}
	n.ip = "100.64.0.3"
	e.refresh(a, n)
	assertClosed(2)
	if len(n.listeners) != 6 || len(n.packets) != 6 || !e.Status().InboundStatuses[rule.ID].Listening {
		t.Fatal("IP change did not rebuild the mixed range")
	}
}
