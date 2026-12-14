package forward

import (
	"context"
	"net"
	"sync"
	"time"

	"github.com/JxQg/headfacility/core/internal/model"
	"github.com/JxQg/headfacility/core/internal/stream"
	"github.com/JxQg/headfacility/core/internal/telemetry"
)

type session struct {
	conn  net.Conn
	stats *telemetry.Connection
	last  time.Time
}

func udp(ctx context.Context, pc net.PacketConn, rule model.InboundRule, target string, dial stream.Dial, stats *telemetry.Counter, registry *telemetry.Connections, failed func(error), budget *Budget) {
	ctx, cancel := context.WithCancel(ctx)
	idle := 60 * time.Second
	if rule.UDPOptions != nil && rule.UDPOptions.IdleTimeoutSec > 0 {
		idle = time.Duration(rule.UDPOptions.IdleTimeoutSec) * time.Second
	}
	var mu sync.Mutex
	var workers sync.WaitGroup
	sessions := map[string]*session{}
	closeSession := func(key string, s *session) { delete(sessions, key); s.conn.Close(); s.stats.Close() }
	defer func() {
		cancel()
		pc.Close()
		mu.Lock()
		for k, s := range sessions {
			closeSession(k, s)
		}
		mu.Unlock()
		workers.Wait()
	}()
	workers.Go(func() {
		t := time.NewTicker(min(time.Second, idle/2))
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case now := <-t.C:
				mu.Lock()
				for k, s := range sessions {
					if now.Sub(s.last) >= idle {
						closeSession(k, s)
					}
				}
				mu.Unlock()
			}
		}
	})
	buf := make([]byte, 65536)
	for {
		n, peer, err := pc.ReadFrom(buf)
		if err != nil {
			if ctx.Err() == nil {
				failed(err)
			}
			return
		}
		key := peer.String()
		mu.Lock()
		s := sessions[key]
		if s != nil {
			s.last = time.Now()
		}
		mu.Unlock()
		if s == nil {
			if !budget.acquireUDP() {
				continue
			}
			c, err := dialTarget(ctx, dial, "udp", target)
			if err != nil {
				budget.releaseUDP()
				continue
			}
			s = &session{conn: c, stats: registry.Open(stats, "inbound", rule.ID, rule.Name, "udp", key, target), last: time.Now()}
			mu.Lock()
			sessions[key] = s
			mu.Unlock()
			workers.Go(func() {
				defer budget.releaseUDP()
				defer func() {
					mu.Lock()
					defer mu.Unlock()
					if sessions[key] == s {
						closeSession(key, s)
					}
				}()
				reads := make([]byte, 65536)
				for {
					n, err := s.conn.Read(reads)
					if err != nil {
						return
					}
					mu.Lock()
					if sessions[key] != s {
						mu.Unlock()
						return
					}
					s.last = time.Now()
					mu.Unlock()
					n, err = pc.WriteTo(reads[:n], peer)
					s.stats.AddOut(n)
					if err != nil {
						return
					}
				}
			})
		}
		n, _ = s.conn.Write(buf[:n])
		s.stats.AddIn(n)
	}
}
