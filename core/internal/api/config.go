package api

import (
	"crypto/rand"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"github.com/JxQg/headfacility/core/internal/config"
	"github.com/JxQg/headfacility/core/internal/model"
)

func (a *API) profiles(_ http.ResponseWriter, r *http.Request) (any, error) {
	d := a.e.Store.Snapshot()
	ps := make([]model.Profile, 0, len(d.Profiles))
	for _, p := range d.Profiles {
		ps = append(ps, a.e.Store.Profile(p))
	}
	return ps, nil
}

func (a *API) saveProfile(w http.ResponseWriter, r *http.Request) (any, error) {
	var input model.ProfileUpsertRequest
	if err := decode(w, r, &input, false); err != nil {
		return nil, err
	}
	id := r.PathValue("id")
	creating := id == ""
	if creating {
		id = rand.Text()
		id = strings.ToLower(id)
	}
	err := a.update(func(d *model.ConfigExportBundle) error {
		now := config.Now()
		p := model.StoredProfile{ID: id, ProfileUpsertRequest: input, NodeMode: "single", CreatedAt: now, UpdatedAt: now}
		if creating {
			d.Profiles = append(d.Profiles, p)
			return nil
		}
		i := config.ProfileIndex(d, id)
		if i < 0 {
			return config.NotFound("Profile")
		}
		p.CreatedAt = d.Profiles[i].CreatedAt
		p.NodeMode = d.Profiles[i].NodeMode
		d.Profiles[i] = p
		return nil
	})
	if err != nil {
		return nil, err
	}
	d := a.e.Store.Snapshot()
	return a.e.Store.Profile(d.Profiles[config.ProfileIndex(&d, id)]), nil
}

func (a *API) deleteProfile(_ http.ResponseWriter, r *http.Request) (any, error) {
	id := r.PathValue("id")
	if err := a.e.Reset(id); err != nil {
		return nil, err
	}
	err := a.update(func(d *model.ConfigExportBundle) error {
		d.Profiles = slices.DeleteFunc(d.Profiles, func(p model.StoredProfile) bool { return p.ID == id })
		d.Inbounds = slices.DeleteFunc(d.Inbounds, func(p model.InboundRule) bool { return p.ProfileID == id })
		d.OutboundForwards = slices.DeleteFunc(d.OutboundForwards, func(p model.OutboundForwardRule) bool { return p.ProfileID == id })
		delete(d.OutboundProxyByProfile, id)
		return nil
	})
	return ok, err
}

func (a *API) connect(w http.ResponseWriter, r *http.Request) (any, error) {
	var req model.ConnectRequest
	if err := decode(w, r, &req, true); err != nil {
		return nil, err
	}
	return a.e.Connect(r.PathValue("id"), strings.TrimSpace(req.AuthKey))
}

func (a *API) settings(w http.ResponseWriter, r *http.Request) (any, error) {
	var s model.AppSettings
	if err := decode(w, r, &s, false); err != nil {
		return nil, err
	}
	err := a.update(func(d *model.ConfigExportBundle) error { d.Settings = s; return nil })
	return a.e.Store.Snapshot().Settings, err
}

func (a *API) importConfig(w http.ResponseWriter, r *http.Request) (any, error) {
	var incoming model.ConfigExportBundle
	if err := decode(w, r, &incoming, false); err != nil {
		return nil, err
	}
	if err := config.Validate(&incoming); err != nil {
		return nil, err
	}
	// Upsert by stable ID: imports never remove local rules or node identity state.
	err := a.update(func(d *model.ConfigExportBundle) error {
		d.Settings = incoming.Settings
		for _, p := range incoming.Profiles {
			i := config.ProfileIndex(d, p.ID)
			if i < 0 {
				d.Profiles = append(d.Profiles, p)
			} else {
				old := d.Profiles[i]
				if p.ProxyMode == "custom" && old.ProxyMode == "custom" {
					pre, _ := url.Parse(old.CustomProxyURL)
					post, _ := url.Parse(p.CustomProxyURL)
					if post.User == nil && pre.Scheme == post.Scheme && pre.Host == post.Host {
						post.User = pre.User
						p.CustomProxyURL = post.String()
					}
				}
				d.Profiles[i] = p
			}
		}
		for _, p := range incoming.Inbounds {
			i := slices.IndexFunc(d.Inbounds, func(v model.InboundRule) bool { return v.ID == p.ID })
			if i < 0 {
				d.Inbounds = append(d.Inbounds, p)
			} else {
				d.Inbounds[i] = p
			}
		}
		for _, p := range incoming.OutboundForwards {
			i := slices.IndexFunc(d.OutboundForwards, func(v model.OutboundForwardRule) bool { return v.ID == p.ID })
			if i < 0 {
				d.OutboundForwards = append(d.OutboundForwards, p)
			} else {
				d.OutboundForwards[i] = p
			}
		}
		for id, p := range incoming.OutboundProxyByProfile {
			d.OutboundProxyByProfile[id] = p
		}
		return nil
	})
	return map[string]any{"ok": true, "importedProfiles": len(incoming.Profiles), "importedInbounds": len(incoming.Inbounds)}, err
}

func (a *API) mihomo(_ http.ResponseWriter, r *http.Request) (any, error) {
	d := a.e.Store.Snapshot()
	id := r.URL.Query().Get("profileId")
	controlURL := ""
	if id != "" {
		i := config.ProfileIndex(&d, id)
		if i < 0 {
			return nil, config.NotFound("Profile")
		}
		controlURL = d.Profiles[i].ControlURL
	} else {
		if st := a.e.Status(); st.ActiveProfileID != nil {
			if i := config.ProfileIndex(&d, *st.ActiveProfileID); i >= 0 {
				controlURL = d.Profiles[i].ControlURL
			}
		}
		if controlURL == "" && len(d.Profiles) > 0 {
			controlURL = d.Profiles[0].ControlURL
		}
	}
	u, _ := url.Parse(controlURL)
	domain := strings.ToLower(u.Hostname())
	if domain == "" {
		domain = "controlplane.tailscale.com"
	}
	rule := "DOMAIN," + domain + ",DIRECT"
	const cidr = "IP-CIDR,100.64.0.0/10,DIRECT,no-resolve"
	b, _ := json.Marshal([]string{rule, cidr})
	return model.MihomoSnippetResponse{ControlDomain: domain, YAMLRules: fmt.Sprintf("rules:\n  - %s\n  - %s\n", rule, cidr), JSOverrideSnippet: fmt.Sprintf("function main(config) {\n  const direct = %s;\n  config.rules = [...direct, ...(config.rules || []).filter(rule => !direct.includes(rule))];\n  return config;\n}\n", b)}, nil
}

func (a *API) diagnostics(_ http.ResponseWriter, r *http.Request) (any, error) {
	// Allowlist non-identifying fields; omit all free-form messages, endpoints,
	// node identity, auth URLs, request data and local state.
	s := a.e.Status()
	d := a.e.Store.Snapshot()
	counts := map[string]int{}
	for _, l := range a.e.Logs.Query(100000, "", "", "") {
		counts[l.Level]++
	}
	return map[string]any{"version": model.Version, "exportedAt": config.Now(), "state": s.State, "uptimeSec": s.UptimeSec, "onlinePeersCount": s.OnlinePeersCount, "totalBytesIn": s.TotalBytesIn, "totalBytesOut": s.TotalBytesOut, "profilesCount": len(d.Profiles), "inboundsCount": len(d.Inbounds), "outboundForwardsCount": len(d.OutboundForwards), "logCounts": counts}, nil
}
