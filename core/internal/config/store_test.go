package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/JxQg/headfacility/core/internal/model"
)

func TestAtomicPersistenceAndSanitizedExport(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	const input = `{"id":"test-profile","name":"test","hostname":"test","proxyMode":"custom","customProxyUrl":"http://alice:secret@127.0.0.1:8080","authKey":"secret-key","hasState":true}`
	var p model.StoredProfile
	if err := json.Unmarshal([]byte(input), &p); err != nil {
		t.Fatal(err)
	}
	if err := s.Update(func(d *model.ConfigExportBundle) error { d.Profiles = append(d.Profiles, p); return nil }); err != nil {
		t.Fatal(err)
	}
	if s.Profile(p).HasState {
		t.Fatal("imported hasState must be ignored")
	}
	state, err := s.StateDir(p.ID, true)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(state, "tailscaled.state"), []byte("identity"), 0600); err != nil {
		t.Fatal(err)
	}
	if !s.Profile(p).HasState {
		t.Fatal("expected computed hasState")
	}
	if err := s.Update(func(d *model.ConfigExportBundle) error { d.Profiles[0].Name = "after replace"; return nil }); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{"authKey", "secret-key", "hasState", "identity"} {
		if strings.Contains(string(raw), forbidden) {
			t.Fatalf("persisted %q", forbidden)
		}
	}
	if err := s.Update(func(d *model.ConfigExportBundle) error { d.Profiles[0].ID = "../escape"; return nil }); err == nil {
		t.Fatal("invalid write succeeded")
	}
	if err := s.Update(func(d *model.ConfigExportBundle) error {
		d.Profiles[0].ControlURL = "https://hs.example:99999"
		return nil
	}); err == nil {
		t.Fatal("invalid controlUrl port succeeded")
	}
	if err := s.Update(func(d *model.ConfigExportBundle) error {
		d.Profiles[0].CustomProxyURL = "http://127.0.0.1:70000"
		return nil
	}); err == nil {
		t.Fatal("invalid customProxyUrl port succeeded")
	}
	current, err := os.ReadFile(filepath.Join(dir, "config.json"))
	if err != nil || string(current) != string(raw) {
		t.Fatal("rejected update changed persisted file")
	}
	temps, _ := filepath.Glob(filepath.Join(dir, ".config-*"))
	if len(temps) != 0 {
		t.Fatalf("left temporary files: %v", temps)
	}
	reopen, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	x := reopen.Export()
	if x.Profiles[0].Name != "after replace" || x.Profiles[0].CustomProxyURL != "http://127.0.0.1:8080" || x.ExportedAt == "" {
		t.Fatalf("bad export: %+v", x)
	}
	if err := s.ResetState("../escape"); err == nil {
		t.Fatal("invalid reset succeeded")
	}
	if err := s.ResetState(p.ID); err != nil || s.Profile(p).HasState {
		t.Fatalf("reset failed: %v", err)
	}
}

func TestFailedRenameKeepsSnapshot(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, "config.json"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := s.Update(func(d *model.ConfigExportBundle) error { d.Settings.Theme = "light"; return nil }); err == nil {
		t.Fatal("expected write failure")
	}
	if s.Snapshot().Settings.Theme != "system" {
		t.Fatal("published an unpersisted update")
	}
}

func TestInboundProtocolsAndPortRanges(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Update(func(d *model.ConfigExportBundle) error {
		d.Profiles = append(d.Profiles, model.StoredProfile{ID: "p1", Name: "p", Hostname: "host", NodeMode: "single", ProxyMode: "direct"})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	// Legacy single protocol/port remains valid.
	if err := s.Update(func(d *model.ConfigExportBundle) error {
		d.Inbounds = append(d.Inbounds, model.InboundRule{ID: "legacy", ProfileID: "p1", Name: "legacy", Enabled: true, Protocol: "tcp", ListenPort: 8080, TargetHost: "127.0.0.1", TargetPort: 8080})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	legacy := s.Snapshot().Inbounds[0]
	if len(legacy.Protocols) != 1 || legacy.Protocols[0] != "tcp" || legacy.ListenPortEnd != 8080 || legacy.TargetPortEnd != 8080 || legacy.TargetPortSync == nil || !*legacy.TargetPortSync {
		t.Fatalf("legacy normalize: %+v", legacy)
	}
	// Multi protocol + range with synced targets.
	if err := s.Update(func(d *model.ConfigExportBundle) error {
		d.Inbounds = append(d.Inbounds, model.InboundRule{ID: "multi", ProfileID: "p1", Name: "multi", Enabled: true, Protocols: []string{"tcp", "http", "udp"}, ListenPort: 9000, ListenPortEnd: 9002, TargetHost: "127.0.0.1", TargetPort: 19000})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	multi := s.Snapshot().Inbounds[1]
	if multi.Protocol != "http" || multi.TargetPortEnd != 19002 || multi.HTTPOptions == nil || multi.UDPOptions == nil {
		t.Fatalf("multi normalize: %+v", multi)
	}
	// Overlapping TCP/HTTP transport ranges conflict.
	if err := s.Update(func(d *model.ConfigExportBundle) error {
		d.Inbounds = append(d.Inbounds, model.InboundRule{ID: "overlap", ProfileID: "p1", Name: "overlap", Enabled: true, Protocol: "http", ListenPort: 9001, TargetHost: "127.0.0.1", TargetPort: 80})
		return nil
	}); err == nil {
		t.Fatal("expected port conflict")
	} else if apiErr, ok := err.(*model.APIError); !ok || apiErr.Code != "PORT_CONFLICT" {
		t.Fatalf("expected PORT_CONFLICT, got %v", err)
	}
	// UDP may share the numeric port with TCP/HTTP.
	if err := s.Update(func(d *model.ConfigExportBundle) error {
		d.Inbounds = append(d.Inbounds, model.InboundRule{ID: "udp-same", ProfileID: "p1", Name: "udp-same", Enabled: true, Protocol: "udp", ListenPort: 8080, TargetHost: "127.0.0.1", TargetPort: 53})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}
