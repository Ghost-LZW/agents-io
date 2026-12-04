package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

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
		t.Errorf("inbox_scope = %+v, want {id:%s name:Agents}", s, inboxScopeContributionID)
	}
}

func TestInboxScopesListAndChannels(t *testing.T) {
	fr := newFakeRouter(t)
	r := startRig(t, fr, newFakeHub(t),
		withConfig(agentTargetsKey, []string{
			"reviewer = mac-1/s-rev",
			"ops = mac-2/s-ops",
			"catchall = mac-3/s-all",
		}),
		withConfig(routesKey, []string{
			"rev-room: channel=demo-chat account=default conv=oc_release -> agent:reviewer",
			"ops-groups: kind=group -> agent:ops",
			"all-owner: from=owner -> agent:catchall",
		}),
	)

	// Record one group place and one dm place so narrowed kind=group route expands to exact group id only.
	now := time.Now()
	st := r.x.store()
	st.sawPlace(itemRec{Route: &replyRoute{Channel: "demo-chat", Account: "work", ConversationID: "oc_grp1"}, ConvKind: "group", ReceivedAt: now})
	st.sawPlace(itemRec{Route: &replyRoute{Channel: "demo-chat", Account: "work", ConversationID: "oc_dm1"}, ConvKind: "dm", ReceivedAt: now})

	// 1. inbox_scope.list via JSON-RPC protocol (dispatched through ext.Program.InboxScopes).
	var listRes wire.InboxScopeListResult
	if err := r.h.Call("inbox_scope.list", wire.InboxScopeListParams{Contribution: inboxScopeContributionID}, &listRes); err != nil {
		t.Fatalf("inbox_scope.list: %v", err)
	}
	if len(listRes.Scopes) != 3 {
		t.Fatalf("scopes = %+v, want 3", listRes.Scopes)
	}
	if listRes.Scopes[0].ID != "agent:reviewer" || listRes.Scopes[0].Name != "reviewer" {
		t.Errorf("scope[0] = %+v", listRes.Scopes[0])
	}
	if listRes.Scopes[0].Session == nil || listRes.Scopes[0].Session.MachineID != "mac-1" || listRes.Scopes[0].Session.SessionID != "s-rev" {
		t.Errorf("scope[0].session = %+v", listRes.Scopes[0].Session)
	}
	for _, sc := range listRes.Scopes {
		if strings.Contains(sc.ID.String(), "/") {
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

	// 3. inbox_scope.channels for narrowed kind=group route -> exact matching group place id (NOT bare whole-source!).
	var opsCh wire.InboxScopeChannelsResult
	if err := r.h.Call("inbox_scope.channels", wire.InboxScopeChannelsParams{Contribution: inboxScopeContributionID, Scope: "agent:ops"}, &opsCh); err != nil {
		t.Fatalf("inbox_scope.channels(ops): %v", err)
	}
	if len(opsCh.Channels) != 1 || opsCh.Channels[0].Source != connectorID || opsCh.Channels[0].ID != "demo-chat:work:oc_grp1" {
		t.Errorf("ops channels = %+v, want exact group place id", opsCh.Channels)
	}

	// 4. Truly unfiltered-by-place route -> whole-source entry with omitted id.
	var allCh wire.InboxScopeChannelsResult
	if err := r.h.Call("inbox_scope.channels", wire.InboxScopeChannelsParams{Contribution: inboxScopeContributionID, Scope: "agent:catchall"}, &allCh); err != nil {
		t.Fatalf("inbox_scope.channels(catchall): %v", err)
	}
	if len(allCh.Channels) != 1 || allCh.Channels[0].Source != connectorID || allCh.Channels[0].ID != "" {
		t.Errorf("catchall channels = %+v, want whole-source entry", allCh.Channels)
	}

	// 5. Unknown scope returns structured error code not_found.
	var dummy wire.InboxScopeChannelsResult
	err := r.h.Call("inbox_scope.channels", wire.InboxScopeChannelsParams{Contribution: inboxScopeContributionID, Scope: "agent:unknown"}, &dummy)
	if _, code, _ := saidOf(err); code != "not_found" {
		t.Errorf("unknown scope error code = %q (err=%v), want not_found", code, err)
	}

	// 6. Unknown contribution returns SDK wire.ErrorCodeNoContribution.
	err = r.h.Call("inbox_scope.list", wire.InboxScopeListParams{Contribution: "missing"}, &listRes)
	if _, code, _ := saidOf(err); code != wire.ErrorCodeNoContribution {
		t.Errorf("unknown contribution error code = %q (err=%v), want %q", code, err, wire.ErrorCodeNoContribution)
	}

	// 7. Unknown method returns SDK wire.ErrorCodeUnknownMethod.
	err = r.h.Call("inbox_scope.items", wire.InboxScopeListParams{Contribution: inboxScopeContributionID}, &listRes)
	if _, code, _ := saidOf(err); code != wire.ErrorCodeUnknownMethod {
		t.Errorf("unknown method error code = %q (err=%v), want %q", code, err, wire.ErrorCodeUnknownMethod)
	}
}

func TestInboxScopesRouterCacheMergeAndExpansion(t *testing.T) {
	fr := newFakeRouter(t)
	r := startRig(t, fr, newFakeHub(t),
		withConfig(agentTargetsKey, []string{
			"reviewer = mac-1/s-rev",
		}),
	)
	r.waitState(wire.ConnectorStateOk)
	now := time.Now()
	st := r.x.store()
	st.sawPlace(itemRec{Route: &replyRoute{Channel: "lark-bot", Account: "work", ConversationID: "oc_team"}, ConvKind: "group", ReceivedAt: now})
	st.sawPlace(itemRec{Route: &replyRoute{Channel: "lark-bot", Account: "personal", ConversationID: "oc_team"}, ConvKind: "group", ReceivedAt: now})
	st.sawPlace(itemRec{Route: &replyRoute{Channel: "provider", Account: "linear", ConversationID: "issue-42"}, ConvKind: "other", ReceivedAt: now})
	st.sawPlace(itemRec{Route: &replyRoute{Channel: "http-webhook", Account: "github-pr", ConversationID: "repo-1"}, ConvKind: "other", ReceivedAt: now})

	// Seed cached router snapshot (router sends agent:reviewer without session + provider/webhook/no-account matchers).
	r.x.scopeMu.Lock()
	r.x.scopeCache = routerScopeCache{
		hasSnapshot: true,
		scopes: []routerScope{
			{ID: "agent:reviewer", Name: "reviewer", Agent: "reviewer"},
			{ID: "agent:triage", Name: "triage", Agent: "triage"},
		},
		channels: map[string][]routerScopeChannel{
			"agent:reviewer": {
				{Source: connectorID, Channel: "lark-bot", Conversation: "oc_team"},
				{Source: connectorID, Provider: "linear"},
				{Source: connectorID, Webhook: "github-pr"},
			},
			"agent:triage": {
				{Source: connectorID, Provider: "unseen-provider"},
			},
		},
	}
	r.x.scopeMu.Unlock()

	// 1. Scope ID collision preserves configured agent_target session while including router-only scopes.
	var listRes wire.InboxScopeListResult
	if err := r.h.Call("inbox_scope.list", wire.InboxScopeListParams{Contribution: inboxScopeContributionID}, &listRes); err != nil {
		t.Fatalf("inbox_scope.list: %v", err)
	}
	if len(listRes.Scopes) != 2 {
		t.Fatalf("scopes = %+v, want 2", listRes.Scopes)
	}
	if listRes.Scopes[0].ID != "agent:reviewer" || listRes.Scopes[0].Session == nil || listRes.Scopes[0].Session.SessionID != "s-rev" {
		t.Errorf("merged reviewer scope lost session: %+v", listRes.Scopes[0])
	}
	if listRes.Scopes[1].ID != "agent:triage" {
		t.Errorf("expected router-only scope agent:triage, got %+v", listRes.Scopes[1])
	}

	// 2. Multi-account, provider, and webhook matchers expand against real places instead of defaulting to "default" or guessing ids.
	var revCh wire.InboxScopeChannelsResult
	if err := r.h.Call("inbox_scope.channels", wire.InboxScopeChannelsParams{Contribution: inboxScopeContributionID, Scope: "agent:reviewer"}, &revCh); err != nil {
		t.Fatalf("inbox_scope.channels(reviewer): %v", err)
	}
	gotIDs := map[string]bool{}
	for _, ch := range revCh.Channels {
		gotIDs[ch.Source+"|"+ch.ID.String()] = true
	}
	for _, want := range []string{
		connectorID + "|lark-bot:work:oc_team",
		connectorID + "|lark-bot:personal:oc_team",
		connectorID + "|provider:linear:issue-42",
		connectorID + "|http-webhook:github-pr:repo-1",
	} {
		if !gotIDs[want] {
			t.Errorf("missing expanded channel %q in %+v", want, revCh.Channels)
		}
	}

	// 3. Unseen provider falls back to whole-source entry rather than bogus provider:<p>:<p>.
	var triCh wire.InboxScopeChannelsResult
	if err := r.h.Call("inbox_scope.channels", wire.InboxScopeChannelsParams{Contribution: inboxScopeContributionID, Scope: "agent:triage"}, &triCh); err != nil {
		t.Fatalf("inbox_scope.channels(triage): %v", err)
	}
	if len(triCh.Channels) != 1 || triCh.Channels[0].Source != connectorID || triCh.Channels[0].ID != "" {
		t.Errorf("unseen provider channels = %+v, want whole-source fallback", triCh.Channels)
	}

	// 4. When router advertises inbox.scopes and no cached snapshot exists, return unavailable (503) instead of 404.
	r.x.scopeMu.Lock()
	r.x.scopeCache = routerScopeCache{hasSnapshot: false}
	r.x.scopeMu.Unlock()
	r.x.router().mu.Lock()
	r.x.router().st.features = append(r.x.router().st.features, featureInboxScopes)
	r.x.router().mu.Unlock()

	err := r.h.Call("inbox_scope.list", wire.InboxScopeListParams{Contribution: inboxScopeContributionID}, &listRes)
	if _, code, _ := saidOf(err); code != "unavailable" {
		t.Errorf("list without router snapshot error code = %q (err=%v), want unavailable", code, err)
	}
	err = r.h.Call("inbox_scope.channels", wire.InboxScopeChannelsParams{Contribution: inboxScopeContributionID, Scope: "agent:triage"}, &triCh)
	if _, code, _ := saidOf(err); code != "unavailable" {
		t.Errorf("channels without router snapshot error code = %q (err=%v), want unavailable", code, err)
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
