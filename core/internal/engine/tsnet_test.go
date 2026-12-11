package engine

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/JxQg/headfacility/core/internal/config"
	"github.com/JxQg/headfacility/core/internal/model"
	"tailscale.com/envknob"
	"tailscale.com/feature"
	"tailscale.com/net/dnscache"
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

type blockingViewNode struct {
	Node
	snapshotTaken   chan struct{}
	releaseSnapshot chan struct{}
}

func (n blockingViewNode) View(ctx context.Context) (NodeView, error) {
	snapshot := NodeView{State: model.Starting}
	close(n.snapshotTaken)
	select {
	case <-n.releaseSnapshot:
		return snapshot, nil
	case <-ctx.Done():
		return NodeView{}, ctx.Err()
	}
}

func TestRefreshDropsSnapshotPredatingAcceptLogin(t *testing.T) {
	store, err := config.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	e := New(ctx, store, nil)
	a := &activeNode{id: "p1", hostname: "node", ctx: ctx, cancel: cancel, done: make(chan struct{}), in: map[string]*inboundRun{}, out: map[string]*outboundRun{}}
	e.mu.Lock()
	e.active, e.state = a, model.Starting
	e.mu.Unlock()

	bn := blockingViewNode{snapshotTaken: make(chan struct{}), releaseSnapshot: make(chan struct{})}
	done := make(chan struct{})
	go func() {
		defer close(done)
		e.refresh(a, bn)
	}()
	<-bn.snapshotTaken
	const wantURL = "https://hs.example/register/hskey-authreq-order"
	e.acceptLogin(a, wantURL)
	close(bn.releaseSnapshot)
	<-done

	st := e.Status()
	if st.State != model.NeedsLogin || st.LoginURL != wantURL {
		t.Fatalf("stale refresh overwrote login URL: state=%s loginUrl=%q", st.State, st.LoginURL)
	}
}

func TestClassifyControlErrorsAndURLValidation(t *testing.T) {
	rawSecretErr := "invalid pre auth key tskey-auth-k123456-abcdef rawhex1234567890abcdef https://user:pass@proxy.local Bearer tok123"
	got := classifyControlRejected(rawSecretErr)
	for _, secret := range []string{"tskey-auth-k123456-abcdef", "rawhex1234567890abcdef", "user:pass", "tok123"} {
		if strings.Contains(got, secret) {
			t.Fatalf("secret %q leaked in %q", secret, got)
		}
	}
	if !strings.Contains(strings.ToLower(got), "invalid pre-auth key") {
		t.Fatalf("unexpected classified rejection: %q", got)
	}
	if warn, retryable := classifyRetryableControlError("node registration rate limited; will retry after 10s"); !retryable || warn == "" {
		t.Fatalf("expected retryable classification for rate limit, got retryable=%v warn=%q", retryable, warn)
	}
	healthMsg := extractHealthError([]string{
		"Tailscale is starting. Please wait.",
		"You are logged out.",
		"You are logged out. The last login error was: fetch control key: lookup hs.example: i/o timeout (secret=my-short-key)",
	})
	if healthMsg != "DNS lookup timed out while contacting the control plane" {
		t.Fatalf("unexpected health message: %q", healthMsg)
	}
	if strings.Contains(healthMsg, "my-short-key") {
		t.Fatalf("arbitrary text leaked into health error: %q", healthMsg)
	}
	if msg := extractHealthError([]string{"You are logged out.", "Tailscale is starting. Please wait."}); msg != "" {
		t.Fatalf("expected empty health error for benign startup states, got %q", msg)
	}
	if u := loginURL("https://hs.example/register/hskey-authreq-123"); u == "" {
		t.Fatal("expected valid https login URL")
	}
	if u := loginURL("https://[2001:db8::1]/register/hskey-authreq-123"); u == "" {
		t.Fatal("expected valid IPv6 https login URL")
	}
	for _, bad := range []string{
		"javascript:alert(1)",
		"HTTPS://hs.example/register/1",
		"https://hs.example/register/1\n2",
		"https://hs.example:99999/register/1",
		"https://user:pass@hs.example/register/1",
		"https://999.999.999.999/register/1",
		"https://example.0x1/register",
		"https://[not-ipv6]/register/1",
	} {
		if u := loginURL(bad); u != "" {
			t.Fatalf("accepted invalid login URL %q -> %q", bad, u)
		}
	}
	if goruntime.GOOS == "windows" && (dnscache.Get().Forward == nil || dnscache.Get().Forward.PreferGo) {
		t.Fatal("Windows dnscache must use OS resolver (PreferGo=false)")
	}
	if (goruntime.GOOS == "windows" || goruntime.GOOS == "darwin") && !envknob.Bool("TS_BIND_TO_INTERFACE_BY_ROUTE") {
		t.Fatal("TS_BIND_TO_INTERFACE_BY_ROUTE must remain enabled persistently")
	}
}

