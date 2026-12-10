package api

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/JxQg/headfacility/core/internal/config"
	"github.com/JxQg/headfacility/core/internal/engine"
	"github.com/JxQg/headfacility/core/internal/model"
)

type API struct {
	e        *engine.Engine
	ctx      context.Context
	shutdown func()
	// Serializes API writes and keeps each persistence/reconciliation pair ordered.
	mutations sync.Mutex
}

type endpoint func(http.ResponseWriter, *http.Request) (any, error)
type ack struct {
	OK bool `json:"ok"`
}

var ok = ack{true}

func New(ctx context.Context, e *engine.Engine, token string, shutdown func()) http.Handler {
	a := &API{e: e, ctx: ctx, shutdown: shutdown}
	m := http.NewServeMux()
	methods := map[string][]string{}
	route := func(method, p string, h http.HandlerFunc) {
		p = "/api/v1" + p
		methods[p] = append(methods[p], method)
		m.HandleFunc(method+" "+p, h)
	}
	endpoint := func(method, p string, h endpoint) {
		route(method, p, func(w http.ResponseWriter, r *http.Request) {
			if method != http.MethodGet && method != http.MethodHead && p != "/shutdown" && p != "/inbounds/{id}/probe" && !strings.HasPrefix(p, "/diagnostics/") {
				a.mutations.Lock()
				defer a.mutations.Unlock()
				if a.ctx.Err() != nil {
					fail(w, &model.APIError{Status: 503, Code: "SHUTTING_DOWN", Message: "Core is shutting down"})
					return
				}
			}
			v, err := h(w, r)
			if err != nil {
				fail(w, err)
				return
			}
			status := 200
			if method == "POST" && (p == "/profiles" || p == "/inbounds" || p == "/outbound/forwards") {
				status = 201
			}
			write(w, status, v)
			if p == "/shutdown" {
				_ = http.NewResponseController(w).Flush()
				a.shutdown()
			}
		})
	}
	endpoint("GET", "/health", func(http.ResponseWriter, *http.Request) (any, error) {
		return map[string]any{"ok": true, "version": model.Version}, nil
	})
	endpoint("POST", "/shutdown", func(http.ResponseWriter, *http.Request) (any, error) { return ok, nil })
	endpoint("GET", "/status", func(http.ResponseWriter, *http.Request) (any, error) { return e.Status(), nil })
	endpoint("GET", "/profiles", a.profiles)
	endpoint("POST", "/profiles", a.saveProfile)
	endpoint("PUT", "/profiles/{id}", a.saveProfile)
	endpoint("DELETE", "/profiles/{id}", a.deleteProfile)
	endpoint("POST", "/profiles/{id}/connect", a.connect)
	endpoint("POST", "/profiles/{id}/disconnect", func(_ http.ResponseWriter, r *http.Request) (any, error) { return e.Disconnect(r.PathValue("id")) })
	endpoint("POST", "/profiles/{id}/reset-state", func(_ http.ResponseWriter, r *http.Request) (any, error) { return ok, e.Reset(r.PathValue("id")) })
	endpoint("GET", "/inbounds", a.inbounds)
	endpoint("POST", "/inbounds", a.saveInbound)
	endpoint("PUT", "/inbounds/{id}", a.saveInbound)
	endpoint("DELETE", "/inbounds/{id}", a.deleteInbound)
	endpoint("POST", "/inbounds/{id}/toggle", a.saveInbound)
	endpoint("POST", "/inbounds/{id}/probe", a.probe)
	endpoint("GET", "/outbound", a.outbound)
	endpoint("PUT", "/outbound/proxy", a.proxy)
	endpoint("POST", "/outbound/forwards", a.saveForward)
	endpoint("PUT", "/outbound/forwards/{id}", a.saveForward)
	endpoint("DELETE", "/outbound/forwards/{id}", a.deleteForward)
	endpoint("POST", "/outbound/forwards/{id}/toggle", a.saveForward)
	endpoint("GET", "/peers", func(http.ResponseWriter, *http.Request) (any, error) { return e.Peers(), nil })
	endpoint("GET", "/connections", func(http.ResponseWriter, *http.Request) (any, error) { return e.Connections.List(), nil })
	endpoint("GET", "/logs", a.logs)
	endpoint("DELETE", "/logs", func(http.ResponseWriter, *http.Request) (any, error) { e.Logs.Clear(); return ok, nil })
	endpoint("POST", "/diagnostics/netcheck", a.netcheck)
	endpoint("GET", "/diagnostics/export", a.diagnostics)
	endpoint("GET", "/settings", func(http.ResponseWriter, *http.Request) (any, error) { return e.Store.Snapshot().Settings, nil })
	endpoint("PUT", "/settings", a.settings)
	endpoint("GET", "/tools/mihomo-snippet", a.mihomo)
	endpoint("GET", "/config/export", func(http.ResponseWriter, *http.Request) (any, error) { return e.Store.Export(), nil })
	endpoint("POST", "/config/import", a.importConfig)
	route("GET", "/events", a.events)
	for p, allowed := range methods {
		m.HandleFunc(p, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Allow", strings.Join(allowed, ", "))
			fail(w, &model.APIError{Status: 405, Code: "METHOD_NOT_ALLOWED", Message: "Method not allowed"})
		})
	}
	m.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) { fail(w, config.NotFound("Route")) })
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		auth := r.Header.Values("Authorization")
		if !(r.Method == "GET" && r.URL.Path == "/api/v1/health") && (len(auth) != 1 || subtle.ConstantTimeCompare([]byte(auth[0]), []byte("Bearer "+token)) != 1) {
			w.Header().Set("WWW-Authenticate", "Bearer")
			fail(w, &model.APIError{Status: 401, Code: "UNAUTHORIZED", Message: "Bearer authentication required"})
			return
		}
		if r.URL.Path != path.Clean(r.URL.Path) || strings.Contains(strings.ToLower(r.URL.EscapedPath()), "%2f") {
			fail(w, config.NotFound("Route"))
			return
		}
		m.ServeHTTP(w, r)
	})
}

