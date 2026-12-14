package forward

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/JxQg/headfacility/core/internal/model"
	"github.com/JxQg/headfacility/core/internal/telemetry"
	"github.com/JxQg/headfacility/core/internal/testutil"
)

type listeners struct {
	tcp net.Listener
	udp net.PacketConn
}

func (l listeners) Listen(network, address string) (net.Listener, error) { return l.tcp, nil }
func (l listeners) ListenUDP(int) ([]net.PacketConn, error)              { return []net.PacketConn{l.udp}, nil }

func TestTCPEchoAndCounters(t *testing.T) {
	up := testutil.EchoTCP(t)
	edge := testutil.TCP(t)
	stats := &telemetry.Counter{}
	stats.Tick(time.Now())
	registry := &telemetry.Connections{}
	r := model.InboundRule{ID: "echo", Protocol: "tcp", ListenPort: edge.Addr().(*net.TCPAddr).Port, TargetHost: "127.0.0.1", TargetPort: up.Addr().(*net.TCPAddr).Port}
	f, err := Start(listeners{tcp: edge}, r, (&net.Dialer{}).DialContext, stats, registry, telemetry.NewLogs(20, &telemetry.Hub{}))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	c := testutil.Dial(t, "tcp", edge.Addr().String())
	const payload = "literal headers \r\n\x00"
	if _, err := io.WriteString(c, payload); err != nil {
		t.Fatal(err)
	}
	b := make([]byte, len(payload))
	if _, err := io.ReadFull(c, b); err != nil || string(b) != payload {
		t.Fatalf("echo %q: %v", b, err)
	}
	testutil.Eventually(t, func() bool {
		v := registry.List()
		return len(v) == 1 && v[0].BytesIn == uint64(len(payload)) && v[0].BytesOut == uint64(len(payload))
	})
	stats.Tick(time.Now().Add(time.Second))
	s := stats.Status(r.ID, true, "")
	if s.ActiveConnections != 1 || s.RateInBps == 0 || s.RateOutBps == 0 {
		t.Fatalf("bad stats: %+v", s)
	}
	if err := c.(*net.TCPConn).CloseWrite(); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Read(b); err != io.EOF {
		t.Fatalf("expected propagated half-close, got %v", err)
	}
	testutil.Eventually(t, func() bool { return len(registry.List()) == 0 })
}

