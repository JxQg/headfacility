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
	"os"
	goruntime "runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/JxQg/headfacility/core/internal/model"
	"tailscale.com/client/local"
	"tailscale.com/envknob"
	"tailscale.com/feature"
	"tailscale.com/ipn"
	"tailscale.com/net/dnscache"
	"tailscale.com/net/netcheck"
	"tailscale.com/net/netmon"
	"tailscale.com/net/netns"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
	"tailscale.com/types/logger"
)

// tsnet's HTTP proxy hook is process-wide and read by both control and DERP.
// Hold the slot until Close completes so two nodes cannot share proxy policy.
var proxyURL atomic.Pointer[url.URL]
var nodeSlot atomic.Bool
var errControlRejected = errors.New("control plane reported an authentication or node error")

type controlRejectedError struct {
	msg string
}

func (e *controlRejectedError) Error() string {
	if e.msg == "" {
		return errControlRejected.Error()
	}
	return e.msg
}

func (e *controlRejectedError) Unwrap() error { return errControlRejected }

func init() {
	// On Windows, tailscale's dnscache defaults to Go's pure-Go DNS resolver,
	// which ignores TUN interfaces without a default gateway (e.g. Mihomo/Bettbox
	// TUN adapters) and can time out resolving self-hosted Headscale domains.
	// Use the OS resolver instead, matching darwin/ios/android.
	if goruntime.GOOS == "windows" {
		dnscache.Get().Forward = &net.Resolver{PreferGo: false}
	}
	// Respect OS routing tables when binding outbound sockets on Windows/macOS
	// so proxy TUN fake-IP destinations (e.g. 198.18.0.0/15) still route cleanly
	// while official Tailscale TUN interfaces remain avoided. Set the envknob
	// (not just netns.SetBindToInterfaceByRoute) so netmap capability updates
	// in ipnlocal cannot reset it back to false.
	if goruntime.GOOS == "windows" || goruntime.GOOS == "darwin" {
		envknob.Setenv("TS_BIND_TO_INTERFACE_BY_ROUTE", "true")
		netns.SetBindToInterfaceByRoute(logger.Discard, true)
	}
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
	forceAuthKey      bool
	started, ownsSlot bool
	warnMu            sync.Mutex
	transientWarn     string
}

func newTSNode(p model.StoredProfile, dir, key string) Node {
	control := strings.TrimRight(strings.TrimSpace(p.ControlURL), "/")
	if control == "" {
		control = ipn.DefaultControlURL
	}
	key = strings.TrimSpace(key)
	n := &tsNode{
		srv:          &tsnet.Server{Dir: dir, Hostname: p.Hostname, ControlURL: control, AuthKey: key, Logf: logger.Discard, UserLogf: logger.Discard},
		forceAuthKey: key != "",
	}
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
	if n.forceAuthKey {
		// Ensure an explicitly supplied Pre-Auth Key is honored even if a stale
		// tailscaled.state already exists on disk. nodeSlot serializes Start().
		_ = os.Setenv("TSNET_FORCE_LOGIN", "1")
		defer func() { _ = os.Unsetenv("TSNET_FORCE_LOGIN") }()
	}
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
			if warn, retryable := classifyRetryableControlError(*a.ErrMessage); retryable {
				n.setTransientWarn(warn)
				refresh()
				continue
			}
			return &controlRejectedError{msg: classifyControlRejected(*a.ErrMessage)}
		}
		if a.BrowseToURL != nil {
			if u := loginURL(*a.BrowseToURL); u != "" {
				n.setTransientWarn("")
				login(u)
			}
		}
		if a.BrowseToURL != nil || a.State != nil || a.SelfChange != nil || a.LoginFinished != nil {
			refresh()
		}
	}
}

func (n *tsNode) setTransientWarn(msg string) {
	n.warnMu.Lock()
	n.transientWarn = msg
	n.warnMu.Unlock()
}

func (n *tsNode) getTransientWarn() string {
	n.warnMu.Lock()
	defer n.warnMu.Unlock()
	return n.transientWarn
}

// classifyRetryableControlError identifies visible control errors where
// tailscale's controlclient will automatically retry (e.g. HTTP 429 rate limit).
func classifyRetryableControlError(raw string) (string, bool) {
	lower := strings.ToLower(strings.TrimSpace(raw))
	if strings.Contains(lower, "rate limited") || strings.Contains(lower, "retry after") || strings.Contains(lower, "too many requests") {
		return "Control plane rate limited registration; retrying automatically", true
	}
	return "", false
}