func TestEngineAuthLifecycleOffline(t *testing.T) {
	if os.Getenv("HEADFACILITY_TEST_AUTH_CHILD") == "" {
		ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestEngineAuthLifecycleOffline$", "-test.v")
		cmd.Env = append(os.Environ(), "HEADFACILITY_TEST_AUTH_CHILD=1", "TS_DISABLE_FEATURE=desktop-sessions")
		b, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("auth lifecycle child: %v\n%s", err, b)
		}
		t.Logf("auth lifecycle child:\n%s", b)
		return
	}
	envknob.SetenvForTest(t, "TS_NO_LOGS_NO_SUPPORT", "true")
	netns.SetEnabled(false)
	t.Cleanup(func() { netns.SetEnabled(true) })

	dm := integration.RunDERPAndSTUN(t, logger.Discard, "127.0.0.1")

	setupEngine := func(t *testing.T, controlURL string) (*Engine, string) {
		t.Helper()
		dir := t.TempDir()
		store, err := config.Open(dir)
		if err != nil {
			t.Fatal(err)
		}
		const profID = "hs_test_profile"
		err = store.Update(func(d *model.ConfigExportBundle) error {
			d.Profiles = append(d.Profiles, model.StoredProfile{
				ID:       profID,
				NodeMode: "single",
				ProfileUpsertRequest: model.ProfileUpsertRequest{
					Name:       "Headscale Test",
					ControlURL: controlURL,
					Hostname:   "hf-test-node",
					ProxyMode:  "direct",
				},
			})
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithCancel(t.Context())
		e := New(ctx, store, nil)
		t.Cleanup(func() {
			_, _ = e.Disconnect("")
			cancel()
		})
		return e, profID
	}

	t.Run("InvalidPreAuthKeySurfacesErrorWithoutEmptyNeedsLogin", func(t *testing.T) {
		c := &testcontrol.Server{DERPMap: dm, RequireAuthKey: "valid-secret-key", Logf: logger.Discard}
		c.HTTPTestServer = httptest.NewServer(c)
		t.Cleanup(c.HTTPTestServer.Close)

		e, profID := setupEngine(t, c.HTTPTestServer.URL)
		events, unsub := e.Hub.Subscribe()
		defer unsub()

		const wrongKey = "tskey-auth-wrong-99999"
		if _, err := e.Connect(profID, wrongKey); err != nil {
			t.Fatal(err)
		}

		deadline := time.After(15 * time.Second)
		for {
			select {
			case <-deadline:
				t.Fatalf("timed out waiting for error state; current=%+v", e.Status())
			case ev := <-events:
				switch v := ev.Data.(type) {
				case model.NodeStatus:
					if v.State == model.NeedsLogin && v.LoginURL == "" {
						t.Fatalf("emitted needs_login with empty loginUrl: %+v", v)
					}
					if strings.Contains(v.LastError, wrongKey) {
						t.Fatalf("wrong key leaked into status: %q", v.LastError)
					}
					if v.State == model.Error {
						if !strings.Contains(strings.ToLower(v.LastError), "invalid pre-auth key") {
							t.Fatalf("expected control rejection reason, got %q", v.LastError)
						}
						return
					}
				}
			}
		}
	})

	t.Run("ValidPreAuthKeyAndForceReconnectReachesRunning", func(t *testing.T) {
		const firstKey = "tskey-auth-valid-first-12345"
		const secondKey = "tskey-auth-valid-second-67890"
		c := &testcontrol.Server{DERPMap: dm, RequireAuthKey: firstKey, Logf: logger.Discard}
		c.HTTPTestServer = httptest.NewServer(c)
		t.Cleanup(c.HTTPTestServer.Close)

		e, profID := setupEngine(t, c.HTTPTestServer.URL)
		events, unsub := e.Hub.Subscribe()
		defer unsub()

		waitRunning := func() {
			t.Helper()
			deadline := time.After(20 * time.Second)
			for {
				select {
				case <-deadline:
					t.Fatalf("timed out waiting for running; current=%+v", e.Status())
				case ev := <-events:
					if st, ok := ev.Data.(model.NodeStatus); ok {
						if st.State == model.NeedsLogin && st.LoginURL == "" {
							t.Fatalf("emitted needs_login with empty loginUrl during PreAuthKey connect: %+v", st)
						}
						if st.State == model.Error {
							t.Fatalf("unexpected error state: %q", st.LastError)
						}
						if st.State == model.Running && len(st.TailscaleIPs) > 0 {
							return
						}
					}
				}
			}
		}

		if _, err := e.Connect(profID, firstKey); err != nil {
			t.Fatal(err)
		}
		waitRunning()
		firstNodes := c.AllNodes()
		if len(firstNodes) != 1 {
			t.Fatalf("expected 1 registered node after first key, got %d", len(firstNodes))
		}

		// Rotate required PreAuthKey on control plane and force reconnect with
		// tailscaled.state already present; a fresh node key must register.
		if _, err := e.Disconnect(profID); err != nil {
			t.Fatal(err)
		}
		c.RequireAuthKey = secondKey
		if _, err := e.Connect(profID, secondKey); err != nil {
			t.Fatal(err)
		}
		waitRunning()
		secondNodes := c.AllNodes()
		if len(secondNodes) < 2 {
			t.Fatalf("expected forced PreAuthKey reconnect to register a new node key, got %d nodes", len(secondNodes))
		}
	})

	t.Run("NeedsMachineAuthStaysStartingWithDiagnostic", func(t *testing.T) {
		const key = "tskey-auth-machine-auth-12345"
		c := &testcontrol.Server{DERPMap: dm, RequireAuthKey: key, RequireMachineAuth: true, Logf: logger.Discard}
		c.HTTPTestServer = httptest.NewServer(c)
		t.Cleanup(c.HTTPTestServer.Close)

		e, profID := setupEngine(t, c.HTTPTestServer.URL)
		events, unsub := e.Hub.Subscribe()
		defer unsub()

		if _, err := e.Connect(profID, key); err != nil {
			t.Fatal(err)
		}

		deadline := time.After(15 * time.Second)
		for {
			select {
			case <-deadline:
				t.Fatalf("timed out waiting for machine auth notice; current=%+v", e.Status())
			case ev := <-events:
				if st, ok := ev.Data.(model.NodeStatus); ok {
					if st.State == model.NeedsLogin && st.LoginURL == "" {
						t.Fatalf("emitted needs_login with empty loginUrl under NeedsMachineAuth: %+v", st)
					}
					if st.State == model.Starting && strings.Contains(strings.ToLower(st.LastError), "machine authorization") {
						return
					}
				}
			}
		}
	})

	t.Run("InteractiveLoginEmitsClickableLoginURL", func(t *testing.T) {
		c := &testcontrol.Server{DERPMap: dm, RequireAuth: true, Logf: logger.Discard}
		c.HTTPTestServer = httptest.NewServer(c)
		t.Cleanup(c.HTTPTestServer.Close)

		e, profID := setupEngine(t, c.HTTPTestServer.URL)
		events, unsub := e.Hub.Subscribe()
		defer unsub()

		if _, err := e.Connect(profID, ""); err != nil {
			t.Fatal(err)
		}

		deadline := time.After(15 * time.Second)
		var gotLoginEvent string
		for {
			select {
			case <-deadline:
				t.Fatalf("timed out waiting for interactive login URL; current=%+v", e.Status())
			case ev := <-events:
				switch v := ev.Data.(type) {
				case model.LoginEvent:
					gotLoginEvent = v.URL
				case model.NodeStatus:
					if v.State == model.NeedsLogin && v.LoginURL == "" {
						t.Fatalf("emitted needs_login with empty loginUrl: %+v", v)
					}
					if v.State == model.NeedsLogin && v.LoginURL != "" && gotLoginEvent != "" {
						if !strings.HasPrefix(v.LoginURL, c.HTTPTestServer.URL+"/auth/") {
							t.Fatalf("unexpected loginUrl: %q", v.LoginURL)
						}
						return
					}
				}
			}
		}
	})
}