func TestHTTPHeadersTLSWebSocketAndAccessLogs(t *testing.T) {
	observed := make(chan *http.Request, 1)
	up := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/socket" {
			c, br, err := w.(http.Hijacker).Hijack()
			if err != nil {
				return
			}
			defer c.Close()
			fmt.Fprint(br, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n")
			br.Flush()
			buf := make([]byte, 8)
			if _, err := io.ReadFull(br, buf); err != nil {
				return
			}
			for i := 0; i < 2; i++ {
				buf[6+i] ^= buf[2+i]
			}
			c.Write(append([]byte{0x81, 2}, buf[6:]...))
			return
		}
		observed <- r.Clone(context.Background())
		_, _ = io.Copy(w, r.Body)
	}))
	defer up.Close()
	edge := testutil.TCP(t)
	logs := telemetry.NewLogs(20, &telemetry.Hub{})
	stats := &telemetry.Counter{}
	r := model.InboundRule{ID: "web", Protocol: "http", ListenPort: edge.Addr().(*net.TCPAddr).Port, TargetHost: "127.0.0.1", TargetPort: up.Listener.Addr().(*net.TCPAddr).Port,
		HTTPOptions: &model.HTTPOptions{TargetScheme: "https", HostHeaderOverride: "override.internal", PreserveHost: true, PassForwardedHeaders: true, EnableAccessLog: true, InsecureSkipVerify: true}}
	f, err := Start(listeners{tcp: edge}, r, (&net.Dialer{}).DialContext, stats, &telemetry.Connections{}, logs)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	client := &http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{Proxy: nil}}
	defer client.CloseIdleConnections()
	req, _ := http.NewRequest("POST", "http://"+edge.Addr().String()+"/private?token=not-for-logs", strings.NewReader("payload"))
	req.Host = "original.internal"
	for _, k := range []string{"X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "X-Real-IP", "Forwarded"} {
		req.Header.Set(k, "forged")
	}
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	b, err := io.ReadAll(res.Body)
	res.Body.Close()
	if err != nil || res.StatusCode != 200 || string(b) != "payload" {
		t.Fatalf("response %d %q %v", res.StatusCode, b, err)
	}
	got := <-observed
	if got.Host != "override.internal" || got.Header.Get("X-Forwarded-For") != "127.0.0.1" || got.Header.Get("X-Real-IP") != "127.0.0.1" || got.Header.Get("X-Forwarded-Proto") != "http" || got.Header.Get("X-Forwarded-Host") != "original.internal" || got.Header.Get("Forwarded") != "" {
		t.Fatalf("bad proxy headers: %s %v", got.Host, got.Header)
	}
	c := testutil.Dial(t, "tcp", edge.Addr().String())
	br := bufio.NewReader(c)
	fmt.Fprint(c, "GET /socket HTTP/1.1\r\nHost: public.local\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n")
	upgrade, err := http.ReadResponse(br, nil)
	if err != nil || upgrade.StatusCode != 101 {
		t.Fatalf("upgrade: %v %v", upgrade, err)
	}
	_, _ = c.Write([]byte{0x81, 0x82, 1, 2, 3, 4, 'h' ^ 1, 'i' ^ 2})
	frame := make([]byte, 4)
	if _, err := io.ReadFull(br, frame); err != nil || string(frame[2:]) != "hi" {
		t.Fatalf("websocket frame %x %v", frame, err)
	}
	c.Close()
	testutil.Eventually(t, func() bool { return len(logs.Query(10, "info", "http_access", "web")) == 2 })
	a := logs.Query(10, "info", "http_access", "web")
	if a[0].Meta["status"] != 101 || a[1].Meta["status"] != 200 || strings.Contains(fmt.Sprint(a), "not-for-logs") {
		t.Fatalf("unexpected access logs: %v", a)
	}
	s := stats.Status("web", true, "")
	if s.BytesIn != 15 || s.BytesOut != 11 {
		t.Fatalf("unexpected HTTP payload statistics: %+v", s)
	}
}

func TestUDPForwardAndIdleCleanup(t *testing.T) {
	u := testutil.UDP(t)
	l := testutil.UDP(t)
	go echoUDP(u)
	r := model.InboundRule{ID: "dns", Protocol: "udp", ListenPort: l.LocalAddr().(*net.UDPAddr).Port, TargetHost: "127.0.0.1", TargetPort: u.LocalAddr().(*net.UDPAddr).Port, UDPOptions: &model.UDPOptions{IdleTimeoutSec: 1}}
	reg := &telemetry.Connections{}
	stats := &telemetry.Counter{}
	dial := (&net.Dialer{}).DialContext
	f, err := Start(listeners{udp: l}, r, dial, stats, reg, telemetry.NewLogs(20, &telemetry.Hub{}))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	clients := []net.Conn{testutil.Dial(t, "udp", l.LocalAddr().String()), testutil.Dial(t, "udp", l.LocalAddr().String())}
	for _, c := range clients {
		if _, err := c.Write([]byte("hello")); err != nil {
			t.Fatal(err)
		}
		b := make([]byte, 16)
		n, err := c.Read(b)
		if err != nil || string(b[:n]) != "hello" {
			t.Fatalf("udp %q %v", b[:n], err)
		}
	}
	testutil.Eventually(t, func() bool {
		s := stats.Status("dns", true, "")
		return s.ActiveConnections == 2 && s.BytesIn == 10 && s.BytesOut == 10
	})
	testutil.Eventually(t, func() bool { return len(reg.List()) == 0 })
	if res := Probe(context.Background(), r, dial); !res.Reachable {
		t.Fatalf("udp probe: %+v", res)
	}
}

