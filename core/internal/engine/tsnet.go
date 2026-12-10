package engine

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/JxQg/headfacility/core/internal/model"
	"tailscale.com/client/local"
	"tailscale.com/feature"
	"tailscale.com/ipn"
	"tailscale.com/net/netcheck"
	"tailscale.com/net/netmon"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
	"tailscale.com/types/logger"
)

// tsnet's HTTP proxy hook is process-wide and read by both control and DERP.
// Hold the slot until Close completes so two nodes cannot share proxy policy.
var proxyURL atomic.Pointer[url.URL]
var nodeSlot atomic.Bool
var errControlRejected = errors.New("control plane reported an authentication or node error")

func init() {
	// SetProxyFunc alone falls back to WinHTTP/WPAD when it returns nil.
	// Replace the registered hooks before any goroutine uses tsnet.
	feature.HookProxyFromEnvironment = feature.Hook[func(*http.Request) (*url.URL, error)]{}
	feature.HookProxyFromEnvironment.Set(func(*http.Request) (*url.URL, error) { return proxyURL.Load(), nil })
	feature.HookProxySetTransportGetProxyConnectHeader = feature.Hook[func(*http.Transport)]{}
	feature.HookProxyGetAuthHeader = feature.Hook[func(*url.URL) (string, error)]{}
	feature.HookProxyGetAuthHeader.Set(func(u *url.URL) (string, error) {
		if u.User == nil {
			return "", nil
		}
		r := http.Request{Header: make(http.Header)}
		password, _ := u.User.Password()
		r.SetBasicAuth(u.User.Username(), password)
		return r.Header.Get("Authorization"), nil
	})
}

type tsNode struct {
	srv               *tsnet.Server
	lc                *local.Client
	proxy             *url.URL
	started, ownsSlot bool
}

func newTSNode(p model.StoredProfile, dir, key string) Node {
	control := p.ControlURL
	if control == "" {
		control = ipn.DefaultControlURL
	}
	n := &tsNode{srv: &tsnet.Server{Dir: dir, Hostname: p.Hostname, ControlURL: control, AuthKey: key, Logf: logger.Discard, UserLogf: logger.Discard}}
	if p.ProxyMode == "custom" {
		n.proxy, _ = url.Parse(p.CustomProxyURL)
	}
	return n
}

func (n *tsNode) Start() error {
	defer func() { n.srv.AuthKey = "" }()
	if !nodeSlot.CompareAndSwap(false, true) {
		return errors.New("another tsnet node is active")
	}
	n.ownsSlot = true
	proxyURL.Store(n.proxy)
	n.started = true
	var err error
	n.lc, err = n.srv.LocalClient()
	return err
}

func (n *tsNode) Close() error {
	if n.ownsSlot {
		defer func() { proxyURL.Store(nil); nodeSlot.Store(false) }()
	}
	if !n.started {
		return nil
	}
	return n.srv.Close()
}

func (n *tsNode) Listen(network, addr string) (net.Listener, error) {
	return n.srv.Listen(network, addr)
}

func (n *tsNode) ListenUDP(port int) ([]net.PacketConn, error) {
	ip4, ip6 := n.srv.TailscaleIPs()
	var sockets []net.PacketConn
	// tsnet requires concrete node IPs for UDP (unlike its TCP listener).
	for _, ip := range []netip.Addr{ip4, ip6} {
		if !ip.IsValid() {
			continue
		}
		addr := net.JoinHostPort(ip.String(), strconv.Itoa(port))
		c, err := n.srv.ListenPacket("udp", addr)
		if err != nil {
			for _, p := range sockets {
				p.Close()
			}
			return nil, err
		}
		sockets = append(sockets, c)
	}
	if len(sockets) == 0 {
		return nil, errors.New("node has no tailnet IPs")
	}
	return sockets, nil
}

func (n *tsNode) Dial(ctx context.Context, network, addr string) (net.Conn, error) {
	return n.srv.Dial(ctx, network, addr)
}

func (n *tsNode) Watch(ctx context.Context, refresh func(), login func(string)) error {
	w, err := n.lc.WatchIPNBus(ctx, ipn.NotifyInitialState)
	if err != nil {
		return err
	}
	defer w.Close()
	for {
		a, err := w.Next()
		if err != nil {
			return err
		}
		if a.ErrMessage != nil {
			return errControlRejected
		}
		if a.BrowseToURL != nil {
			if u := loginURL(*a.BrowseToURL); u != "" {
				login(u)
			}
		}
		if a.BrowseToURL != nil || a.State != nil || a.SelfChange != nil || a.LoginFinished != nil {
			refresh()
		}
	}
}

