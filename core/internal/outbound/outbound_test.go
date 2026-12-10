package outbound

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/JxQg/headfacility/core/internal/model"
	"github.com/JxQg/headfacility/core/internal/telemetry"
	"github.com/JxQg/headfacility/core/internal/testutil"
)

func TestMixedProxySOCKS5CONNECTAndHTTP(t *testing.T) {
	up := testutil.EchoTCP(t)
	st := &telemetry.Counter{}
	reg := &telemetry.Connections{}
	logs := telemetry.NewLogs(8, &telemetry.Hub{})
	m, err := StartProxy(net.Listen, model.OutboundProxyConfig{ListenAddr: "127.0.0.1:0"}, (&net.Dialer{}).DialContext, st, reg, logs)
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	addr := m.server.Addr().String()
	target := up.Addr().String()
	t.Run("SOCKS5", func(t *testing.T) {
		c := testutil.Dial(t, "tcp", addr)
		c.Write([]byte{5, 1, 0})
		a := make([]byte, 2)
		if _, err := io.ReadFull(c, a); err != nil || a[0] != 5 || a[1] != 0 {
			t.Fatalf("SOCKS auth %x %v", a, err)
		}
		port := up.Addr().(*net.TCPAddr).Port
		msg := append([]byte{5, 1, 0, 1, 127, 0, 0, 1, byte(port >> 8), byte(port)}, []byte("socks")...)
		if _, err := c.Write(msg); err != nil {
			t.Fatal(err)
		}
		rep := make([]byte, 10)
		if _, err := io.ReadFull(c, rep); err != nil || rep[1] != 0 {
			t.Fatalf("SOCKS reply %x %v", rep, err)
		}
		assertEcho(t, c, "socks")
		list := reg.List()
		if len(list) != 1 || list[0].Protocol != "socks5" {
			t.Fatalf("active: %+v", list)
		}
	})
	t.Run("CONNECT", func(t *testing.T) {
		c := testutil.Dial(t, "tcp", addr)
		fmt.Fprintf(c, "CONNECT %s HTTP/1.1\r\nHost: %s\r\n\r\ntunnel", target, target)
		br := bufio.NewReader(c)
		res, err := http.ReadResponse(br, &http.Request{Method: http.MethodConnect})
		if err != nil || res.StatusCode != 200 {
			t.Fatalf("CONNECT: %v %v", res, err)
		}
		assertEcho(t, br, "tunnel")
	})
	t.Run("HTTP", func(t *testing.T) {
		u := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Proxy-Authorization") != "" || r.Header.Get("Remove-Me") != "" {
				http.Error(w, "leaked hop-by-hop headers", 400)
				return
			}
			if r.URL.Path != "/echo" || r.URL.RawQuery != "x=1" {
				http.Error(w, "wrong URL", 400)
				return
			}
			b, err := io.ReadAll(r.Body)
			if err != nil {
				http.Error(w, "read failed", 500)
				return
			}
			w.Write(b)
		}))
		defer u.Close()
		proxy, _ := url.Parse("http://" + addr)
		tr := &http.Transport{Proxy: http.ProxyURL(proxy)}
		defer tr.CloseIdleConnections()
		client := &http.Client{Transport: tr, Timeout: 3 * time.Second}
		req, _ := http.NewRequest("POST", u.URL+"/echo?x=1", strings.NewReader("posted"))
		req.Header.Set("Connection", "Remove-Me")
		req.Header.Set("Remove-Me", "bad")
		req.Header.Set("Proxy-Authorization", "secret")
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != 200 {
			t.Fatalf("HTTP status %d", res.StatusCode)
		}
		assertEcho(t, res.Body, "posted")
	})
	testutil.Eventually(t, func() bool {
		s := st.Status("proxy", true, "")
		return s.ActiveConnections == 0 && s.BytesIn == 17 && s.BytesOut == 17
	})
}

func TestLocalForwardEcho(t *testing.T) {
	up := testutil.EchoTCP(t)
	st := &telemetry.Counter{}
	reg := &telemetry.Connections{}
	r := model.OutboundForwardRule{ID: "db", Name: "database", LocalBindAddr: "127.0.0.1:0", RemoteTarget: up.Addr().String()}
	f, err := StartForward(net.Listen, r, (&net.Dialer{}).DialContext, st, reg, telemetry.NewLogs(8, &telemetry.Hub{}))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	c := testutil.Dial(t, "tcp", f.server.Addr().String())
	if _, err := io.WriteString(c, "forwarded"); err != nil {
		t.Fatal(err)
	}
	assertEcho(t, c, "forwarded")
	testutil.Eventually(t, func() bool {
		v := reg.List()
		return len(v) == 1 && v[0].RuleID == "db" && v[0].Direction == "outbound_forward" && v[0].BytesIn == 9 && v[0].BytesOut == 9
	})
	f.Close()
	testutil.Eventually(t, func() bool { return st.Status(r.ID, false, "").ActiveConnections == 0 })
	if _, err := StartForward(net.Listen, model.OutboundForwardRule{LocalBindAddr: "0.0.0.0:" + strconv.Itoa(up.Addr().(*net.TCPAddr).Port)}, (&net.Dialer{}).DialContext, st, reg, nil); err == nil {
		t.Fatal("opened non-loopback forward")
	}
}

func assertEcho(t *testing.T, r io.Reader, want string) {
	t.Helper()
	b := make([]byte, len(want))
	if _, err := io.ReadFull(r, b); err != nil || string(b) != want {
		t.Fatalf("echo %q, want %q: %v", b, want, err)
	}
}