func TestTCPHTTPSniffDispatch(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, "body read failed", 400)
			return
		}
		fmt.Fprintf(w, "%s %s %s %s", r.Method, r.Host, r.URL.Path, body)
	}))
	t.Cleanup(up.Close)
	echo := testutil.EchoTCP(t)
	edge := testutil.TCP(t)
	udpOrigin := testutil.UDP(t)
	go echoUDP(udpOrigin)
	edgeUDP := testutil.UDP(t)
	var dials atomic.Int32
	// Per-connection dials make it possible to assert the actual branch, not just an HTTP-looking response.
	dial := func(ctx context.Context, network, addr string) (net.Conn, error) {
		if network == "udp" {
			addr = udpOrigin.LocalAddr().String()
		} else if dials.Add(1) > 1 {
			addr = echo.Addr().String()
		}
		return (&net.Dialer{}).DialContext(ctx, network, addr)
	}
	r := model.InboundRule{
		ID: "sniff", Protocols: []string{"tcp", "http", "udp"},
		ListenPort: edge.Addr().(*net.TCPAddr).Port,
		TargetHost: "127.0.0.1", TargetPort: up.Listener.Addr().(*net.TCPAddr).Port,
		HTTPOptions: &model.HTTPOptions{TargetScheme: "http", HostHeaderOverride: "override.example", EnableAccessLog: true},
	}
	logs := telemetry.NewLogs(20, &telemetry.Hub{})
	f, err := Start(listeners{tcp: edge, udp: edgeUDP}, r, dial, &telemetry.Counter{}, &telemetry.Connections{}, logs)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	c := testutil.Dial(t, "tcp", edge.Addr().String())
	for _, part := range []string{"PR", "OPFI", "ND /hello HT", "TP/1.1\r", "\nHost: incoming.example\r\nContent-Length: 4\r\nConnection: close\r\n\r\ndata"} {
		if _, err := io.WriteString(c, part); err != nil {
			t.Fatal(err)
		}
		time.Sleep(10 * time.Millisecond)
	}
	res, err := http.ReadResponse(bufio.NewReader(c), nil)
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(res.Body)
	res.Body.Close()
	if err != nil || res.StatusCode != 200 || string(body) != "PROPFIND override.example /hello data" {
		t.Fatalf("HTTP path: %d %q %v", res.StatusCode, body, err)
	}
	testutil.Eventually(t, func() bool { return len(logs.Query(10, "info", "http_access", r.ID)) == 1 })
	for _, payload := range []string{
		"GET \x00\xffnot-http\r\nmore bytes",
		"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n",
		"GET /" + strings.Repeat("x", sniffLimit) + " HTTP/1.1\r\n\r\n",
	} {
		client := testutil.Dial(t, "tcp", edge.Addr().String())
		assertEcho(t, client, payload)
		client.Close()
	}
	assertEcho(t, testutil.Dial(t, "udp", edgeUDP.LocalAddr().String()), "udp-echo")
	if n := len(logs.Query(10, "info", "http_access", r.ID)); n != 1 {
		t.Fatalf("unexpected HTTP requests: %d", n)
	}
}

