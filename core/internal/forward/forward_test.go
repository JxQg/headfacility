package forward

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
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
	r := model.InboundRule{ID: "echo", Protocol: "tcp", TargetHost: "127.0.0.1", TargetPort: up.Addr().(*net.TCPAddr).Port}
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
	r := model.InboundRule{ID: "web", Protocol: "http", TargetHost: "127.0.0.1", TargetPort: up.Listener.Addr().(*net.TCPAddr).Port,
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
	go func() {
		b := make([]byte, 65536)
		for {
			n, addr, err := u.ReadFromUDP(b)
			if err != nil {
				return
			}
			_, _ = u.WriteToUDP(b[:n], addr)
		}
	}()
	r := model.InboundRule{ID: "dns", Protocol: "udp", TargetHost: "127.0.0.1", TargetPort: u.LocalAddr().(*net.UDPAddr).Port, UDPOptions: &model.UDPOptions{IdleTimeoutSec: 1}}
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

type multiListeners struct {
	tcp map[int]net.Listener
	udp map[int]net.PacketConn
}

func (l multiListeners) Listen(network, address string) (net.Listener, error) {
	_, portText, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	port, err := strconv.Atoi(portText)
	if err != nil {
		return nil, err
	}
	ln, ok := l.tcp[port]
	if !ok {
		return nil, fmt.Errorf("missing tcp listener for %d", port)
	}
	return ln, nil
}

func (l multiListeners) ListenUDP(port int) ([]net.PacketConn, error) {
	pc, ok := l.udp[port]
	if !ok {
		return nil, fmt.Errorf("missing udp listener for %d", port)
	}
	return []net.PacketConn{pc}, nil
}

func TestTCPHTTPSniffDispatch(t *testing.T) {
	observed := make(chan string, 2)
	up := testutil.TCP(t)
	go func() {
		for {
			c, err := up.AcceptTCP()
			if err != nil {
				return
			}
			go func(c *net.TCPConn) {
				defer c.Close()
				br := bufio.NewReader(c)
				peek, _ := br.Peek(5)
				if bytes.HasPrefix(bytes.ToUpper(peek), []byte("GET ")) || bytes.HasPrefix(bytes.ToUpper(peek), []byte("POST")) {
					req, err := http.ReadRequest(br)
					if err != nil {
						return
					}
					observed <- "http:" + req.URL.Path
					fmt.Fprint(c, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
					return
				}
				buf := make([]byte, 16)
				n, _ := br.Read(buf)
				observed <- "tcp:" + string(buf[:n])
				_, _ = c.Write(buf[:n])
			}(c)
		}
	}()
	edge := testutil.TCP(t)
	stats := &telemetry.Counter{}
	r := model.InboundRule{
		ID: "sniff", Protocol: "http", Protocols: []string{"tcp", "http"},
		ListenPort: edge.Addr().(*net.TCPAddr).Port,
		TargetHost: "127.0.0.1", TargetPort: up.Addr().(*net.TCPAddr).Port,
		HTTPOptions: &model.HTTPOptions{TargetScheme: "http", PassForwardedHeaders: true, EnableAccessLog: true},
	}
	f, err := Start(listeners{tcp: edge}, r, (&net.Dialer{}).DialContext, stats, &telemetry.Connections{}, telemetry.NewLogs(20, &telemetry.Hub{}))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	c := testutil.Dial(t, "tcp", edge.Addr().String())
	if _, err := io.WriteString(c, "raw-tcp"); err != nil {
		t.Fatal(err)
	}
	b := make([]byte, 7)
	if _, err := io.ReadFull(c, b); err != nil || string(b) != "raw-tcp" {
		t.Fatalf("tcp path %q %v", b, err)
	}
	c.Close()
	res, err := http.Get("http://" + edge.Addr().String() + "/hello")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 200 || string(body) != "ok" {
		t.Fatalf("http path %d %q", res.StatusCode, body)
	}
	got := map[string]bool{}
	for i := 0; i < 2; i++ {
		select {
		case v := <-observed:
			got[v] = true
		case <-time.After(2 * time.Second):
			t.Fatal("timeout waiting upstream observation")
		}
	}
	if !got["tcp:raw-tcp"] || !got["http:/hello"] {
		t.Fatalf("unexpected observations: %#v", got)
	}
}

func TestPortRangeOffsetMapping(t *testing.T) {
	up := testutil.EchoTCP(t)
	edgeA := testutil.TCP(t)
	portA := edgeA.Addr().(*net.TCPAddr).Port
	edgeB, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: portA + 1})
	if err != nil {
		t.Skip("could not bind contiguous ports")
	}
	t.Cleanup(func() { edgeB.Close() })
	portB := edgeB.Addr().(*net.TCPAddr).Port
	sync := false
	r := model.InboundRule{
		ID: "range", Protocol: "tcp", Protocols: []string{"tcp"},
		ListenPort: portA, ListenPortEnd: portB,
		TargetHost: "127.0.0.1", TargetPort: up.Addr().(*net.TCPAddr).Port, TargetPortEnd: up.Addr().(*net.TCPAddr).Port,
		TargetPortSync: &sync,
	}
	f, err := Start(multiListeners{tcp: map[int]net.Listener{portA: edgeA, portB: edgeB}}, r, (&net.Dialer{}).DialContext, &telemetry.Counter{}, &telemetry.Connections{}, telemetry.NewLogs(20, &telemetry.Hub{}))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	for i, edge := range []net.Listener{edgeA, edgeB} {
		c := testutil.Dial(t, "tcp", edge.Addr().String())
		payload := fmt.Sprintf("p%d", i)
		if _, err := io.WriteString(c, payload); err != nil {
			t.Fatal(err)
		}
		b := make([]byte, len(payload))
		if _, err := io.ReadFull(c, b); err != nil || string(b) != payload {
			t.Fatalf("range %d: %q %v", i, b, err)
		}
		c.Close()
	}
}
