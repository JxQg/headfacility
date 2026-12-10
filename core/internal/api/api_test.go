package api

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/JxQg/headfacility/core/internal/config"
	"github.com/JxQg/headfacility/core/internal/engine"
	"github.com/JxQg/headfacility/core/internal/model"
	"github.com/JxQg/headfacility/core/internal/testutil"
)

type stubNode struct {
	key         string
	ready       atomic.Bool
	readyNotify chan struct{}
	closed      atomic.Bool
}

func (s *stubNode) Start() error { return nil }
func (s *stubNode) Close() error { s.closed.Store(true); return nil }
func (s *stubNode) Listen(n, addr string) (net.Listener, error) {
	_, p, _ := net.SplitHostPort(addr)
	return net.Listen(n, "127.0.0.1:"+p)
}
func (s *stubNode) ListenUDP(p int) ([]net.PacketConn, error) {
	c, e := net.ListenPacket("udp4", fmt.Sprint("127.0.0.1:", p))
	if e != nil {
		return nil, e
	}
	return []net.PacketConn{c}, nil
}
func (s *stubNode) Dial(ctx context.Context, n, addr string) (net.Conn, error) {
	return (&net.Dialer{}).DialContext(ctx, n, addr)
}
func (s *stubNode) Watch(ctx context.Context, refresh func(), login func(string)) error {
	login("https://control.example/register/private")
	refresh()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-s.readyNotify:
		s.ready.Store(true)
		refresh()
	}
	<-ctx.Done()
	return ctx.Err()
}
func (s *stubNode) View(context.Context) (engine.NodeView, error) {
	if !s.ready.Load() {
		return engine.NodeView{State: model.NeedsLogin, LoginURL: "https://control.example/register/private"}, nil
	}
	return engine.NodeView{State: model.Running, Hostname: "node", IPs: []string{"100.64.0.3"}, Peers: []model.PeerInfo{{ID: "peer-a", Online: true, TailscaleIPs: []string{"100.64.0.4"}}}}, nil
}
func (s *stubNode) Netcheck(context.Context) (model.NetcheckResult, error) {
	return model.NetcheckResult{CheckedAt: config.Now(), UDP: true, PreferredDERPID: 4, DERPLatencies: []model.DERPLatency{{RegionID: 4, RegionCode: "test", RegionName: "Test Region", LatencyMS: 4.5}}}, nil
}