func TestTCPHTTPSniffFallsBackAfterTimeout(t *testing.T) {
	for _, prefix := range []string{"", "GET /pending"} {
		name := "server-first"
		if prefix != "" {
			name = "partial-prefix"
		}
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			origin, edge := testutil.TCP(t), testutil.TCP(t)
			go func() {
				c, err := origin.AcceptTCP()
				if err != nil {
					return
				}
				defer c.Close()
				if _, err := io.WriteString(c, "hello from origin\n"); err == nil {
					_, _ = io.Copy(c, c)
				}
			}()
			r := model.InboundRule{
				ID: "greeting", Protocols: []string{"tcp", "http"},
				ListenPort: edge.Addr().(*net.TCPAddr).Port,
				TargetHost: "127.0.0.1", TargetPort: origin.Addr().(*net.TCPAddr).Port,
			}
			f, err := Start(listeners{tcp: edge}, r, (&net.Dialer{}).DialContext, &telemetry.Counter{}, &telemetry.Connections{}, telemetry.NewLogs(10, &telemetry.Hub{}))
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(f.Close)
			c := testutil.Dial(t, "tcp", edge.Addr().String())
			_ = c.SetDeadline(time.Now().Add(6 * time.Second))
			if _, err := io.WriteString(c, prefix); err != nil {
				t.Fatal(err)
			}
			br := bufio.NewReader(c)
			if got, err := br.ReadString('\n'); err != nil || got != "hello from origin\n" {
				t.Fatalf("greeting = %q, %v", got, err)
			}
			const tail = " suffix after timeout\x00"
			if _, err := io.WriteString(c, tail); err != nil {
				t.Fatal(err)
			}
			want := prefix + tail
			b := make([]byte, len(want))
			if _, err := io.ReadFull(br, b); err != nil || string(b) != want {
				t.Fatalf("relay after deadline: %q, %v; want %q", b, err, want)
			}
		})
	}
}

func echoUDP(up *net.UDPConn) {
	var b [65536]byte
	for {
		n, addr, err := up.ReadFromUDP(b[:])
		if err != nil {
			return
		}
		_, _ = up.WriteToUDP(b[:n], addr)
	}
}

func assertEcho(t testing.TB, c net.Conn, payload string) {
	t.Helper()
	if _, err := io.WriteString(c, payload); err != nil {
		t.Fatal(err)
	}
	b := make([]byte, len(payload))
	if n, err := io.ReadFull(c, b); err != nil || string(b) != payload {
		t.Fatalf("echo: got %d bytes (match=%t), want %d, error %v", n, string(b) == payload, len(payload), err)
	}
}

type listenerFuncs struct {
	tcp func(string, string) (net.Listener, error)
	udp func(int) ([]net.PacketConn, error)
}

func (l listenerFuncs) Listen(network, address string) (net.Listener, error) {
	return l.tcp(network, address)
}
func (l listenerFuncs) ListenUDP(port int) ([]net.PacketConn, error) { return l.udp(port) }

func TestPortRangeOffsetMapping(t *testing.T) {
	for _, tc := range []struct {
		name string
		sync bool
		end  int
		want []string
	}{
		{"sync", true, 0, []string{"9000", "9001", "9002"}},
		{"manual-fixed", false, 9000, []string{"9000", "9000", "9000"}},
		{"manual-equal", false, 9002, []string{"9000", "9001", "9002"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			origin := testutil.EchoTCP(t)
			edges := []*net.TCPListener{testutil.TCP(t), testutil.TCP(t), testutil.TCP(t)}
			l := listenerFuncs{tcp: func(_, addr string) (net.Listener, error) {
				_, port, _ := net.SplitHostPort(addr)
				p, err := strconv.Atoi(port)
				if err != nil || p < 8000 || p > 8002 {
					return nil, fmt.Errorf("unexpected listen address %q", addr)
				}
				return edges[p-8000], nil
			}}
			dials := make(chan string, len(edges))
			dial := func(ctx context.Context, network, addr string) (net.Conn, error) {
				dials <- addr
				return (&net.Dialer{}).DialContext(ctx, network, origin.Addr().String())
			}
			r := model.InboundRule{ID: "range", Protocol: "tcp", ListenPort: 8000, ListenPortEnd: 8002,
				TargetHost: "127.0.0.1", TargetPort: 9000, TargetPortEnd: tc.end, TargetPortSync: &tc.sync}
			f, err := Start(l, r, dial, &telemetry.Counter{}, &telemetry.Connections{}, telemetry.NewLogs(10, &telemetry.Hub{}))
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(f.Close)
			for i, edge := range edges {
				c := testutil.Dial(t, "tcp", edge.Addr().String())
				assertEcho(t, c, "range echo")
				c.Close()
				if got := <-dials; got != net.JoinHostPort("127.0.0.1", tc.want[i]) {
					t.Fatalf("unexpected target %s for port %d", got, r.ListenPort+i)
				}
			}
		})
	}
}
