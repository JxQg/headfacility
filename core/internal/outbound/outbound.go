package outbound

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/JxQg/headfacility/core/internal/model"
	"github.com/JxQg/headfacility/core/internal/stream"
	"github.com/JxQg/headfacility/core/internal/telemetry"
)

type Instance struct {
	server    *stream.Server
	transport *http.Transport
	mu        sync.Mutex
	err       string
}

func (i *Instance) Close() {
	i.server.Close()
	if i.transport != nil {
		i.transport.CloseIdleConnections()
	}
}
func (i *Instance) Error() string { i.mu.Lock(); defer i.mu.Unlock(); return i.err }

func open(listen func(string, string) (net.Listener, error), addr string) (*Instance, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	if strings.EqualFold(host, "localhost") {
		host = "127.0.0.1"
	}
	if !net.ParseIP(host).IsLoopback() {
		return nil, errors.New("outbound listener requires a loopback address")
	}
	l, err := listen("tcp", net.JoinHostPort(host, port))
	if err != nil {
		return nil, err
	}
	return &Instance{server: stream.New(l)}, nil
}

func (i *Instance) serve(handle func(context.Context, net.Conn), logs *telemetry.Logs, id string) {
	go i.server.Serve(handle, func(error) {
		i.mu.Lock()
		i.err = "Outbound listener failed"
		i.mu.Unlock()
		logs.Add("error", "outbound", id, "Outbound listener failed", nil)
	})
}

func StartForward(listen func(string, string) (net.Listener, error), rule model.OutboundForwardRule, dial stream.Dial, stats *telemetry.Counter, registry *telemetry.Connections, logs *telemetry.Logs) (*Instance, error) {
	i, err := open(listen, rule.LocalBindAddr)
	if err != nil {
		return nil, err
	}
	i.serve(func(ctx context.Context, c net.Conn) {
		ctr := registry.Open(stats, "outbound_forward", rule.ID, rule.Name, "tcp", c.RemoteAddr().String(), rule.RemoteTarget)
		defer ctr.Close()
		up, err := dialTarget(ctx, dial, rule.RemoteTarget)
		if err != nil {
			if ctx.Err() == nil {
				logs.Add("warn", "outbound", rule.ID, "TCP Tailnet target dial failed", nil)
			}
			return
		}
		defer up.Close()
		stream.Relay(ctx, c, c, up, ctr)
	}, logs, rule.ID)
	return i, nil
}

func dialTarget(ctx context.Context, dial stream.Dial, addr string) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, stream.DialTimeout)
	defer cancel()
	return dial(ctx, "tcp", addr)
}

func StartProxy(listen func(string, string) (net.Listener, error), cfg model.OutboundProxyConfig, dial stream.Dial, stats *telemetry.Counter, registry *telemetry.Connections, logs *telemetry.Logs) (*Instance, error) {
	i, err := open(listen, cfg.ListenAddr)
	if err != nil {
		return nil, err
	}
	i.transport = &http.Transport{
		DialContext:       func(ctx context.Context, _ string, addr string) (net.Conn, error) { return dialTarget(ctx, dial, addr) },
		DisableKeepAlives: true, DisableCompression: true, ResponseHeaderTimeout: 30 * time.Second,
	}
	i.serve(func(ctx context.Context, c net.Conn) {
		c.SetReadDeadline(time.Now().Add(8 * time.Second))
		br := bufio.NewReader(c)
		b, err := br.Peek(1)
		if err != nil {
			return
		}
		track := func(protocol, addr string) *telemetry.Connection {
			return registry.Open(stats, "outbound_proxy", "proxy", "Mixed proxy", protocol, c.RemoteAddr().String(), addr)
		}
		if b[0] == 5 {
			socks(ctx, c, br, dial, track)
			return
		}
		i.http(ctx, c, br, dial, track)
	}, logs, "proxy")
	return i, nil
}

type tracker func(protocol, addr string) *telemetry.Connection