func TestAPIAuthCRUDAndSSE(t *testing.T) {
	dir := t.TempDir()
	store, err := config.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	stub := &stubNode{readyNotify: make(chan struct{})}
	e := engine.New(ctx, store, func(_ model.StoredProfile, dir, key string) engine.Node {
		stub.key = key
		if err := os.WriteFile(filepath.Join(dir, "tailscaled.state"), []byte("local-identity"), 0600); err != nil {
			t.Error(err)
		}
		return stub
	})
	s := httptest.NewServer(New(ctx, e, "apitoken", cancel))
	t.Cleanup(s.Close)
	t.Cleanup(func() { cancel(); _, _ = e.Disconnect("") })
	cl := s.Client()
	cl.Timeout = 4 * time.Second
	call := func(method, path, body string, auth bool, status int, out any) string {
		t.Helper()
		r, err := http.NewRequest(method, s.URL+"/api/v1"+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		if auth {
			r.Header.Set("Authorization", "Bearer apitoken")
		}
		v, err := cl.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		b, err := io.ReadAll(v.Body)
		v.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		if v.StatusCode != status {
			t.Fatalf("%s %s = %d, want %d: %s", method, path, v.StatusCode, status, b)
		}
		if out != nil {
			if err := json.Unmarshal(b, out); err != nil {
				t.Fatalf("decode %s: %v", b, err)
			}
		}
		return string(b)
	}
	call("GET", "/health", "", false, 200, nil)
	for _, path := range []string{"/status", "/events", "/profiles", "/unknown"} {
		call("GET", path, "", false, 401, nil)
	}
	call("POST", "/health", "", false, 401, nil)
	call("POST", "/health", "", true, 405, nil)
	call("GET", "/unknown", "", true, 404, nil)
	var p model.Profile
	call("POST", "/profiles", `{"name":"profile","hostname":"machine","controlUrl":"https://control.example","authKey":"not-in-profile"}`, true, 201, &p)
	if p.NodeMode != "single" || p.ProxyMode != "direct" || p.HasState {
		t.Fatalf("profile %v", p)
	}
	id := p.ID
	pp := "/profiles/" + id
	q := "?profileId=" + id
	call("PUT", pp, `{"name":"renamed","hostname":"machine","proxyMode":"custom","customProxyUrl":"http://u:pwd@127.0.0.1:9888","controlUrl":"https://control.example"}`, true, 200, &p)
	call("GET", "/profiles", "", true, 200, nil)
	if v := call("GET", "/tools/mihomo-snippet"+q, "", true, 200, nil); !strings.Contains(v, "control.example") || !strings.Contains(v, "100.64.0.0/10") {
		t.Fatalf("snippet %s", v)
	}
	up := testutil.EchoTCP(t)
	edge := testutil.TCP(t)
	port := edge.Addr().(*net.TCPAddr).Port
	edge.Close()
	var ir model.InboundRule
	body := fmt.Sprintf(`{"profileId":%q,"name":"tcp-rule","enabled":true,"protocol":"tcp","listenPort":%d,"targetHost":"127.0.0.1","targetPort":%d}`, id, port, up.Addr().(*net.TCPAddr).Port)
	call("POST", "/inbounds", body, true, 201, &ir)
	if v := call("POST", "/inbounds", strings.Replace(body, `"tcp"`, `"http"`, 1), true, 409, nil); !strings.Contains(v, "PORT_CONFLICT") {
		t.Fatal(v)
	}
	call("GET", "/inbounds"+q, "", true, 200, nil)
	ip := "/inbounds/" + ir.ID
	var pr model.ProbeResult
	call("POST", ip+"/probe", "", true, 200, &pr)
	if !pr.Reachable {
		t.Fatalf("probe failed: %+v", pr)
	}
	call("PUT", ip, `{"note":"updated","id":"ignored"}`, true, 200, &ir)
	if ir.Note != "updated" || ip != "/inbounds/"+ir.ID {
		t.Fatal(ir)
	}
	sseCtx, sseCancel := context.WithTimeout(ctx, 8*time.Second)
	defer sseCancel()
	sseReq, _ := http.NewRequestWithContext(sseCtx, "GET", s.URL+"/api/v1/events", nil)
	sseReq.Header.Set("Authorization", "Bearer apitoken")
	sse, err := s.Client().Do(sseReq)
	if err != nil || sse.StatusCode != 200 || sse.Header.Get("Content-Type") != "text/event-stream" {
		t.Fatalf("bad SSE response %v %v", sse, err)
	}
	defer sse.Body.Close()
	reader := bufio.NewReader(sse.Body)
	waitEvent := func(kind string, has string) {
		t.Helper()
		for {
			line, err := reader.ReadString('\n')
			if err != nil {
				t.Fatalf("read SSE %s: %v", kind, err)
			}
			if line != "event: "+kind+"\n" {
				continue
			}
			d, err := reader.ReadString('\n')
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(d, has) {
				return
			}
		}
	}
	waitEvent("status", `"stopped"`)
	call("POST", pp+"/connect", `{"authKey":"one-use-key"}`, true, 200, nil)
	waitEvent("login_url", `control.example/register/private`)
	close(stub.readyNotify)
	waitEvent("peers", "peer-a")
	waitEvent("status", `"listening":true`)
	if stub.key != "one-use-key" {
		t.Fatal("key not passed to node")
	}
	raw, err := os.ReadFile(filepath.Join(dir, "config.json"))
	if err != nil || strings.Contains(string(raw), "one-use-key") || strings.Contains(string(raw), "authKey") || strings.Contains(string(raw), "not-in-profile") {
		t.Fatal("credential persisted")
	}
	c := testutil.Dial(t, "tcp", "127.0.0.1:"+strconv.Itoa(port))
	c.Write([]byte("api-echo"))
	b := make([]byte, 8)
	if _, err := io.ReadFull(c, b); err != nil || string(b) != "api-echo" {
		t.Fatalf("relay: %q %v", b, err)
	}
	waitEvent("status", `"totalBytesIn":8`)
	call("GET", "/connections", "", true, 200, nil)
	call("GET", "/peers", "", true, 200, nil)
	call("POST", ip+"/toggle", `{"enabled":false}`, true, 200, &ir)
	if ir.Enabled {
		t.Fatal("still enabled")
	}
	if _, err := c.Read(b); err == nil {
		t.Fatal("disabling the rule left the socket open")
	}
	call("POST", ip+"/toggle", `{"enabled":true}`, true, 200, &ir)
	if !ir.Enabled {
		t.Fatal("still disabled")
	}
	bind := testutil.TCP(t)
	bindAddr := bind.Addr().String()
	bind.Close()
	var out model.OutboundSnapshot
	call("PUT", "/outbound/proxy"+q, fmt.Sprintf(`{"enabled":true,"listenAddr":%q}`, bindAddr), true, 200, &out)
	if !out.ProxyListening {
		t.Fatalf("proxy didn't start: %v", out.ProxyLastError)
	}
	call("GET", "/outbound"+q, "", true, 200, nil)
	call("PUT", "/outbound/proxy"+q, `{"enabled":false}`, true, 200, &out)
	var rf model.OutboundForwardRule
	body = fmt.Sprintf(`{"profileId":%q,"name":"port forward","enabled":true,"localBindAddr":%q,"remoteTarget":%q,"protocol":"tcp"}`, id, bindAddr, up.Addr())
	call("POST", "/outbound/forwards", body, true, 201, &rf)
	fp := "/outbound/forwards/" + rf.ID
	call("PUT", fp, `{"note":"forward note"}`, true, 200, nil)
	call("POST", fp+"/toggle", `{"enabled":false}`, true, 200, nil)
	call("DELETE", fp, "", true, 200, nil)
	call("POST", "/diagnostics/netcheck", "", true, 200, nil)
	var status model.NodeStatus
	call("GET", "/status", "", true, 200, &status)
	if status.DERPRegionCode != "test" || status.DERPLatencyMS == nil || *status.DERPLatencyMS != 4.5 {
		t.Fatalf("status missing DERP: %+v", status)
	}
	call("GET", "/settings", "", true, 200, nil)
	call("PUT", "/settings", `{"theme":"dark","language":"en-US","logRetentionLimit":5}`, true, 200, nil)
	e.Logs.Add("info", "system", "", "test message", nil)
	waitEvent("log", "test message")
	call("GET", "/logs?limit=10&category=system", "", true, 200, nil)
	call("DELETE", "/logs", "", true, 200, nil)
	diag := call("GET", "/diagnostics/export", "", true, 200, nil)
	export := call("GET", "/config/export", "", true, 200, nil)
	for _, secret := range []string{"hasState", "one-use-key", "pwd", "local-identity", "100.64.0.3", "register/private"} {
		if strings.Contains(export, secret) || strings.Contains(diag, secret) {
			t.Fatalf("leaked %s", secret)
		}
	}
	call("POST", "/config/import", export, true, 200, nil)
	call("DELETE", ip, "", true, 200, nil)
	call("POST", pp+"/disconnect", "", true, 200, nil)
	if !stub.closed.Load() {
		t.Fatal("node close did not run")
	}
	call("POST", pp+"/reset-state", "", true, 200, nil)
	if _, err := os.Stat(filepath.Join(dir, "states", id)); !os.IsNotExist(err) {
		t.Fatalf("state remained: %v", err)
	}
	call("DELETE", pp, "", true, 200, nil)
	call("POST", "/shutdown", "", true, 200, nil)
	if ctx.Err() == nil {
		t.Fatal("shutdown wasn't requested")
	}
}
