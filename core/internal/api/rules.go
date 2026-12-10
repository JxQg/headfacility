package api

import (
	"crypto/rand"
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
	v := model.InboundRule{}
	if !create {
		d := a.e.Store.Snapshot()
		i := inboundIndex(d.Inbounds, id)
		if i < 0 {
			return nil, config.NotFound("Inbound rule")
		}
		v = d.Inbounds[i]
	}
	created := v.CreatedAt
	if err := decodeRule(w, r, &v, &v.Enabled); err != nil {
		return nil, err
	}
	if create {
		id = strings.ToLower(rand.Text())
		created = config.Now()
	}
	v.ID, v.CreatedAt, v.UpdatedAt = id, created, config.Now()
	err := a.update(func(d *model.ConfigExportBundle) error {
		if create {
			d.Inbounds = append(d.Inbounds, v)
		} else {
			d.Inbounds[inboundIndex(d.Inbounds, id)] = v
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	d := a.e.Store.Snapshot()
	return d.Inbounds[inboundIndex(d.Inbounds, id)], nil
}

func decodeRule(w http.ResponseWriter, r *http.Request, v any, enabled *bool) error {
	if strings.HasSuffix(r.URL.Path, "/toggle") {
		var b struct {
			Enabled *bool `json:"enabled"`
		}
		if err := decode(w, r, &b, false); err != nil {
			return err
		}
		if b.Enabled == nil {
			return invalid("enabled is required")
		}
		*enabled = *b.Enabled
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
