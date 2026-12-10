package forward

import (
	"context"
	"crypto/tls"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"time"

	"github.com/JxQg/headfacility/core/internal/model"
	"github.com/JxQg/headfacility/core/internal/stream"
	"github.com/JxQg/headfacility/core/internal/telemetry"
)

type countedRead struct {
	io.ReadCloser
	add func(int)
}

func (r countedRead) Read(p []byte) (int, error) {
	n, err := r.ReadCloser.Read(p)
	r.add(n)
	return n, err
}

type countedDuplex struct {
	io.ReadWriteCloser
	c *telemetry.Connection
}

func (r countedDuplex) Read(p []byte) (int, error) {
	n, err := r.ReadWriteCloser.Read(p)
	r.c.AddOut(n)
	return n, err
}
func (r countedDuplex) Write(p []byte) (int, error) {
	n, err := r.ReadWriteCloser.Write(p)
	r.c.AddIn(n)
	return n, err
}
func (r countedDuplex) CloseWrite() error {
	if cw, ok := r.ReadWriteCloser.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return r.Close()
}

type httpStatus struct {
	http.ResponseWriter
	code int
}

func (w *httpStatus) Unwrap() http.ResponseWriter { return w.ResponseWriter }
func (w *httpStatus) WriteHeader(c int) {
	if c >= 200 {
		w.code = c
	}
	w.ResponseWriter.WriteHeader(c)
}

type httpTrackerKey struct{}
type httpTracker struct {
	connection *telemetry.Connection
	response   *httpStatus
}

func serveHTTP(s *stream.Server, rule model.InboundRule, target string, dial stream.Dial, stats *telemetry.Counter, registry *telemetry.Connections, logs *telemetry.Logs, failed func(error)) func() {
	opt := rule.HTTPOptions
	if opt == nil {
		opt = &model.HTTPOptions{TargetScheme: "http", PassForwardedHeaders: true}
	}
	upstream := &url.URL{Scheme: opt.TargetScheme, Host: target}
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.Proxy = nil
	tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		return dialTarget(ctx, dial, network, addr)
	}
	tr.ResponseHeaderTimeout = 30 * time.Second
	tr.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12, InsecureSkipVerify: opt.InsecureSkipVerify}
	p := &httputil.ReverseProxy{
		Transport: tr,
		ErrorLog:  log.New(io.Discard, "", 0),
		Rewrite: func(r *httputil.ProxyRequest) {
			r.SetURL(upstream)
			if opt.HostHeaderOverride != "" {
				r.Out.Host = opt.HostHeaderOverride
			} else if opt.PreserveHost {
				r.Out.Host = r.In.Host
			}
			// Ignore every inbound forwarding header; the Tailnet connection is authoritative.
			r.Out.Header.Del("X-Real-IP")
			if opt.PassForwardedHeaders {
				r.SetXForwarded()
				if ip, _, err := net.SplitHostPort(r.In.RemoteAddr); err == nil {
					r.Out.Header.Set("X-Real-IP", ip)
				}
			}
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, _ error) {
			http.Error(w, "Bad Gateway", http.StatusBadGateway)
		},
		ModifyResponse: func(res *http.Response) error {
			t := res.Request.Context().Value(httpTrackerKey{}).(httpTracker)
			ctr := t.connection
			if res.StatusCode == http.StatusSwitchingProtocols {
				t.response.code = res.StatusCode
				if ws, ok := res.Body.(io.ReadWriteCloser); ok {
					res.Body = countedDuplex{ws, ctr}
				}
			} else {
				res.Body = countedRead{res.Body, ctr.AddOut}
			}
			return nil
		},
	}
	server := &http.Server{ReadHeaderTimeout: 8 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 64 << 10, ErrorLog: log.New(io.Discard, "", 0), BaseContext: func(net.Listener) context.Context { return s.Context() }}
	server.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		ctr := registry.Open(stats, "inbound", rule.ID, rule.Name, "http", r.RemoteAddr, target)
		defer ctr.Close()
		if r.Body != nil && r.Body != http.NoBody {
			r.Body = countedRead{r.Body, ctr.AddIn}
		}
		w2 := &httpStatus{ResponseWriter: w, code: 200}
		defer func() {
			if opt.EnableAccessLog {
				logs.Add("info", "http_access", rule.ID, "HTTP request", map[string]any{"method": r.Method, "status": w2.code, "durationMs": time.Since(start).Milliseconds(), "peerAddr": r.RemoteAddr})
			}
		}()
		p.ServeHTTP(w2, r.WithContext(context.WithValue(r.Context(), httpTrackerKey{}, httpTracker{ctr, w2})))
	})
	go func() {
		if err := server.Serve(s); err != nil && !errors.Is(err, http.ErrServerClosed) && s.Context().Err() == nil {
			failed(err)
		}
	}()
	return func() { s.Close(); server.Close(); tr.CloseIdleConnections() }
}
