package engine

import (
	"context"
	"errors"
	"net"
	"reflect"
	"sync"
	"time"

	"github.com/JxQg/headfacility/core/internal/config"
	"github.com/JxQg/headfacility/core/internal/forward"
	"github.com/JxQg/headfacility/core/internal/model"
	"github.com/JxQg/headfacility/core/internal/outbound"
	"github.com/JxQg/headfacility/core/internal/telemetry"
)

type NodeView struct {
	State                                                  model.NodeState
	LoginURL, LastError, Hostname, DNSName, DERPRegionCode string
	IPs                                                    []string
	Peers                                                  []model.PeerInfo
}

type Node interface {
	forward.Listener
	Start() error
	Close() error
	Dial(context.Context, string, string) (net.Conn, error)
	Watch(context.Context, func(), func(string)) error
	View(context.Context) (NodeView, error)
	Netcheck(context.Context) (model.NetcheckResult, error)
}

type NodeFactory func(profile model.StoredProfile, dir, key string) Node

type Engine struct {
	Store       *config.Store
	Hub         telemetry.Hub
	Logs        *telemetry.Logs
	Connections telemetry.Connections
	ctx         context.Context
	opMu        sync.Mutex
	mu          sync.Mutex
	newNode     NodeFactory
	localDial   net.Dialer
	active      *activeNode
	state       model.NodeState
	lastError   string
	probes      map[string]probe
}

type probe struct {
	reachable bool
	at        string
}
type runtime[T any, S interface {
	Close()
	Error() string
}] struct {
	config    T
	instance  S
	stats     *telemetry.Counter
	lastError string
}
type inboundRun = runtime[model.InboundRule, *forward.Instance]
type outboundRun = runtime[model.OutboundForwardRule, *outbound.Instance]
type proxyRun = runtime[model.OutboundProxyConfig, *outbound.Instance]
type activeNode struct {
	id, hostname  string
	ctx           context.Context
	cancel        context.CancelFunc
	done          chan struct{}
	node          Node
	view          NodeView
	loginSeq      uint64
	started       time.Time
	netcheck      model.NetcheckResult
	checks        sync.WaitGroup
	inboundBudget forward.Budget
	in            map[string]*inboundRun
	out           map[string]*outboundRun
	proxy         *proxyRun
}

func New(ctx context.Context, store *config.Store, factory NodeFactory) *Engine {
	if factory == nil {
		factory = newTSNode
	}
	e := &Engine{Store: store, ctx: ctx, newNode: factory, state: model.Stopped, probes: map[string]probe{}}
	e.Logs = telemetry.NewLogs(store.Snapshot().Settings.LogRetentionLimit, &e.Hub)
	return e
}

func (e *Engine) Connect(id, key string) (model.NodeStatus, error) {
	e.opMu.Lock()
	defer e.opMu.Unlock()
	d := e.Store.Snapshot()
	idx := config.ProfileIndex(&d, id)
	if idx < 0 {
		return model.NodeStatus{}, config.NotFound("Profile")
	}
	if e.ctx.Err() != nil {
		return model.NodeStatus{}, &model.APIError{Status: 503, Code: "SHUTTING_DOWN", Message: "Core is shutting down"}
	}
	e.mu.Lock()
	already := key == "" && e.active != nil && e.active.id == id && (e.state == model.Running || e.state == model.Starting || e.state == model.NeedsLogin)
	e.mu.Unlock()
	if already {
		return e.Status(), nil
	}
	e.stopLocked("")
	dir, err := e.Store.StateDir(id, true)
	if err != nil {
		return model.NodeStatus{}, &model.APIError{Status: 500, Code: "STATE_DIR_FAILED", Message: "Could not open profile state directory"}
	}
	p := d.Profiles[idx]
	ctx, cancel := context.WithCancel(e.ctx)
	a := &activeNode{id: id, hostname: p.Hostname, ctx: ctx, cancel: cancel, done: make(chan struct{}), in: map[string]*inboundRun{}, out: map[string]*outboundRun{}}
	e.mu.Lock()
	e.active, e.state, e.lastError = a, model.Starting, ""
	e.emitStatusLocked()
	e.mu.Unlock()
	go e.run(a, p, dir, key)
	return e.Status(), nil
}

