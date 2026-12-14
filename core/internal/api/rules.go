package api

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"slices"
	"strings"

	"github.com/JxQg/headfacility/core/internal/config"
	"github.com/JxQg/headfacility/core/internal/model"
)

func (a *API) inbounds(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := a.profileID(r)
	if err != nil {
		return nil, err
	}
	out := []model.InboundRule{}
	for _, v := range a.e.Store.Snapshot().Inbounds {
		if v.ProfileID == id {
			out = append(out, v)
		}
	}
	return out, nil
}

func (a *API) saveInbound(w http.ResponseWriter, r *http.Request) (any, error) {
	id := r.PathValue("id")
	create := id == ""
	toggle := strings.HasSuffix(r.URL.Path, "/toggle")
	var body json.RawMessage
	var enabled bool
	var err error
	if toggle {
		enabled, err = decodeRuleToggle(w, r)
	} else {
		err = decode(w, r, &body, false)
	}
	if err != nil {
		return nil, err
	}
	if create {
		id = strings.ToLower(rand.Text())
	}
	err = a.update(func(d *model.ConfigExportBundle) error {
		var v model.InboundRule
		i := -1
		if !create {
			i = inboundIndex(d.Inbounds, id)
			if i < 0 {
				return config.NotFound("Inbound rule")
			}
			v = d.Inbounds[i]
		}
		created, now := v.CreatedAt, config.Now()
		if created == "" {
			created = now
		}
		if toggle {
			v.Enabled = enabled
		} else if err := mergeInboundRule(&v, body); err != nil {
			return err
		}
		v.ID, v.CreatedAt, v.UpdatedAt = id, created, now
		if create {
			d.Inbounds = append(d.Inbounds, v)
		} else {
			d.Inbounds[i] = v
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	d := a.e.Store.Snapshot()
	i := inboundIndex(d.Inbounds, id)
	if i < 0 {
		return nil, config.NotFound("Inbound rule")
	}
	return d.Inbounds[i], nil
}

func mergeInboundRule(v *model.InboundRule, body json.RawMessage) error {
	var fields struct {
		Protocol      json.RawMessage `json:"protocol"`
		Protocols     json.RawMessage `json:"protocols"`
		ListenPort    json.RawMessage `json:"listenPort"`
		ListenPortEnd json.RawMessage `json:"listenPortEnd"`
		TargetPort    json.RawMessage `json:"targetPort"`
		TargetPortEnd json.RawMessage `json:"targetPortEnd"`
	}
	if bytes.Equal(body, []byte("null")) || json.Unmarshal(body, &fields) != nil {
		return invalid("Expected an inbound rule object")
	}
	for _, field := range []json.RawMessage{fields.Protocol, fields.Protocols, fields.ListenPort, fields.ListenPortEnd, fields.TargetPort, fields.TargetPortEnd} {
		if bytes.Equal(field, []byte("null")) {
			return invalid("Inbound protocol and port fields cannot be null")
		}
	}
	// A legacy scalar write replaces its modern counterpart unless that counterpart was sent too.
	if fields.Protocol != nil && fields.Protocols == nil {
		v.Protocols = nil
	}
	if fields.ListenPort != nil && fields.ListenPortEnd == nil {
		v.ListenPortEnd = 0
	}
	if fields.TargetPort != nil && fields.TargetPortEnd == nil {
		v.TargetPortEnd = 0
	}
	if err := json.Unmarshal(body, v); err != nil {
		return invalid("Invalid inbound rule fields")
	}
	return nil
}

func decodeRuleToggle(w http.ResponseWriter, r *http.Request) (bool, error) {
	var b struct {
		Enabled *bool `json:"enabled"`
	}
	if err := decode(w, r, &b, false); err != nil {
		return false, err
	}
	if b.Enabled == nil {
		return false, invalid("enabled is required")
	}
	return *b.Enabled, nil
}

func decodeRule(w http.ResponseWriter, r *http.Request, v any, enabled *bool) error {
	if strings.HasSuffix(r.URL.Path, "/toggle") {
		value, err := decodeRuleToggle(w, r)
		if err != nil {
			return err
		}
		*enabled = value
		return nil
	}
	return decode(w, r, v, false)
}

func inboundIndex(a []model.InboundRule, id string) int {
	return slices.IndexFunc(a, func(v model.InboundRule) bool { return v.ID == id })
}
func forwardIndex(a []model.OutboundForwardRule, id string) int {
	return slices.IndexFunc(a, func(v model.OutboundForwardRule) bool { return v.ID == id })
}

func (a *API) deleteInbound(_ http.ResponseWriter, r *http.Request) (any, error) {
	err := a.update(func(d *model.ConfigExportBundle) error {
		i := inboundIndex(d.Inbounds, r.PathValue("id"))
		if i < 0 {
			return config.NotFound("Inbound rule")
		}
		d.Inbounds = slices.Delete(d.Inbounds, i, i+1)
		return nil
	})
	return ok, err
}

func (a *API) probe(_ http.ResponseWriter, r *http.Request) (any, error) {
	d := a.e.Store.Snapshot()
	i := inboundIndex(d.Inbounds, r.PathValue("id"))
	if i < 0 {
		return nil, config.NotFound("Inbound rule")
	}
	return a.e.Probe(r.Context(), d.Inbounds[i]), nil
}

func (a *API) outbound(_ http.ResponseWriter, r *http.Request) (any, error) {
	id, err := a.profileID(r)
	if err != nil {
		return nil, err
	}
	return a.e.Outbound(id), nil
}

func (a *API) proxy(w http.ResponseWriter, r *http.Request) (any, error) {
	id, err := a.profileID(r)
	if err != nil {
		return nil, err
	}
	var p model.OutboundProxyConfig
	if err := decode(w, r, &p, false); err != nil {
		return nil, err
	}
	if err := a.update(func(d *model.ConfigExportBundle) error { d.OutboundProxyByProfile[id] = p; return nil }); err != nil {
		return nil, err
	}
	return a.e.Outbound(id), nil
}

func (a *API) saveForward(w http.ResponseWriter, r *http.Request) (any, error) {
	id := r.PathValue("id")
	create := id == ""
	v := model.OutboundForwardRule{}
	if !create {
		d := a.e.Store.Snapshot()
		i := forwardIndex(d.OutboundForwards, id)
		if i < 0 {
			return nil, config.NotFound("Outbound forward")
		}
		v = d.OutboundForwards[i]
	}
	if err := decodeRule(w, r, &v, &v.Enabled); err != nil {
		return nil, err
	}
	if create {
		id = strings.ToLower(rand.Text())
	}
	v.ID = id
	err := a.update(func(d *model.ConfigExportBundle) error {
		if create {
			d.OutboundForwards = append(d.OutboundForwards, v)
		} else {
			d.OutboundForwards[forwardIndex(d.OutboundForwards, id)] = v
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	d := a.e.Store.Snapshot()
	return d.OutboundForwards[forwardIndex(d.OutboundForwards, id)], nil
}

func (a *API) deleteForward(_ http.ResponseWriter, r *http.Request) (any, error) {
	err := a.update(func(d *model.ConfigExportBundle) error {
		i := forwardIndex(d.OutboundForwards, r.PathValue("id"))
		if i < 0 {
			return config.NotFound("Outbound forward")
		}
		d.OutboundForwards = slices.Delete(d.OutboundForwards, i, i+1)
		return nil
	})
	return ok, err
}
