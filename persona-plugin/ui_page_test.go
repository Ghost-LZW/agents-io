package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/nwverse/persona/sdk/go/ext"
	"github.com/nwverse/persona/sdk/go/wire"
)

func TestManifestDeclaresReadOnlyNavPage(t *testing.T) {
	var m struct {
		Contributes struct {
			UI []struct {
				ID        string `json:"id"`
				Title     string `json:"title"`
				Placement string `json:"placement"`
				Icon      string `json:"icon"`
			} `json:"ui"`
		} `json:"contributes"`
	}
	if err := json.Unmarshal(sourceManifest, &m); err != nil {
		t.Fatal(err)
	}
	if len(m.Contributes.UI) != 1 {
		t.Fatalf("ui contributions = %+v, want 1", m.Contributes.UI)
	}
	u := m.Contributes.UI[0]
	if u.ID != uiOverviewID || u.Placement != "nav_page" || u.Title == "" || u.Icon == "" {
		t.Errorf("ui contribution = %+v", u)
	}
}

func TestUIOverviewRendersAllFourReadOnlyTabsWithoutSecrets(t *testing.T) {
	fr := newFakeRouter(t)
	r := startRig(t, fr, newFakeHub(t),
		withConfig(agentTargetsKey, []string{
			"reviewer = mac-1/s-rev",
		}),
		withConfig(routesKey, []string{
			"rev-room: channel=demo-chat account=default conv=oc_release -> agent:reviewer",
		}),
	)

	// Seed router overview snapshot with agents, bindings, watches, backend keys, and external clients.
	r.x.overviewMu.Lock()
	r.x.overviewCache = routerOverviewCache{
		hasSnapshot: true,
		updatedAt:   time.Now(),
		data: routerOverview{
			Agents: []routerOverviewAgent{
				{
					Scope: routerScope{ID: "agent:reviewer", Name: "reviewer", Agent: "reviewer"},
					Channels: []routerScopeChannel{
						{Source: connectorID, ID: "lark-bot:default:oc_pr"},
						{Source: connectorID, Provider: "gh-notifs"},
					},
				},
			},
			Bindings: routerBindingsState{
				Config: &routerBindingTable{
					Version: "1",
					Bindings: []routerBinding{
						{
							ID:      "b-pr",
							Match:   routerBindingMatch{Channel: "lark-bot", Conversation: "oc_pr"},
							On:      "dispatch",
							Agent:   "reviewer",
							Session: "main",
						},
					},
				},
			},
			Watches: []routerWatch{
				{
					ID:     "w-otp",
					Source: routerWatchSource{Channel: "mail", Account: "work"},
					Target: struct {
						SessionKey string `json:"sessionKey"`
					}{SessionKey: "reviewer:main"},
					Mode:      "trigger",
					Once:      true,
					ExpiresAt: time.Now().Add(5 * time.Minute).UnixMilli(),
					Note:      "Wait for OTP email",
				},
			},
			Backends: []routerOverviewBackend{
				{
					ID:         "persona",
					Configured: true,
					Note:       "Main Persona bridge",
					Keys: []routerOverviewBackendKey{
						{ID: "key_rw_01", Level: "readwrite", Connections: 1, CreatedAt: 1700000000000},
						{ID: "key_ro_02", Level: "read", Connections: 0, CreatedAt: 1700000000000},
					},
				},
			},
			ExternalClients: []routerOverviewExternalClient{
				{Module: "external-mcp", ID: "ci-bot", Level: "external-mcp", Connections: 2},
			},
		},
	}
	r.x.overviewMu.Unlock()

	checkNoSecretsOrEdits := func(t *testing.T, v *wire.View) string {
		t.Helper()
		raw, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		s := string(raw)
		for _, forbidden := range []string{fakeKey, fakeHubToken, "aiob_", `"type":"field"`} {
			if strings.Contains(s, forbidden) {
				t.Errorf("rendered view must not contain %q: %s", forbidden, s)
			}
		}
		return s
	}

	// 1. Default tab: channels (入站渠道).
	var view wire.View
	if err := r.h.Call("ui.render", wire.UIParams{Contribution: uiOverviewID, Placement: "nav_page", UIVersion: 4}, &view); err != nil {
		t.Fatalf("ui.render(channels): %v", err)
	}
	s := checkNoSecretsOrEdits(t, &view)
	for _, want := range []string{"reviewer", "mac-1/s-rev", "lark-bot:default:oc_pr", "provider=gh-notifs", "demo-chat:default:oc_release"} {
		if !strings.Contains(s, want) {
			t.Errorf("channels tab missing %q: %s", want, s)
		}
	}

	// 2. Switch to bindings tab via ui.action.
	var actRes wire.ActionResult
	if err := r.h.Call("ui.action", wire.UIParams{
		Contribution: uiOverviewID,
		Placement:    "nav_page",
		UIVersion:    4,
		State:        view.State,
		Action:       uiActionTab,
		Values:       map[string]string{"tab": uiTabBindings},
	}, &actRes); err != nil {
		t.Fatalf("ui.action(bindings): %v", err)
	}
	if actRes.View == nil {
		t.Fatalf("expected view on tab switch")
	}
	s = checkNoSecretsOrEdits(t, actRes.View)
	for _, want := range []string{"b-pr", "dispatch → reviewer:main", "rev-room"} {
		if !strings.Contains(s, want) {
			t.Errorf("bindings tab missing %q: %s", want, s)
		}
	}

	// 3. Render watches tab directly via encoded state.
	var watchView wire.View
	if err := r.h.Call("ui.render", wire.UIParams{
		Contribution: uiOverviewID,
		Placement:    "nav_page",
		UIVersion:    4,
		State:        ext.EncodeState(uiOverviewState{Tab: uiTabWatches}),
	}, &watchView); err != nil {
		t.Fatalf("ui.render(watches): %v", err)
	}
	s = checkNoSecretsOrEdits(t, &watchView)
	for _, want := range []string{"w-otp", "reviewer:main", "Wait for OTP email"} {
		if !strings.Contains(s, want) {
			t.Errorf("watches tab missing %q: %s", want, s)
		}
	}

	// 4. Render keys tab: shows id, level, connection counts, NEVER key material.
	var keysView wire.View
	if err := r.h.Call("ui.render", wire.UIParams{
		Contribution: uiOverviewID,
		Placement:    "nav_page",
		UIVersion:    4,
		State:        ext.EncodeState(uiOverviewState{Tab: uiTabKeys}),
	}, &keysView); err != nil {
		t.Fatalf("ui.render(keys): %v", err)
	}
	s = checkNoSecretsOrEdits(t, &keysView)
	for _, want := range []string{"key_rw_01", "readwrite · 1 连接", "key_ro_02", "read · 0 连接", "ci-bot", "external-mcp · 2 连接"} {
		if !strings.Contains(s, want) {
			t.Errorf("keys tab missing %q: %s", want, s)
		}
	}
}