func (e *Engine) run(a *activeNode, p model.StoredProfile, dir, key string) {
	n := e.newNode(p, dir, key)
	key = ""
	defer func() {
		a.cancel()
		e.mu.Lock()
		e.closeRulesLocked(a)
		a.node = nil
		e.mu.Unlock()
		a.checks.Wait()
		_ = n.Close()
		close(a.done)
	}()
	e.Logs.Add("info", "tsnet", "", "Starting Tailnet node", nil)
	if err := n.Start(); err != nil {
		e.nodeError(a, "Could not start Tailnet node")
		return
	}
	e.mu.Lock()
	a.node = n
	e.mu.Unlock()
	refresh := make(chan struct{}, 1)
	watchErr := make(chan error, 1)
	watchDone := make(chan struct{})
	go func() {
		defer close(watchDone)
		watchErr <- n.Watch(a.ctx, func() {
			select {
			case refresh <- struct{}{}:
			default:
			}
		}, func(u string) { e.acceptLogin(a, u) })
	}()
	defer func() { a.cancel(); <-watchDone }()
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	var nextCheck time.Time
	e.refresh(a, n)
	for {
		select {
		case <-a.ctx.Done():
			return
		case err := <-watchErr:
			if a.ctx.Err() == nil {
				msg := "Tailnet event stream closed"
				if errors.Is(err, errControlRejected) {
					msg = err.Error()
				}
				e.nodeError(a, msg)
				return
			}
		case <-refresh:
			e.refresh(a, n)
		case now := <-tick.C:
			e.refresh(a, n)
			e.mu.Lock()
			if e.state == model.Running && a.ctx.Err() == nil {
				e.tickLocked(a, now)
				if now.After(nextCheck) {
					nextCheck = now.Add(time.Minute)
					go func() { _, _ = e.check(a.ctx, a, n) }()
				}
			}
			e.mu.Unlock()
		}
	}
}