func socks(ctx context.Context, c net.Conn, r *bufio.Reader, dial stream.Dial, track tracker) {
	var hdr [4]byte
	if _, err := io.ReadFull(r, hdr[:2]); err != nil || hdr[0] != 5 || hdr[1] == 0 {
		return
	}
	methods := make([]byte, int(hdr[1]))
	if _, err := io.ReadFull(r, methods); err != nil {
		return
	}
	auth := byte(255)
	for _, m := range methods {
		if m == 0 {
			auth = 0
			break
		}
	}
	if _, err := c.Write([]byte{5, auth}); err != nil || auth != 0 {
		return
	}
	reply := func(code byte) error { _, err := c.Write([]byte{5, code, 0, 1, 0, 0, 0, 0, 0, 0}); return err }
	if _, err := io.ReadFull(r, hdr[:]); err != nil || hdr[0] != 5 || hdr[2] != 0 {
		return
	}
	if hdr[1] != 1 {
		reply(7)
		return
	}
	var n int
	switch hdr[3] {
	case 1:
		n = 4
	case 4:
		n = 16
	case 3:
		b, e := r.ReadByte()
		if e != nil || b == 0 {
			reply(8)
			return
		}
		n = int(b)
	default:
		reply(8)
		return
	}
	b := make([]byte, n+2)
	if _, err := io.ReadFull(r, b); err != nil {
		return
	}
	host := string(b[:n])
	if hdr[3] != 3 {
		host = net.IP(b[:n]).String()
	}
	port := binary.BigEndian.Uint16(b[n:])
	if port == 0 || strings.ContainsAny(host, "\x00\r\n /\\") {
		reply(8)
		return
	}
	target := net.JoinHostPort(host, strconv.Itoa(int(port)))
	c.SetReadDeadline(time.Time{})
	stats := track("socks5", target)
	defer stats.Close()
	up, err := dialTarget(ctx, dial, target)
	if err != nil {
		reply(4)
		return
	}
	defer up.Close()
	if reply(0) != nil {
		return
	}
	stream.Relay(ctx, c, r, up, stats)
}

type requestBody struct {
	io.ReadCloser
	add func(int)
}

func (b requestBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	b.add(n)
	return n, err
}

func (i *Instance) http(ctx context.Context, c net.Conn, r *bufio.Reader, dial stream.Dial, track tracker) {
	// Limit header parsing without consuming any buffered tunnel or request-body bytes.
	const maxHeader = 64 << 10
	var header strings.Builder
	for {
		line, err := r.ReadSlice('\n')
		if (err != nil && !errors.Is(err, bufio.ErrBufferFull)) || header.Len()+len(line) > maxHeader {
			return
		}
		header.Write(line)
		if strings.HasSuffix(header.String(), "\r\n\r\n") || strings.HasSuffix(header.String(), "\n\n") {
			break
		}
	}
	req, err := http.ReadRequest(bufio.NewReader(io.MultiReader(strings.NewReader(header.String()), r)))
	if err != nil {
		return
	}
	// Do not drain an unread request body on rejected requests.
	defer func() { c.Close(); req.Body.Close() }()
	reply := func(status string) {
		io.WriteString(c, "HTTP/1.1 "+status+"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
	}
	if req.Method == http.MethodConnect {
		target := req.URL.Host
		host, p, err := net.SplitHostPort(target)
		n, _ := strconv.Atoi(p)
		if err != nil || host == "" || n < 1 || n > 65535 || req.ContentLength != 0 || len(req.TransferEncoding) > 0 {
			reply("400 Bad Request")
			return
		}
		c.SetReadDeadline(time.Time{})
		stats := track("http_proxy", target)
		defer stats.Close()
		up, err := dialTarget(ctx, dial, target)
		if err != nil {
			reply("502 Bad Gateway")
			return
		}
		defer up.Close()
		if _, err := io.WriteString(c, "HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
			return
		}
		stream.Relay(ctx, c, r, up, stats)
		return
	}
	if req.URL.Scheme != "http" || req.URL.Hostname() == "" || req.URL.User != nil {
		reply("400 Bad Request")
		return
	}
	port := req.URL.Port()
	if port == "" {
		port = "80"
	}
	stats := track("http_proxy", net.JoinHostPort(req.URL.Hostname(), port))
	defer stats.Close()
	c.SetReadDeadline(time.Now().Add(60 * time.Second))
	req.RequestURI = ""
	req.Host = req.URL.Host
	req.Close = true
	// The local proxy does not forward trailers that could carry hop-by-hop headers.
	req.Trailer = nil
	stripHop(req.Header)
	if req.Body != http.NoBody {
		req.Body = requestBody{req.Body, stats.AddIn}
	}
	res, err := i.transport.RoundTrip(req.WithContext(ctx))
	if err != nil {
		reply("502 Bad Gateway")
		return
	}
	defer res.Body.Close()
	stripHop(res.Header)
	res.Trailer = nil
	res.Close = true
	res.Body = requestBody{res.Body, stats.AddOut}
	_ = res.Write(c)
}

func stripHop(h http.Header) {
	for _, v := range h.Values("Connection") {
		for token := range strings.SplitSeq(v, ",") {
			h.Del(strings.TrimSpace(token))
		}
	}
	for _, k := range []string{"Connection", "Proxy-Connection", "Keep-Alive", "Proxy-Authenticate", "Proxy-Authorization", "Te", "Trailer", "Transfer-Encoding", "Upgrade"} {
		h.Del(k)
	}
}