// classifyControlRejected maps raw control-plane rejection text into a
// controlled, static diagnostic message so untrusted remote text or secrets
// (such as pre-auth keys or proxy credentials) can never be echoed into status
// or logs.
func classifyControlRejected(raw string) string {
	lower := strings.ToLower(strings.TrimSpace(raw))
	switch {
	case lower == "":
		return errControlRejected.Error()
	case strings.Contains(lower, "expired") && (strings.Contains(lower, "auth") || strings.Contains(lower, "key")):
		return "Control plane rejected authentication: pre-auth key has expired"
	case (strings.Contains(lower, "already used") || strings.Contains(lower, "used") || strings.Contains(lower, "single-use") || strings.Contains(lower, "reusable")) && (strings.Contains(lower, "auth") || strings.Contains(lower, "key")):
		return "Control plane rejected authentication: pre-auth key has already been used"
	case strings.Contains(lower, "invalid pre auth key") || strings.Contains(lower, "invalid pre-auth key") || strings.Contains(lower, "invalid authkey") || strings.Contains(lower, "invalid auth key") || strings.Contains(lower, "preauth") || strings.Contains(lower, "pre-auth") || strings.Contains(lower, "authkey") || strings.Contains(lower, "auth key"):
		return "Control plane rejected authentication: invalid pre-auth key"
	case strings.Contains(lower, "tailnet requires logging") || strings.Contains(lower, "no-logs-no-support"):
		return "Control plane requires audit logging which is disabled in this client"
	case strings.Contains(lower, "node removed") || strings.Contains(lower, "machine deleted") || strings.Contains(lower, "node not found"):
		return "Control plane reported this node was removed; reset node state and reconnect"
	case strings.Contains(lower, "unauthorized") || strings.Contains(lower, "forbidden") || strings.Contains(lower, "permission denied"):
		return "Control plane denied node registration (unauthorized)"
	case strings.Contains(lower, "user") && (strings.Contains(lower, "not found") || strings.Contains(lower, "disabled")):
		return "Control plane rejected registration: user account is missing or disabled"
	case strings.Contains(lower, "tag") && (strings.Contains(lower, "invalid") || strings.Contains(lower, "not allowed") || strings.Contains(lower, "forbidden")):
		return "Control plane rejected registration: advertised tags are not permitted"
	default:
		return errControlRejected.Error()
	}
}

// classifyHealthMessage maps raw tailscale health strings into controlled
// diagnostic categories without echoing raw URLs, credentials, or server bodies.
func classifyHealthMessage(raw string) string {
	lower := strings.ToLower(strings.TrimSpace(raw))
	switch {
	case lower == "",
		lower == "you are logged out.",
		lower == "tailscale is starting. please wait.",
		lower == "tailscale is stopped.":
		return ""
	case strings.Contains(lower, "rate limited") || strings.Contains(lower, "retry after") || strings.Contains(lower, "too many requests"):
		return "Control plane rate limited registration; retrying automatically"
	case strings.Contains(lower, "invalid pre auth key") || strings.Contains(lower, "invalid pre-auth key") || strings.Contains(lower, "invalid authkey") || strings.Contains(lower, "invalid auth key"):
		return "Control plane rejected authentication: invalid pre-auth key"
	case strings.Contains(lower, "expired") && (strings.Contains(lower, "auth") || strings.Contains(lower, "key")):
		return "Control plane rejected authentication: pre-auth key has expired"
	case strings.Contains(lower, "proxyconnect") || strings.Contains(lower, "socks") || strings.Contains(lower, "proxy"):
		return "Unable to reach control plane via configured proxy"
	case strings.Contains(lower, "lookup ") || strings.Contains(lower, "no such host") || strings.Contains(lower, "server misbehaving") || strings.Contains(lower, "dns"):
		if strings.Contains(lower, "i/o timeout") || strings.Contains(lower, "timeout") {
			return "DNS lookup timed out while contacting the control plane"
		}
		return "DNS resolution failed while contacting the control plane"
	case strings.Contains(lower, "x509:") || strings.Contains(lower, "tls:") || strings.Contains(lower, "certificate"):
		return "TLS handshake or certificate verification failed while contacting the control plane"
	case strings.Contains(lower, "connection refused"):
		return "Control plane refused the connection"
	case strings.Contains(lower, "i/o timeout") || strings.Contains(lower, "context deadline exceeded") || strings.Contains(lower, "timeout"):
		return "Connection to the control plane timed out"
	case strings.Contains(lower, "network is down") || strings.Contains(lower, "network is unreachable") || strings.Contains(lower, "no route to host"):
		return "Network is unreachable while contacting the control plane"
	case strings.Contains(lower, "http 401") || strings.Contains(lower, "http 403"):
		return "Control plane denied the registration request (HTTP 401/403)"
	case strings.Contains(lower, "http 404"):
		return "Control plane endpoint not found (HTTP 404); verify the Control URL"
	case strings.Contains(lower, "http 5"):
		return "Control plane returned a server error (HTTP 5xx)"
	case strings.Contains(lower, "fetch control key") || strings.Contains(lower, "register request") || strings.Contains(lower, "getnoiseclient") || strings.Contains(lower, "coordination server"):
		return "Unable to contact the control plane; retrying"
	case strings.Contains(lower, "relay server") || strings.Contains(lower, "derp"):
		return "Unable to connect to a DERP relay server"
	case strings.Contains(lower, "last login error"):
		return "Waiting for control plane authentication; check network and credentials"
	default:
		return ""
	}
}