func loginURL(raw string) string {
	u, err := url.Parse(raw)
	if err == nil && u.Hostname() != "" && (u.Scheme == "https" || u.Scheme == "http") && u.User == nil {
		return raw
	}
	return ""
}

func (n *tsNode) View(ctx context.Context) (NodeView, error) {
	s, err := n.lc.Status(ctx)
	if err != nil {
		return NodeView{}, err
	}
	v := NodeView{IPs: ips(s.TailscaleIPs), Peers: make([]model.PeerInfo, 0, len(s.Peer)), State: model.Starting}
	switch s.BackendState {
	case "Running":
		if len(v.IPs) > 0 {
			v.State = model.Running
		}
	case "NeedsLogin", "NeedsMachineAuth":
		v.State = model.NeedsLogin
		v.LoginURL = loginURL(s.AuthURL)
	case "Stopped":
		v.State = model.Stopped
	}
	if s.Self != nil {
		v.Hostname = s.Self.HostName
		v.DNSName = s.Self.DNSName
		v.DERPRegionCode = s.Self.Relay
	}
	for _, p := range s.Peer {
		if p == nil {
			continue
		}
		last := ""
		if !p.LastSeen.IsZero() {
			last = p.LastSeen.UTC().Format(time.RFC3339Nano)
		}
		v.Peers = append(v.Peers, model.PeerInfo{ID: string(p.ID), Hostname: p.HostName, DNSName: p.DNSName, TailscaleIPs: ips(p.TailscaleIPs), OS: p.OS, Online: p.Online, Direct: p.CurAddr != "", Relay: p.Relay, CurAddr: p.CurAddr, RXBytes: p.RxBytes, TXBytes: p.TxBytes, LastSeen: last})
	}
	slices.SortFunc(v.Peers, func(a, b model.PeerInfo) int { return strings.Compare(a.ID, b.ID) })
	return v, nil
}

func ips(a []netip.Addr) []string {
	r := make([]string, 0, len(a))
	for _, ip := range a {
		r = append(r, ip.String())
	}
	return r
}

func (n *tsNode) Netcheck(ctx context.Context) (model.NetcheckResult, error) {
	dm, err := n.lc.CurrentDERPMap(ctx)
	if err != nil {
		return model.NetcheckResult{}, err
	}
	return netcheckMap(ctx, dm)
}

func offlineNetcheck(ctx context.Context) (model.NetcheckResult, error) {
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, ipn.DefaultControlURL+"/derpmap/default", nil)
	if err != nil {
		return model.NetcheckResult{}, err
	}
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.Proxy = nil
	defer tr.CloseIdleConnections()
	res, err := (&http.Client{Transport: tr}).Do(req)
	if err != nil {
		return model.NetcheckResult{}, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return model.NetcheckResult{}, errors.New("could not fetch default DERP map")
	}
	var dm tailcfg.DERPMap
	if err := json.NewDecoder(io.LimitReader(res.Body, 4<<20)).Decode(&dm); err != nil {
		return model.NetcheckResult{}, err
	}
	return netcheckMap(ctx, &dm)
}

func netcheckMap(ctx context.Context, dm *tailcfg.DERPMap) (model.NetcheckResult, error) {
	if dm == nil || len(dm.Regions) == 0 {
		return model.NetcheckResult{}, errors.New("no DERP map available")
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	mon := netmon.NewStatic()
	defer mon.Close()
	client := &netcheck.Client{NetMon: mon, Logf: logger.Discard}
	if err := client.Standalone(ctx, ""); err != nil {
		return model.NetcheckResult{}, err
	}
	r, err := client.GetReport(ctx, dm, nil)
	if err != nil {
		return model.NetcheckResult{}, err
	}
	o := model.NetcheckResult{CheckedAt: r.Now.UTC().Format(time.RFC3339Nano), UDP: r.UDP, IPv4: r.IPv4, IPv6: r.IPv6, PreferredDERPID: int(r.PreferredDERP), DERPLatencies: []model.DERPLatency{}}
	if r.GlobalV4.IsValid() {
		o.GlobalV4 = r.GlobalV4.String()
	}
	if v, ok := r.MappingVariesByDestIP.Get(); ok {
		o.MappingVariesByDestIP = &v
	}
	if region := dm.Regions[r.PreferredDERP]; region != nil {
		o.PreferredDERPName = region.RegionName
	}
	for _, id := range dm.RegionIDs() {
		if lat, ok := r.RegionLatency[id]; ok && dm.Regions[id] != nil {
			region := dm.Regions[id]
			o.DERPLatencies = append(o.DERPLatencies, model.DERPLatency{RegionID: int(id), RegionCode: region.RegionCode, RegionName: region.RegionName, LatencyMS: float64(lat) / float64(time.Millisecond)})
		}
	}
	return o, nil
}
