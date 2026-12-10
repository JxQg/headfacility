package engine

import (
	"net"
	"reflect"
	"time"

	"github.com/JxQg/headfacility/core/internal/config"
	"github.com/JxQg/headfacility/core/internal/forward"
	"github.com/JxQg/headfacility/core/internal/model"
	"github.com/JxQg/headfacility/core/internal/outbound"
	"github.com/JxQg/headfacility/core/internal/telemetry"
)

func runtimeStatus[T any, S interface {
	comparable
	Close()
	Error() string
}](id string, r *runtime[T, S]) model.ForwardStatus {
	if r == nil {
		return model.ForwardStatus{RuleID: id}
	}
	var zero S
	msg := r.lastError
	listening := r.instance != zero
	if listening {
		msg = r.instance.Error()
		listening = msg == ""
	}
	return r.stats.Status(id, listening, msg)
}

func stopRuntime[T any, S interface {
	comparable
	Close()
	Error() string
}](r *runtime[T, S]) {
	var zero S
	if r != nil && r.instance != zero {
		r.instance.Close()
		r.instance = zero
	}
}

func (e *Engine) closeRulesLocked(a *activeNode) {
	for _, r := range a.in {
		stopRuntime(r)
	}
	for _, r := range a.out {
		stopRuntime(r)
	}
	stopRuntime(a.proxy)
}

func inboundEqual(a, b model.InboundRule) bool {
	a.UpdatedAt, a.CreatedAt, a.Note = "", "", ""
	b.UpdatedAt, b.CreatedAt, b.Note = "", "", ""
	return reflect.DeepEqual(a, b)
}

func (e *Engine) reconcileLocked(d model.ConfigExportBundle) {
	a := e.active
	if a == nil || e.state != model.Running || a.node == nil || a.ctx.Err() != nil {
		return
	}
	in := map[string]model.InboundRule{}
	out := map[string]model.OutboundForwardRule{}
	for _, r := range d.Inbounds {
		if r.ProfileID == a.id {
			in[r.ID] = r
		}
	}
	for _, r := range d.OutboundForwards {
		if r.ProfileID == a.id {
			out[r.ID] = r
		}
	}
	p := config.Proxy(d, a.id)
	for id, rr := range a.in {
		r, ok := in[id]
		if !ok || !inboundEqual(r, rr.config) {
			stopRuntime(rr)
		}
		if !ok {
			delete(a.in, id)
		}
	}
	for id, rr := range a.out {
		r, ok := out[id]
		if !ok || r != rr.config {
			stopRuntime(rr)
		}
		if !ok {
			delete(a.out, id)
		}
	}
	if a.proxy != nil && a.proxy.config != p {
		stopRuntime(a.proxy)
	}
	now := time.Now()
	newCounter := func() *telemetry.Counter { c := &telemetry.Counter{}; c.Tick(now); return c }
	for _, r := range d.Inbounds {
		if r.ProfileID != a.id {
			continue
		}
		rr := a.in[r.ID]
		if rr == nil {
			rr = &inboundRun{stats: newCounter()}
			a.in[r.ID] = rr
		}
		rr.config = r
		rr.lastError = ""
		if r.Enabled && rr.instance == nil {
			inst, err := forward.Start(a.node, r, e.localDial.DialContext, rr.stats, &e.Connections, e.Logs)
			if err != nil {
				rr.lastError = "Could not bind Tailnet listener"
				e.Logs.Add("error", "inbound", r.ID, rr.lastError, nil)
			} else {
				rr.instance = inst
			}
		}
	}
	if a.proxy == nil {
		a.proxy = &proxyRun{stats: newCounter()}
	}
	a.proxy.config = p
	a.proxy.lastError = ""
	if p.Enabled && a.proxy.instance == nil {
		inst, err := outbound.StartProxy(net.Listen, p, a.node.Dial, a.proxy.stats, &e.Connections, e.Logs)
		if err != nil {
			a.proxy.lastError = "Could not bind local proxy listener"
			e.Logs.Add("error", "outbound", "proxy", a.proxy.lastError, nil)
		} else {
			a.proxy.instance = inst
		}
	}
	for _, r := range d.OutboundForwards {
		if r.ProfileID != a.id {
			continue
		}
		rr := a.out[r.ID]
		if rr == nil {
			rr = &outboundRun{stats: newCounter()}
			a.out[r.ID] = rr
		}
		rr.config = r
		rr.lastError = ""
		if r.Enabled && rr.instance == nil {
			inst, err := outbound.StartForward(net.Listen, r, a.node.Dial, rr.stats, &e.Connections, e.Logs)
			if err != nil {
				rr.lastError = "Could not bind local forward listener"
				e.Logs.Add("error", "outbound", r.ID, rr.lastError, nil)
			} else {
				rr.instance = inst
			}
		}
	}
}

func (e *Engine) tickLocked(a *activeNode, now time.Time) {
	for _, r := range a.in {
		r.stats.Tick(now)
	}
	for _, r := range a.out {
		r.stats.Tick(now)
	}
	if a.proxy != nil {
		a.proxy.stats.Tick(now)
	}
	e.emitStatusLocked()
}