func extractHealthError(health []string) string {
	const loginErrPrefix = "You are logged out. The last login error was: "
	for _, h := range health {
		if strings.HasPrefix(h, loginErrPrefix) {
			if msg := classifyHealthMessage(h); msg != "" {
				return msg
			}
		}
	}
	for _, h := range health {
		if msg := classifyHealthMessage(h); msg != "" {
			return msg
		}
	}
	return ""
}

func isHexLabel(label string) bool {
	if len(label) < 2 || label[0] != '0' || (label[1] != 'x' && label[1] != 'X') {
		return false
	}
	for i := 2; i < len(label); i++ {
		c := label[i]
		isHex := (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
		if !isHex {
			return false
		}
	}
	return true
}

// validURLHost aligns host validation with WHATWG/Rust url::Url parsing:
// accepts bracketed IPv6 literals, valid IPv4 literals, or valid DNS hostnames
// whose final label is not a WHATWG numeric/hex IPv4-number token.
func validURLHost(rawHost, host string) bool {
	if host == "" || len(host) > 253 {
		return false
	}
	if strings.HasPrefix(rawHost, "[") {
		ip, err := netip.ParseAddr(host)
		return err == nil && ip.Is6() && ip.Zone() == ""
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		return ip.Is4()
	}
	if strings.ContainsAny(host, ":[]") {
		return false
	}
	trimmed := strings.TrimSuffix(host, ".")
	if trimmed == "" {
		return false
	}
	labels := strings.Split(trimmed, ".")
	for i, label := range labels {
		if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		allDigits := true
		for j := 0; j < len(label); j++ {
			c := label[j]
			isDigit := c >= '0' && c <= '9'
			isAlpha := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
			if !isDigit && !isAlpha && c != '-' {
				return false
			}
			if !isDigit {
				allDigits = false
			}
		}
		if i == len(labels)-1 && (allDigits || isHexLabel(label)) {
			return false
		}
	}
	return true
}

// loginURL validates an interactive browser login URL using the same strict
// scheme/host/control-character rules enforced by Tauri's open_external_url command.
func loginURL(raw string) string {
	if !(strings.HasPrefix(raw, "https://") || strings.HasPrefix(raw, "http://")) {
		return ""
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < 0x20 || raw[i] == 0x7f {
			return ""
		}
	}
	u, err := url.Parse(raw)
	if err != nil || !validURLHost(u.Host, u.Hostname()) || u.User != nil {
		return ""
	}
	if p := u.Port(); p != "" {
		n, err := strconv.Atoi(p)
		if err != nil || n < 1 || n > 65535 {
			return ""
		}
	}
	return u.String()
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
			n.setTransientWarn("")
			v.State = model.Running
		}
	case "NeedsLogin":
		if u := loginURL(s.AuthURL); u != "" {
			n.setTransientWarn("")
			v.State = model.NeedsLogin
			v.LoginURL = u
		} else {
			// tsnet transiently reports NeedsLogin with an empty AuthURL while
			// connecting (including Pre-Auth Key flows) or retrying after control
			// plane/DNS errors. Stay Starting and surface any controlled diagnostic.
			v.LastError = extractHealthError(s.Health)
			if v.LastError == "" {
				v.LastError = n.getTransientWarn()
			}
		}
	case "NeedsMachineAuth":
		if u := loginURL(s.AuthURL); u != "" {
			n.setTransientWarn("")
			v.State = model.NeedsLogin
			v.LoginURL = u
		} else {
			v.LastError = extractHealthError(s.Health)
			if v.LastError == "" {
				v.LastError = n.getTransientWarn()
			}
			if v.LastError == "" {
				v.LastError = "Node registered; waiting for machine authorization on the control plane"
			}
		}
	case "Stopped":
		n.setTransientWarn("")
		v.State = model.Stopped
	default:
		if u := loginURL(s.AuthURL); u != "" {
			n.setTransientWarn("")
			v.State = model.NeedsLogin
			v.LoginURL = u
		} else {
			v.LastError = extractHealthError(s.Health)
			if v.LastError == "" {
				v.LastError = n.getTransientWarn()
			}
		}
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