func write(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, err error) {
	var e *model.APIError
	if !errors.As(err, &e) {
		e = &model.APIError{Status: 500, Code: "INTERNAL_ERROR", Message: "Internal Core error"}
	}
	write(w, e.Status, e)
}

func invalid(msg string) error {
	return &model.APIError{Status: 400, Code: "INVALID_REQUEST", Message: msg}
}

func decode(w http.ResponseWriter, r *http.Request, v any, optional bool) error {
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<20))
	// Unknown fields are ignored; only explicitly typed fields can reach the store.
	if err := d.Decode(v); err != nil {
		if optional && errors.Is(err, io.EOF) {
			return nil
		}
		return invalid("Invalid JSON request body")
	}
	var extra any
	if err := d.Decode(&extra); !errors.Is(err, io.EOF) {
		return invalid("Expected a single JSON value")
	}
	return nil
}

func (a *API) update(fn func(*model.ConfigExportBundle) error) error {
	if err := a.e.Store.Update(fn); err != nil {
		return err
	}
	a.e.Reconcile()
	return nil
}

func (a *API) profileID(r *http.Request) (string, error) {
	id := r.URL.Query().Get("profileId")
	if id == "" {
		return "", invalid("profileId is required")
	}
	d := a.e.Store.Snapshot()
	if config.ProfileIndex(&d, id) < 0 {
		return "", config.NotFound("Profile")
	}
	return id, nil
}

func (a *API) logs(_ http.ResponseWriter, r *http.Request) (any, error) {
	q := r.URL.Query()
	n := 200
	if v := q.Get("limit"); v != "" {
		x, err := strconv.Atoi(v)
		if err != nil || x < 1 {
			return nil, invalid("limit must be a positive integer")
		}
		n = min(x, 100000)
	}
	return a.e.Logs.Query(n, q.Get("level"), q.Get("category"), q.Get("ruleId")), nil
}

func (a *API) netcheck(_ http.ResponseWriter, r *http.Request) (any, error) {
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stop := context.AfterFunc(a.ctx, cancel)
	defer stop()
	v, err := a.e.Netcheck(ctx)
	if err != nil {
		return nil, &model.APIError{Status: 503, Code: "NETCHECK_FAILED", Message: "Unable to complete network diagnostics"}
	}
	return v, nil
}

func (a *API) events(w http.ResponseWriter, r *http.Request) {
	if _, okay := w.(http.Flusher); !okay {
		fail(w, errors.New("SSE unavailable"))
		return
	}
	q, unsub := a.e.Hub.Subscribe()
	defer unsub()
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("X-Accel-Buffering", "no")
	ctrl := http.NewResponseController(w)
	send := func(event string, value any) bool {
		_ = ctrl.SetWriteDeadline(time.Now().Add(5 * time.Second))
		defer ctrl.SetWriteDeadline(time.Time{})
		b, err := json.Marshal(value)
		if err != nil {
			return false
		}
		if _, err = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, b); err != nil {
			return false
		}
		return ctrl.Flush() == nil
	}
	s := a.e.Status()
	if !send("status", s) || !send("peers", a.e.Peers()) {
		return
	}
	if s.ActiveProfileID != nil && s.LoginURL != "" && !send("login_url", model.LoginEvent{ProfileID: *s.ActiveProfileID, URL: s.LoginURL}) {
		return
	}
	t := time.NewTicker(15 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-a.ctx.Done():
			return
		case <-r.Context().Done():
			return
		case ev, open := <-q:
			if !open || !send(ev.Type, ev.Data) {
				return
			}
		case <-t.C:
			_ = ctrl.SetWriteDeadline(time.Now().Add(5 * time.Second))
			if _, err := io.WriteString(w, ": keepalive\n\n"); err != nil || ctrl.Flush() != nil {
				return
			}
			_ = ctrl.SetWriteDeadline(time.Time{})
		}
	}
}
