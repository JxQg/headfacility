package engine

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/JxQg/headfacility/core/internal/model"
	"tailscale.com/envknob"
	"tailscale.com/feature"
	"tailscale.com/net/netns"
	"tailscale.com/tstest/integration"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/logger"
)

func TestProxyPolicyIgnoresSystemAndSuppliesCustomCredentials(t *testing.T) {
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:2")
	get := feature.HookProxyFromEnvironment.Get()
	for _, value := range []string{"http://control.invalid", "https://derp.invalid"} {
		r, _ := http.NewRequest("GET", value, nil)
		if p, err := get(r); p != nil || err != nil {
			t.Fatalf("direct mode used %v: %v", p, err)
		}
	}
	u, _ := url.Parse("http://proxy-user:proxy-password@127.0.0.1:3")
	proxyURL.Store(u)
	defer proxyURL.Store(nil)
	r, _ := http.NewRequest("GET", "https://derp.invalid", nil)
	if p, err := get(r); p != u || err != nil {
		t.Fatal("custom proxy was not selected")
	}
	if auth, err := feature.HookProxyGetAuthHeader.Get()(u); err != nil || auth != "Basic cHJveHktdXNlcjpwcm94eS1wYXNzd29yZA==" {
		t.Fatal("DERP proxy credentials were not supplied")
	}
}

func TestTSNetPreAuthUDPAndNetcheckOffline(t *testing.T) {
	// The sidecar has its own profile and does not need Windows' system-wide
	// session watcher. Tailscale registers extensions before test initialization.
	if os.Getenv("HEADFACILITY_TEST_TSNET_CHILD") == "" {
		ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestTSNetPreAuthUDPAndNetcheckOffline$", "-test.v")
		cmd.Env = append(os.Environ(), "HEADFACILITY_TEST_TSNET_CHILD=1", "TS_DISABLE_FEATURE=desktop-sessions")
		b, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("loopback tsnet child: %v\n%s", err, b)
		}
		t.Logf("loopback tsnet child:\n%s", b)
		return
	}
	envknob.SetenvForTest(t, "TS_NO_LOGS_NO_SUPPORT", "true")
	netns.SetEnabled(false)
	t.Cleanup(func() { netns.SetEnabled(true) })
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:2")
	const authKey = "offline-test-auth-key"
	var controlHits atomic.Int64
	dm := integration.RunDERPAndSTUN(t, logger.Discard, "127.0.0.1")
	c := &testcontrol.Server{DERPMap: dm, RequireAuthKey: authKey, Logf: logger.Discard}
	c.HTTPTestServer = httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { controlHits.Add(1); c.ServeHTTP(w, r) }))
	c.HTTPTestServer.Start()
	t.Cleanup(c.HTTPTestServer.Close)
	dir := t.TempDir()
	p := model.StoredProfile{ProfileUpsertRequest: model.ProfileUpsertRequest{Hostname: "test-node", ControlURL: c.HTTPTestServer.URL, ProxyMode: "direct"}}
	n := newTSNode(p, dir, authKey).(*tsNode)
	t.Cleanup(func() { _ = n.Close() })
	if err := n.Start(); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
	defer cancel()
	if _, err := n.srv.Up(ctx); err != nil {
		t.Fatal(err)
	}
	if controlHits.Load() == 0 {
		t.Fatal("control plane was not contacted")
	}
	v, err := n.View(ctx)
	if err != nil || v.State != model.Running || len(v.IPs) == 0 {
		t.Fatalf("unexpected status %+v: %v", v, err)
	}
	sockets, err := n.ListenUDP(53627)
	if err != nil {
		t.Fatal(err)
	}
	for _, sock := range sockets {
		sock.Close()
	}
	r, err := n.Netcheck(ctx)
	if err != nil || !r.UDP || r.PreferredDERPID != 1 || len(r.DERPLatencies) != 1 {
		t.Fatalf("unexpected netcheck %+v: %v", r, err)
	}
	if n.srv.AuthKey != "" {
		t.Fatal("temporary key retained after start")
	}
	data, err := os.ReadFile(filepath.Join(dir, "tailscaled.state"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), authKey) {
		t.Fatal("pre-auth key leaked into node state")
	}
}
