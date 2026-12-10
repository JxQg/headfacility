package telemetry

import (
	"fmt"
	"maps"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/JxQg/headfacility/core/internal/config"
	"github.com/JxQg/headfacility/core/internal/model"
)

type Event struct {
	Type string
	Data any
}

type Hub struct {
	mu   sync.Mutex
	subs map[chan Event]struct{}
}

func (h *Hub) Subscribe() (<-chan Event, func()) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.subs == nil {
		h.subs = map[chan Event]struct{}{}
	}
	c := make(chan Event, 128)
	h.subs[c] = struct{}{}
	return c, func() { h.mu.Lock(); delete(h.subs, c); h.mu.Unlock() }
}

func (h *Hub) Publish(kind string, data any) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for c := range h.subs {
		select {
		case c <- Event{kind, data}:
		default:
			// Force slow clients to reconnect rather than silently missing events.
			delete(h.subs, c)
			close(c)
		}
	}
}

type Logs struct {
	mu          sync.Mutex
	entries     []model.LogEntry
	start, size int
	next        uint64
	hub         *Hub
}

func NewLogs(limit int, hub *Hub) *Logs {
	return &Logs{entries: make([]model.LogEntry, limit), hub: hub}
}

func (l *Logs) Add(level, category, ruleID, msg string, meta map[string]any) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.next++
	e := model.LogEntry{ID: l.next, Timestamp: config.Now(), Level: level, Category: category, RuleID: ruleID, Message: msg, Meta: maps.Clone(meta)}
	l.entries[(l.start+l.size)%len(l.entries)] = e
	if l.size == len(l.entries) {
		l.start = (l.start + 1) % len(l.entries)
	} else {
		l.size++
	}
	l.hub.Publish("log", e)
}

func (l *Logs) Resize(limit int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.entries) == limit {
		return
	}
	newRing := make([]model.LogEntry, limit)
	n := min(limit, l.size)
	for i := range n {
		newRing[i] = l.entries[(l.start+l.size-n+i)%len(l.entries)]
	}
	l.entries, l.start, l.size = newRing, 0, n
}

func (l *Logs) Clear() { l.mu.Lock(); defer l.mu.Unlock(); clear(l.entries); l.start, l.size = 0, 0 }

func (l *Logs) Query(limit int, level, category, rule string) []model.LogEntry {
	l.mu.Lock()
	defer l.mu.Unlock()
	r := make([]model.LogEntry, 0, min(limit, l.size))
	for i := l.size - 1; i >= 0 && len(r) < limit; i-- {
		e := l.entries[(l.start+i)%len(l.entries)]
		if (level == "" || e.Level == level) && (category == "" || e.Category == category) && (rule == "" || e.RuleID == rule) {
			e.Meta = maps.Clone(e.Meta)
			r = append(r, e)
		}
	}
	return r
}

type Counter struct {
	in, out                          atomic.Uint64
	active                           atomic.Int64
	mu                               sync.Mutex
	sample                           time.Time
	lastIn, lastOut, rateIn, rateOut uint64
}

func (c *Counter) Tick(now time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	in, out := c.in.Load(), c.out.Load()
	if secs := now.Sub(c.sample).Seconds(); !c.sample.IsZero() && secs > 0 {
		c.rateIn, c.rateOut = uint64(float64(in-c.lastIn)/secs), uint64(float64(out-c.lastOut)/secs)
	}
	c.sample, c.lastIn, c.lastOut = now, in, out
}

func (c *Counter) Status(id string, listening bool, lastError string) model.ForwardStatus {
	c.mu.Lock()
	defer c.mu.Unlock()
	return model.ForwardStatus{RuleID: id, Listening: listening, LastError: lastError, ActiveConnections: int(c.active.Load()), BytesIn: c.in.Load(), BytesOut: c.out.Load(), RateInBps: c.rateIn, RateOutBps: c.rateOut}
}

type Connection struct {
	info    model.ActiveConnection
	owner   *Connections
	counter *Counter
	in, out atomic.Uint64
	once    sync.Once
}

func (c *Connection) AddIn(n int)  { c.in.Add(uint64(n)); c.counter.in.Add(uint64(n)) }
func (c *Connection) AddOut(n int) { c.out.Add(uint64(n)); c.counter.out.Add(uint64(n)) }
func (c *Connection) Close() {
	c.once.Do(func() {
		c.owner.mu.Lock()
		defer c.owner.mu.Unlock()
		delete(c.owner.active, c.info.ID)
		c.counter.active.Add(-1)
	})
}

type Connections struct {
	mu     sync.Mutex
	next   uint64
	active map[string]*Connection
}

func (r *Connections) Open(counter *Counter, direction, rule, name, protocol, peer, target string) *Connection {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.active == nil {
		r.active = map[string]*Connection{}
	}
	r.next++
	c := &Connection{info: model.ActiveConnection{ID: fmt.Sprint(r.next), Direction: direction, RuleID: rule, RuleName: name, Protocol: protocol, PeerAddr: peer, TargetAddr: target, StartedAt: config.Now()}, owner: r, counter: counter}
	r.active[c.info.ID] = c
	counter.active.Add(1)
	return c
}

func (r *Connections) List() []model.ActiveConnection {
	r.mu.Lock()
	defer r.mu.Unlock()
	a := make([]model.ActiveConnection, 0, len(r.active))
	for _, c := range r.active {
		item := c.info
		item.BytesIn, item.BytesOut = c.in.Load(), c.out.Load()
		a = append(a, item)
	}
	slices.SortFunc(a, func(a, b model.ActiveConnection) int { return strings.Compare(a.ID, b.ID) })
	return a
}
