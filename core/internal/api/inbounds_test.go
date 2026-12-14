package api

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/JxQg/headfacility/core/internal/config"
	"github.com/JxQg/headfacility/core/internal/engine"
	"github.com/JxQg/headfacility/core/internal/model"
)

func inboundRequests(t *testing.T) func(method, path, body string, status int) model.InboundRule {
	t.Helper()
	store, err := config.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Update(func(d *model.ConfigExportBundle) error {
		for _, id := range []string{"profile", "other"} {
			d.Profiles = append(d.Profiles, model.StoredProfile{ID: id,
				ProfileUpsertRequest: model.ProfileUpsertRequest{Name: id, Hostname: id}})
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	h := New(ctx, engine.New(ctx, store, nil), "test-token", func() {})
	return func(method, path, body string, status int) model.InboundRule {
		t.Helper()
		r := httptest.NewRequest(method, "/api/v1/inbounds"+path, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer test-token")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("%s %s = %d, want %d: %s", method, path, w.Code, status, w.Body)
		}
		var rule model.InboundRule
		if status < 300 {
			if err := json.Unmarshal(w.Body.Bytes(), &rule); err != nil {
				t.Fatal(err)
			}
		} else if status == 409 && !strings.Contains(w.Body.String(), `"PORT_CONFLICT"`) {
			t.Fatalf("wrong conflict code: %s", w.Body)
		}
		return rule
	}
}

func TestLegacyInboundUpdatesAndExplicitRanges(t *testing.T) {
	call := inboundRequests(t)
	rule := call("POST", "", `{"profileId":"profile","name":"legacy","enabled":true,"protocol":"tcp","listenPort":8080,"targetHost":"127.0.0.1","targetPort":9000}`, 201)
	path := "/" + rule.ID
	assert := func(r model.InboundRule, protocols []string, listenStart, listenEnd, targetStart, targetEnd int) {
		t.Helper()
		if !slices.Equal(r.Protocols, protocols) || r.ListenPort != listenStart || r.ListenEnd() != listenEnd || r.TargetPort != targetStart || r.TargetEnd() != targetEnd {
			t.Fatalf("unexpected rule: %+v", r)
		}
	}
	assert(call("PUT", path, `{"protocol":"udp"}`, 200), []string{"udp"}, 8080, 8080, 9000, 9000)
	assert(call("PUT", path, `{"listenPort":8081,"targetPort":9001}`, 200), []string{"udp"}, 8081, 8081, 9001, 9001)
	patch := `{"protocol":"udp","protocols":["http","tcp"],"listenPort":8100,"listenPortEnd":8102,"targetPortSync":false,"targetPort":9100,"targetPortEnd":9102}`
	assert(call("PUT", path, patch, 200), []string{"http", "tcp"}, 8100, 8102, 9100, 9102)
	assert(call("PUT", path, `{"note":"unrelated"}`, 200), []string{"http", "tcp"}, 8100, 8102, 9100, 9102)
	assert(call("POST", path+"/toggle", `{"enabled":false}`, 200), []string{"http", "tcp"}, 8100, 8102, 9100, 9102)
	call("PUT", path, `{"protocol":"tcp","protocols":[]}`, 400)
	call("PUT", path, `{"protocols":["http","invalid"]}`, 400)
	call("PUT", path, `{"listenPort":8120,"listenPortEnd":null}`, 400)
	assert(call("PUT", path, `{"targetPort":9200}`, 200), []string{"http", "tcp"}, 8100, 8102, 9200, 9200)
	assert(call("PUT", path, `{"listenPort":8120}`, 200), []string{"http", "tcp"}, 8120, 8120, 9200, 9200)
	assert(call("PUT", path, `{"protocols":["udp","tcp"],"listenPortEnd":8122,"targetPortSync":true}`, 200), []string{"udp", "tcp"}, 8120, 8122, 9200, 9202)
}

func TestInboundConflictsForCreateEditAndToggle(t *testing.T) {
	call := inboundRequests(t)
	create := func(profile, protocol string, enabled bool, start, end, status int) model.InboundRule {
		t.Helper()
		body := fmt.Sprintf(`{"profileId":%q,"name":"rule","enabled":%t,"protocol":%q,"listenPort":%d,"listenPortEnd":%d,"targetHost":"127.0.0.1","targetPort":9000}`, profile, enabled, protocol, start, end)
		return call("POST", "", body, status)
	}
	create("profile", "tcp", true, 8080, 8083, 201)
	create("profile", "udp", true, 8080, 8083, 201)
	create("other", "http", true, 8080, 8083, 201)
	create("profile", "http", true, 8083, 8084, 409)
	create("profile", "udp", true, 8083, 8084, 409)
	off := create("profile", "http", false, 8079, 8081, 201)
	path := "/" + off.ID
	call("PUT", path, `{"listenPort":8082,"listenPortEnd":8085}`, 200)
	call("PUT", path, `{"enabled":true}`, 409)
	call("POST", path+"/toggle", `{"enabled":true}`, 409)
	if got := call("PUT", path, `{"note":"still disabled"}`, 200); got.Enabled || got.ListenPort != 8082 {
		t.Fatalf("rejected mutation changed the rule: %+v", got)
	}
	call("PUT", path, `{"listenPort":8084}`, 200)
	call("POST", path+"/toggle", `{"enabled":true}`, 200)
	call("PUT", path, `{"listenPort":8083}`, 409)
}
