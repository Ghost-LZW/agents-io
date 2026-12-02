package main

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/nwverse/persona/sdk/go/wire"
)

func TestManifestDeclaresInboxScopes(t *testing.T) {
	var m struct {
		Contributes struct {
			InboxScopes []wire.InboxScopeItem `json:"inbox_scopes"`
		} `json:"contributes"`
	}
	if err := json.Unmarshal(sourceManifest, &m); err != nil {
		t.Fatal(err)
	}
	if len(m.Contributes.InboxScopes) != 1 {
		t.Fatalf("inbox_scopes = %+v", m.Contributes.InboxScopes)
	}
	s := m.Contributes.InboxScopes[0]
	if s.ID != inboxScopeContributionID || s.Name != "Agents" {
		t.Errorf("inbox_scope = %+v, want {id:agents name:Agents}", s)
	}
}

func TestInboxScopesListAndChannels(t *testing.T) {
	fr := newFakeRouter(t)
	r := startRig(t, fr, newFakeHub(t),
		withConfig(agentTargetsKey, []string{
			"reviewer = mac-1/s-rev",
			"ops = mac-2/s-ops",
		}),
		withConfig(routesKey, []string{
			"rev-room: channel=demo-chat account=default conv=oc_release -> agent:reviewer",
			"ops-all: kind=group -> agent:ops",
		}),
	)

	// 1. inbox_scope.list via JSON-RPC protocol (dispatched through ext.Program.InboxScopes).
	var listRes wire.InboxScopeListResult
	if err := r.h.Call("inbox_scope.list", wire.InboxScopeListParams{Contribution: inboxScopeContributionID}, &listRes); err != nil {
		t.Fatalf("inbox_scope.list: %v", err)
	}
	if len(listRes.Scopes) != 2 {
		t.Fatalf("scopes = %+v, want 2", listRes.Scopes)
	}
	if listRes.Scopes[0].ID != "agent:reviewer" || listRes.Scopes[0].Name != "reviewer" {
		t.Errorf("scope[0] = %+v", listRes.Scopes[0])
	}
	if listRes.Scopes[0].Session == nil || listRes.Scopes[0].Session.MachineID != "mac-1" || listRes.Scopes[0].Session.SessionID != "s-rev" {
		t.Errorf("scope[0].session = %+v", listRes.Scopes[0].Session)
	}
	for _, sc := range listRes.Scopes {
		if strings.Contains(sc.ID, "/") {
			t.Errorf("scope id %q must not contain '/'", sc.ID)
		}
	}

	// 2. inbox_scope.channels for specific route -> exact channel id matching thing.channel.id.
	var revCh wire.InboxScopeChannelsResult
	if err := r.h.Call("inbox_scope.channels", wire.InboxScopeChannelsParams{Contribution: inboxScopeContributionID, Scope: "agent:reviewer"}, &revCh); err != nil {
		t.Fatalf("inbox_scope.channels(reviewer): %v", err)
	}
	if len(revCh.Channels) != 1 || revCh.Channels[0].Source != connectorID || revCh.Channels[0].ID != "demo-chat:default:oc_release" {
		t.Errorf("reviewer channels = %+v", revCh.Channels)
	}

	// 3. inbox_scope.channels for broad route -> whole-source entry with omitted id.
	var opsCh wire.InboxScopeChannelsResult
	if err := r.h.Call("inbox_scope.channels", wire.InboxScopeChannelsParams{Contribution: inboxScopeContributionID, Scope: "agent:ops"}, &opsCh); err != nil {
		t.Fatalf("inbox_scope.channels(ops): %v", err)
	}
	if len(opsCh.Channels) != 1 || opsCh.Channels[0].Source != connectorID || opsCh.Channels[0].ID != "" {
		t.Errorf("ops channels = %+v, want whole-source entry", opsCh.Channels)
	}

	// 4. Unknown scope returns structured error code not_found.
	var dummy wire.InboxScopeChannelsResult
	err := r.h.Call("inbox_scope.channels", wire.InboxScopeChannelsParams{Contribution: inboxScopeContributionID, Scope: "agent:unknown"}, &dummy)
	if _, code, _ := saidOf(err); code != "not_found" {
		t.Errorf("unknown scope error code = %q (err=%v), want not_found", code, err)
	}

	// 5. Unknown contribution returns SDK wire.ErrorCodeNoContribution.
	err = r.h.Call("inbox_scope.list", wire.InboxScopeListParams{Contribution: "missing"}, &listRes)
	if _, code, _ := saidOf(err); code != wire.ErrorCodeNoContribution {
		t.Errorf("unknown contribution error code = %q (err=%v), want %q", code, err, wire.ErrorCodeNoContribution)
	}

	// 6. Unknown method returns SDK wire.ErrorCodeUnknownMethod.
	err = r.h.Call("inbox_scope.items", wire.InboxScopeListParams{Contribution: inboxScopeContributionID}, &listRes)
	if _, code, _ := saidOf(err); code != wire.ErrorCodeUnknownMethod {
		t.Errorf("unknown method error code = %q (err=%v), want %q", code, err, wire.ErrorCodeUnknownMethod)
	}
}

func TestInboxScopesBackwardCompatWithoutExtensionPoint(t *testing.T) {
	fr := newFakeRouter(t)
	// Older hosts do not advertise inbox_scopes in initialize.hub.extension_points.
	r := startRig(t, fr, newFakeHub(t),
		withInit(func(p *wire.InitializeParams) {
			p.Hub.ExtensionPoints = nil
		}),
	)
	var st wire.ConnectorStatus
	if err := r.h.Call("connector.status", wire.ConnectorParams{Contribution: connectorID}, &st); err != nil {
		t.Fatalf("connector.status on older host without inbox_scopes extension point: %v", err)
	}
}
