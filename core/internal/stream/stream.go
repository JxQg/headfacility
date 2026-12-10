package stream

import (
	"context"
	"io"
	"net"
	"sync"
	"time"

	"github.com/JxQg/headfacility/core/internal/telemetry"
)

type Dial func(context.Context, string, string) (net.Conn, error)

const DialTimeout = 5 * time.Second

// Server owns accepted sockets, including connections hijacked by net/http.
type Server struct {
	net.Listener
	mu      sync.Mutex
	closed  bool
	clients map[*client]struct{}
	ctx     context.Context
	cancel  context.CancelFunc
}

func New(l net.Listener) *Server {
	ctx, cancel := context.WithCancel(context.Background())
	return &Server{Listener: l, clients: map[*client]struct{}{}, ctx: ctx, cancel: cancel}
}

func (s *Server) Context() context.Context { return s.ctx }

func (s *Server) Accept() (net.Conn, error) {
	c, err := s.Listener.Accept()
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		c.Close()
		return nil, net.ErrClosed
	}
	c2 := &client{Conn: c, server: s}
	s.clients[c2] = struct{}{}
	return c2, nil
}

func (s *Server) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	s.cancel()
	err := s.Listener.Close()
	for c := range s.clients {
		c.Conn.Close()
	}
	return err
}

func (s *Server) Serve(handle func(context.Context, net.Conn), failed func(error)) {
	for {
		c, err := s.Accept()
		if err != nil {
			if s.ctx.Err() == nil {
				failed(err)
			}
			return
		}
		go func() { defer c.Close(); handle(s.ctx, c) }()
	}
}

type client struct {
	net.Conn
	server *Server
}

func (c *client) Close() error {
	err := c.Conn.Close()
	c.server.mu.Lock()
	delete(c.server.clients, c)
	c.server.mu.Unlock()
	return err
}

func (c *client) CloseWrite() error {
	if w, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return w.CloseWrite()
	}
	// A transport without half-close cannot signal EOF without ending both sides.
	return c.Close()
}

type countingWriter struct {
	io.Writer
	add func(int)
}

func (w countingWriter) Write(p []byte) (int, error) {
	n, err := w.Writer.Write(p)
	w.add(n)
	return n, err
}

// Relay preserves half-closes, including when src contains bytes buffered during negotiation.
func Relay(ctx context.Context, client net.Conn, src io.Reader, target net.Conn, stat *telemetry.Connection) {
	stop := context.AfterFunc(ctx, func() { client.Close(); target.Close() })
	defer stop()
	done := make(chan struct{})
	copyHalf := func(dst net.Conn, src io.Reader, add func(int)) {
		if _, err := io.Copy(countingWriter{dst, add}, src); err != nil {
			client.Close()
			target.Close()
			return
		}
		if cw, ok := dst.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		} else {
			dst.Close()
		}
	}
	go func() { defer close(done); copyHalf(target, src, stat.AddIn) }()
	copyHalf(client, target, stat.AddOut)
	<-done
}