func (e *Engine) acceptLogin(a *activeNode, u string) {
	if u == "" {
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if a.ctx.Err() != nil || e.active != a || (e.state == model.NeedsLogin && a.view.LoginURL == u) {
		return
	}
	a.loginSeq++
	a.view.LoginURL = u
	a.started = time.Time{}
	e.state = model.NeedsLogin
	e.lastError = ""
	e.closeRulesLocked(a)
	e.Hub.Publish("login_url", model.LoginEvent{ProfileID: a.id, URL: u})
	e.emitStatusLocked()
}

func (e *Engine) nodeError(a *activeNode, msg string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if a.ctx.Err() != nil || e.active != a {
		return
	}
	e.state, e.lastError = model.Error, msg
	a.view = NodeView{}
	a.started = time.Time{}
	e.closeRulesLocked(a)
	e.Logs.Add("error", "tsnet", "", msg, nil)
	e.Hub.Publish("peers", []model.PeerInfo{})
	e.emitStatusLocked()
}

func (e *Engine) refresh(a *activeNode, n Node) {
	e.mu.Lock()
	if e.active != a || a.ctx.Err() != nil {
		e.mu.Unlock()
		return
	}
	seqBefore := a.loginSeq
	e.mu.Unlock()
	ctx, cancel := context.WithTimeout(a.ctx, time.Second)
	defer cancel()
	v, err := n.View(ctx)
	if err != nil {
		return
	}
	if v.Peers == nil {
		v.Peers = []model.PeerInfo{}
	}
	if v.IPs == nil {
		v.IPs = []string{}
	}
	if v.State == model.NeedsLogin && v.LoginURL == "" {
		v.State = model.Starting
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.active != a || a.ctx.Err() != nil || a.loginSeq != seqBefore {
		return
	}
	oldState, oldLastError, old := e.state, e.lastError, a.view
	a.view = v
	e.state = v.State
	switch v.State {
	case model.Running, model.NeedsLogin, model.Stopped:
		e.lastError = ""
	case model.Starting:
		e.lastError = v.LastError
		if v.LastError != "" && v.LastError != oldLastError {
			e.Logs.Add("warn", "tsnet", "", v.LastError, nil)
		}
	}
	if v.State == model.NeedsLogin && v.LoginURL != "" && v.LoginURL != old.LoginURL {
		e.Hub.Publish("login_url", model.LoginEvent{ProfileID: a.id, URL: v.LoginURL})
	}
	if e.state == model.Running && oldState != model.Running {
		a.started = time.Now()
		e.reconcileLocked(e.Store.Snapshot())
		e.Logs.Add("info", "tsnet", "", "Tailnet node connected", nil)
	} else if e.state == model.Running && !reflect.DeepEqual(old.IPs, v.IPs) {
		// UDP sockets bind to concrete node addresses and must follow IP changes.
		for _, r := range a.in {
			if r.config.UsesUDP() {
				stopRuntime(r)
			}
		}
		e.reconcileLocked(e.Store.Snapshot())
	} else if oldState == model.Running && e.state != model.Running {
		a.started = time.Time{}
		e.closeRulesLocked(a)
	}
	if !reflect.DeepEqual(v.Peers, old.Peers) {
		e.Hub.Publish("peers", v.Peers)
	}
	if oldState != e.state || oldLastError != e.lastError || !reflect.DeepEqual(v, old) {
		e.emitStatusLocked()
	}
}

func (e *Engine) Disconnect(id string) (model.NodeStatus, error) {
	e.opMu.Lock()
	defer e.opMu.Unlock()
	d := e.Store.Snapshot()
	if id != "" && config.ProfileIndex(&d, id) < 0 {
		return model.NodeStatus{}, config.NotFound("Profile")
	}
	e.stopLocked(id)
	return e.Status(), nil
}

func (e *Engine) stopLocked(id string) {
	e.mu.Lock()
	a := e.active
	if a == nil || (id != "" && a.id != id) {
		e.mu.Unlock()
		return
	}
	e.state = model.Stopping
	a.cancel()
	e.closeRulesLocked(a)
	e.emitStatusLocked()
	e.mu.Unlock()
	<-a.done
	e.mu.Lock()
	defer e.mu.Unlock()
	e.active, e.state, e.lastError = nil, model.Stopped, ""
	e.Hub.Publish("peers", []model.PeerInfo{})
	e.emitStatusLocked()
	e.Logs.Add("info", "tsnet", "", "Tailnet node stopped", nil)
}

func (e *Engine) Reset(id string) error {
	e.opMu.Lock()
	defer e.opMu.Unlock()
	d := e.Store.Snapshot()
	if config.ProfileIndex(&d, id) < 0 {
		return config.NotFound("Profile")
	}
	e.stopLocked(id)
	if err := e.Store.ResetState(id); err != nil {
		return &model.APIError{Status: 500, Code: "STATE_RESET_FAILED", Message: "Could not remove profile state"}
	}
	return nil
}

func (e *Engine) Probe(ctx context.Context, r model.InboundRule) model.ProbeResult {
	res := forward.Probe(ctx, r, e.localDial.DialContext)
	e.mu.Lock()
	defer e.mu.Unlock()
	d := e.Store.Snapshot()
	for _, v := range d.Inbounds {
		if v.ID == r.ID && v.UpdatedAt == r.UpdatedAt {
			e.probes[r.ID] = probe{res.Reachable, config.Now()}
			e.emitStatusLocked()
			break
		}
	}
	return res
}

func (e *Engine) Reconcile() {
	e.mu.Lock()
	defer e.mu.Unlock()
	// Take the snapshot after serializing reconciles so concurrent writes cannot restore old listeners.
	d := e.Store.Snapshot()
	e.Logs.Resize(d.Settings.LogRetentionLimit)
	for id := range e.probes {
		found := false
		for _, r := range d.Inbounds {
			if r.ID == id {
				found = true
				break
			}
		}
		if !found {
			delete(e.probes, id)
		}
	}
	e.reconcileLocked(d)
	e.emitStatusLocked()
}

func (e *Engine) check(ctx context.Context, a *activeNode, n Node) (model.NetcheckResult, error) {
	e.mu.Lock()
	if e.active != a || a.node == nil || a.ctx.Err() != nil {
		e.mu.Unlock()
		return model.NetcheckResult{}, context.Canceled
	}
	a.checks.Add(1)
	e.mu.Unlock()
	defer a.checks.Done()
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	stop := context.AfterFunc(a.ctx, cancel)
	defer stop()
	r, err := n.Netcheck(ctx)
	if err != nil {
		return r, err
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.active == a && a.ctx.Err() == nil {
		a.netcheck = r
		e.emitStatusLocked()
	}
	return r, nil
}

func (e *Engine) Netcheck(ctx context.Context) (model.NetcheckResult, error) {
	e.mu.Lock()
	a := e.active
	var n Node
	if a != nil {
		n = a.node
	}
	e.mu.Unlock()
	if n == nil {
		return offlineNetcheck(ctx)
	}
	return e.check(ctx, a, n)
}

func (e *Engine) Peers() []model.PeerInfo {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.active == nil {
		return []model.PeerInfo{}
	}
	return append([]model.PeerInfo{}, e.active.view.Peers...)
}

func (e *Engine) outboundLocked(d model.ConfigExportBundle, id string) model.OutboundSnapshot {
	o := model.OutboundSnapshot{Proxy: config.Proxy(d, id), Forwards: []model.OutboundForwardRule{}, ForwardStatuses: map[string]model.ForwardStatus{}}
	a := e.active
	if a != nil && a.id != id {
		a = nil
	}
	if a != nil && a.proxy != nil {
		p := runtimeStatus("proxy", a.proxy)
		o.ProxyListening, o.ProxyLastError, o.ProxyActiveConnections, o.ProxyBytesIn, o.ProxyBytesOut = p.Listening, p.LastError, p.ActiveConnections, p.BytesIn, p.BytesOut
	}
	for _, r := range d.OutboundForwards {
		if r.ProfileID == id {
			o.Forwards = append(o.Forwards, r)
			var rr *outboundRun
			if a != nil {
				rr = a.out[r.ID]
			}
			o.ForwardStatuses[r.ID] = runtimeStatus(r.ID, rr)
		}
	}
	return o
}

func (e *Engine) Outbound(id string) model.OutboundSnapshot {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.outboundLocked(e.Store.Snapshot(), id)
}

func (e *Engine) Status() model.NodeStatus {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.statusLocked()
}

func (e *Engine) emitStatusLocked() { e.Hub.Publish("status", e.statusLocked()) }

func (e *Engine) statusLocked() model.NodeStatus {
	d := e.Store.Snapshot()
	s := model.NodeStatus{State: e.state, LastError: e.lastError, TailscaleIPs: []string{}, InboundStatuses: map[string]model.InboundStatus{}}
	a := e.active
	id := ""
	if a != nil {
		id = a.id
	}
	s.Outbound = e.outboundLocked(d, id)
	if a == nil {
		return s
	}
	s.ActiveProfileID = &id
	s.Hostname = a.view.Hostname
	if s.Hostname == "" {
		s.Hostname = a.hostname
	}
	s.DNSName = a.view.DNSName
	s.TailscaleIPs = append(s.TailscaleIPs, a.view.IPs...)
	if e.state == model.NeedsLogin {
		s.LoginURL = a.view.LoginURL
	}
	if !a.started.IsZero() {
		s.UptimeSec = int64(time.Since(a.started) / time.Second)
	}
	s.DERPRegionCode = a.view.DERPRegionCode
	for _, r := range a.netcheck.DERPLatencies {
		if r.RegionCode == s.DERPRegionCode || (s.DERPRegionCode == "" && r.RegionID == a.netcheck.PreferredDERPID) {
			s.DERPRegionCode = r.RegionCode
			s.DERPRegionName = r.RegionName
			v := r.LatencyMS
			s.DERPLatencyMS = &v
			break
		}
	}
	if s.DERPRegionName == "" && s.DERPRegionCode == "" {
		s.DERPRegionName = a.netcheck.PreferredDERPName
	}
	for _, p := range a.view.Peers {
		if p.Online {
			s.OnlinePeersCount++
		}
	}
	for _, r := range d.Inbounds {
		if r.ProfileID == id {
			v := model.InboundStatus{ForwardStatus: runtimeStatus(r.ID, a.in[r.ID])}
			if p, ok := e.probes[r.ID]; ok {
				v.TargetReachable = &p.reachable
				v.LastProbeAt = &p.at
			}
			s.InboundStatuses[r.ID] = v
			addTotal(&s, v.ForwardStatus)
		}
	}
	addTotal(&s, runtimeStatus("proxy", a.proxy))
	for _, r := range s.Outbound.ForwardStatuses {
		addTotal(&s, r)
	}
	return s
}

func addTotal(s *model.NodeStatus, r model.ForwardStatus) {
	s.TotalBytesIn += r.BytesIn
	s.TotalBytesOut += r.BytesOut
	s.TotalRateInBps += r.RateInBps
	s.TotalRateOutBps += r.RateOutBps
}

func (e *Engine) AutoConnect(id string, fallback bool) error {
	d := e.Store.Snapshot()
	if id == "" {
		for _, p := range d.Profiles {
			if p.AutoConnect {
				id = p.ID
				break
			}
		}
	}
	if id == "" && fallback && len(d.Profiles) > 0 {
		id = d.Profiles[0].ID
	}
	if id == "" {
		if fallback {
			return errors.New("no profiles configured")
		}
		return nil
	}
	_, err := e.Connect(id, "")
	return err
}
