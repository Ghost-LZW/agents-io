package main

import (
	"context"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/nwverse/persona/sdk/go/ext"
	"github.com/nwverse/persona/sdk/go/wire"
)

const (
	inboxScopeContributionID = "agentsio_agents"
	inboxScopesMax           = 64
	inboxScopeChannelsMax    = 256
	inboxScopeIDMaxBytes     = 128
	inboxScopeNameMaxChars   = 80
	inboxScopeRouterWait     = 1200 * time.Millisecond
)

// routerScopeCache holds the most recent successful router-side inbox scope snapshot.
// inbox_scope.list and inbox_scope.channels answer strictly from this cache and local config so
// they never block on live router round-trips within the host's 2-second deadline.
type routerScopeCache struct {
	scopes      []routerScope
	channels    map[string][]routerScopeChannel
	hasSnapshot bool
	lastErr     error
}

func (x *app) wakeScopes() {
	if x.scopeWakeCh == nil {
		return
	}
	select {
	case x.scopeWakeCh <- struct{}{}:
	default:
	}
}

func (x *app) scopeRefreshLoop(ctx context.Context) {
	defer x.bg.Done()
	every := x.tm.scopeRefresh
	if every <= 0 {
		every = 10 * time.Second
	}
	tick := time.NewTicker(every)
	defer tick.Stop()
	for {
		x.refreshRouterScopes(ctx)
		select {
		case <-ctx.Done():
			return
		case <-x.scopeWakeCh:
		case <-tick.C:
		}
	}
}

func (x *app) refreshRouterScopes(ctx context.Context) {
	rt := x.router()
	if rt == nil || !rt.hasFeature(featureInboxScopes) {
		return
	}
	reqCtx, cancel := context.WithTimeout(ctx, inboxScopeRouterWait)
	scopes, err := rt.listScopes(reqCtx, inboxScopeRouterWait)
	cancel()
	if err != nil {
		x.scopeMu.Lock()
		x.scopeCache.lastErr = err
		x.scopeMu.Unlock()
		return
	}
	chMap := make(map[string][]routerScopeChannel, len(scopes))
	for _, sc := range scopes {
		if ctx.Err() != nil {
			return
		}
		cCtx, cCancel := context.WithTimeout(ctx, inboxScopeRouterWait)
		chs, cErr := rt.scopeChannels(cCtx, sc.ID, inboxScopeRouterWait)
		cCancel()
		if cErr != nil {
			x.scopeMu.Lock()
			// Preserve previously cached channels for this scope if available while recording the error.
			if prev, ok := x.scopeCache.channels[sc.ID]; ok {
				chMap[sc.ID] = prev
			}
			x.scopeCache.lastErr = cErr
			x.scopeMu.Unlock()
			continue
		}
		chMap[sc.ID] = chs
	}
	x.scopeMu.Lock()
	x.scopeCache.scopes = scopes
	x.scopeCache.channels = chMap
	x.scopeCache.hasSnapshot = true
	x.scopeCache.lastErr = nil
	x.scopeMu.Unlock()
}

func (x *app) routerScopesSnapshot() routerScopeCache {
	x.scopeMu.RLock()
	defer x.scopeMu.RUnlock()
	return x.scopeCache
}

// validScopeID checks the protocol rules for an inbox scope id: 1–128 bytes, no control chars, no '/'.
func validScopeID(id string) bool {
	if len(id) == 0 || len(id) > inboxScopeIDMaxBytes || !utf8.ValidString(id) {
		return false
	}
	if strings.ContainsRune(id, '/') {
		return false
	}
	for _, r := range id {
		if unicode.IsControl(r) {
			return false
		}
	}
	return true
}

func sanitizeScopeID(prefix, raw string) string {
	clean := strings.Map(func(r rune) rune {
		if r == '/' || unicode.IsControl(r) {
			return '_'
		}
		return r
	}, strings.TrimSpace(raw))
	if clean == "" {
		return ""
	}
	id := prefix + clean
	if len(id) > inboxScopeIDMaxBytes {
		id = prefix + short(raw)
	}
	if !validScopeID(id) {
		return ""
	}
	return id
}

func (x *app) inboxScopesList(_ context.Context, _ wire.InboxScopeListParams) (wire.InboxScopeListResult, error) {
	snap := x.routerScopesSnapshot()
	if rt := x.router(); rt != nil && rt.hasFeature(featureInboxScopes) && !snap.hasSnapshot {
		return wire.InboxScopeListResult{}, &ext.Error{Code: "unavailable", Message: "router inbox scopes are not yet available"}
	}

	scopes := make([]wire.InboxScope, 0)
	idxByID := map[string]int{}
	add := func(it wire.InboxScope) {
		rawID := it.ID.String()
		if !validScopeID(rawID) {
			return
		}
		it.Name = clipRunes(it.Name, inboxScopeNameMaxChars)
		if it.Name == "" {
			it.Name = rawID
		}
		if it.Session != nil && (it.Session.MachineID == "" || it.Session.SessionID == "") {
			it.Session = nil
		}
		if idx, exists := idxByID[rawID]; exists {
			// Merge session coordinates when router scopes and configured agent_targets share an id.
			if scopes[idx].Session == nil && it.Session != nil {
				scopes[idx].Session = it.Session
			}
			return
		}
		if len(scopes) >= inboxScopesMax {
			return
		}
		idxByID[rawID] = len(scopes)
		scopes = append(scopes, it)
	}

	// 1. Configured agent targets (with their exact Persona session coordinates).
	set := x.settings()
	for _, a := range set.agents {
		id := sanitizeScopeID("agent:", a.Name)
		var sess *wire.InboxScopeSession
		if a.MachineID != "" && a.SessionID != "" {
			sess = &wire.InboxScopeSession{
				MachineID: wire.InboxScopeMachineID(a.MachineID),
				SessionID: wire.InboxScopeSessionID(a.SessionID),
			}
		}
		add(wire.InboxScope{ID: wire.InboxScopeLocalID(id), Name: a.Name, Session: sess})
	}

	// 2. Configured launchers (attach latest launched session if one exists in store).
	st := x.store()
	for _, l := range set.launchers {
		id := sanitizeScopeID("launch:", l.Name)
		var sess *wire.InboxScopeSession
		if st != nil {
			for _, rec := range st.all() {
				if rec.Tag == tagLaunch && rec.Target == l.Name && rec.Run.MachineID != "" && rec.Run.SessionID != "" {
					sess = &wire.InboxScopeSession{
						MachineID: wire.InboxScopeMachineID(rec.Run.MachineID),
						SessionID: wire.InboxScopeSessionID(rec.Run.SessionID),
					}
				}
			}
		}
		add(wire.InboxScope{ID: wire.InboxScopeLocalID(id), Name: l.Name, Session: sess})
	}

	// 3. Cached router-provided interactive agent scopes (from routing rules and watches).
	if snap.hasSnapshot {
		for _, rs := range snap.scopes {
			item := wire.InboxScope{ID: wire.InboxScopeLocalID(rs.ID), Name: rs.Name}
			if rs.Session != nil && rs.Session.MachineID != "" && rs.Session.SessionID != "" {
				item.Session = &wire.InboxScopeSession{
					MachineID: wire.InboxScopeMachineID(rs.Session.MachineID),
					SessionID: wire.InboxScopeSessionID(rs.Session.SessionID),
				}
			}
			add(item)
		}
	}

	return wire.InboxScopeListResult{Scopes: scopes}, nil
}

func (x *app) inboxScopeChannels(_ context.Context, p wire.InboxScopeChannelsParams) (wire.InboxScopeChannelsResult, error) {
	scopeID := p.Scope.String()
	if !validScopeID(scopeID) {
		return wire.InboxScopeChannelsResult{}, &ext.Error{Code: "not_found", Message: "unknown inbox scope"}
	}

	channels := make([]wire.InboxScopeChannel, 0)
	seen := map[string]bool{}
	add := func(ch wire.InboxScopeChannel) {
		chID := ch.ID.String()
		if len(channels) >= inboxScopeChannelsMax || ch.Source == "" {
			return
		}
		if len(chID) > channelIDMaxBytes {
			return
		}
		key := ch.Source + "\x00" + chID
		if seen[key] {
			return
		}
		seen[key] = true
		channels = append(channels, ch)
	}

	st := x.store()
	var places []placeRec
	if st != nil {
		places = st.placesAll()
	}

	knownScope := false

	// 1. Cached router-side inbound channels (from Binding rules and live watches).
	snap := x.routerScopesSnapshot()
	if snap.hasSnapshot {
		if rChans, ok := snap.channels[scopeID]; ok {
			knownScope = true
			for _, rc := range rChans {
				expandRouterChannel(rc, places, add)
			}
		}
	}

	// 2. Local extension settings (agent_targets / launchers) and routes.
	set := x.settings()
	var wantAction, wantTarget string
	if strings.HasPrefix(scopeID, "agent:") {
		name := strings.TrimPrefix(scopeID, "agent:")
		for _, a := range set.agents {
			if sanitizeScopeID("agent:", a.Name) == scopeID || a.Name == name {
				knownScope = true
				wantAction, wantTarget = tagAgent, a.Name
				break
			}
		}
	} else if strings.HasPrefix(scopeID, "launch:") {
		name := strings.TrimPrefix(scopeID, "launch:")
		for _, l := range set.launchers {
			if sanitizeScopeID("launch:", l.Name) == scopeID || l.Name == name {
				knownScope = true
				wantAction, wantTarget = tagLaunch, l.Name
				break
			}
		}
	}

	if !knownScope {
		if rt := x.router(); rt != nil && rt.hasFeature(featureInboxScopes) && !snap.hasSnapshot {
			return wire.InboxScopeChannelsResult{}, &ext.Error{Code: "unavailable", Message: "router inbox scopes are not yet available"}
		}
		return wire.InboxScopeChannelsResult{}, &ext.Error{Code: "not_found", Message: "unknown inbox scope"}
	}

	if wantAction != "" {
		// Derive channels from extension routes pointing to this agent/launcher.
		for _, r := range set.routes {
			if r.Action != wantAction || r.Target != wantTarget {
				continue
			}
			collectChannelsForRoute(r, places, add)
		}
		// Include any conversation already observed routing to this target in journal.
		if st != nil {
			for _, rec := range st.all() {
				if rec.Tag == wantAction && rec.Target == wantTarget {
					if id := channelIDOf(rec.Channel, rec.Account, rec.ConvID); id != "" {
						add(wire.InboxScopeChannel{Source: connectorID, ID: wire.InboxScopeChannelID(id)})
					}
				}
			}
		}
	}

	return wire.InboxScopeChannelsResult{Channels: channels}, nil
}

// expandRouterChannel turns a router-supplied channel matcher into protocol channel entries using
// observed places so account-unspecified, provider, webhook, and narrowed bindings resolve accurately.
func expandRouterChannel(rc routerScopeChannel, places []placeRec, add func(wire.InboxScopeChannel)) {
	src := rc.Source
	if src == "" {
		src = connectorID
	}
	if rc.ID != "" {
		add(wire.InboxScopeChannel{Source: src, ID: wire.InboxScopeChannelID(rc.ID)})
		return
	}

	// Provider match: envelopes carry channel="provider", account=<provider>, conv=<raw>.
	if rc.Provider != "" && rc.Provider != "*" {
		matched := false
		for _, pl := range places {
			if pl.Channel != "provider" || pl.Account != rc.Provider {
				continue
			}
			if rc.Conversation != "" && !isConvKindToken(rc.Conversation) && pl.ConvID != rc.Conversation {
				continue
			}
			if id := channelIDOf(pl.Channel, pl.Account, pl.ConvID); id != "" {
				add(wire.InboxScopeChannel{Source: src, ID: wire.InboxScopeChannelID(id)})
				matched = true
			}
		}
		if !matched {
			if rc.Conversation != "" && !isConvKindToken(rc.Conversation) {
				if id := channelIDOf("provider", rc.Provider, rc.Conversation); id != "" {
					add(wire.InboxScopeChannel{Source: src, ID: wire.InboxScopeChannelID(id)})
					return
				}
			}
			add(wire.InboxScopeChannel{Source: src})
		}
		return
	}

	// Webhook match: binding matches when env.account == webhook || env.conversation.id == webhook.
	if rc.Webhook != "" && rc.Webhook != "*" {
		matched := false
		for _, pl := range places {
			if pl.Channel != "http-webhook" {
				continue
			}
			if pl.Account != rc.Webhook && pl.ConvID != rc.Webhook {
				continue
			}
			if rc.Account != "" && pl.Account != rc.Account {
				continue
			}
			if id := channelIDOf(pl.Channel, pl.Account, pl.ConvID); id != "" {
				add(wire.InboxScopeChannel{Source: src, ID: wire.InboxScopeChannelID(id)})
				matched = true
			}
		}
		if !matched {
			add(wire.InboxScopeChannel{Source: src})
		}
		return
	}

	convExact := rc.Conversation != "" && !isConvKindToken(rc.Conversation)
	convKind := rc.ConversationKind
	if convKind == "" && isConvKindToken(rc.Conversation) {
		convKind = rc.Conversation
	}
	hasFilter := (rc.Channel != "" && rc.Channel != "*") ||
		(rc.Account != "" && rc.Account != "*") ||
		convExact ||
		convKind != ""

	if !hasFilter {
		// Truly broad rule (matches everything from this connector).
		add(wire.InboxScopeChannel{Source: src})
		return
	}

	matched := false
	for _, pl := range places {
		if rc.Channel != "" && rc.Channel != "*" && pl.Channel != rc.Channel {
			continue
		}
		if rc.Account != "" && rc.Account != "*" && pl.Account != rc.Account {
			continue
		}
		if convExact && pl.ConvID != rc.Conversation {
			continue
		}
		if convKind != "" && !kindMatches(convKind, pl.Kind) {
			continue
		}
		if id := channelIDOf(pl.Channel, pl.Account, pl.ConvID); id != "" {
			add(wire.InboxScopeChannel{Source: src, ID: wire.InboxScopeChannelID(id)})
			matched = true
		}
	}

	// If channel + exact conversation was specified without account and no place has been observed yet,
	// emit the default-account id so first-sight default-account items still match.
	if !matched && rc.Channel != "" && rc.Channel != "*" && convExact {
		acc := rc.Account
		if acc == "" {
			acc = "default"
		}
		if id := channelIDOf(rc.Channel, acc, rc.Conversation); id != "" {
			add(wire.InboxScopeChannel{Source: src, ID: wire.InboxScopeChannelID(id)})
		}
	}
}

func isConvKindToken(s string) bool {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "dm", "direct", "group", "thread", "topic", "mail":
		return true
	}
	return false
}

func kindMatches(want, got string) bool {
	w := strings.ToLower(strings.TrimSpace(want))
	g := strings.ToLower(strings.TrimSpace(got))
	if w == g {
		return true
	}
	if (w == "dm" || w == "direct") && (g == "dm" || g == "direct") {
		return true
	}
	if (w == "thread" || w == "topic") && (g == "thread" || g == "topic") {
		return true
	}
	return false
}

// collectChannelsForRoute turns one extension route rule into protocol channel entries.
// Specific channel/account/conv conditions emit exact channel ids; narrowed channel/account/kind
// rules emit exact ids for matching observed places; only truly unfiltered rules emit a bare whole-source entry.
func collectChannelsForRoute(r routeRule, places []placeRec, add func(wire.InboxScopeChannel)) {
	var channels, accounts, convs, kinds []string
	var negChannels, negAccounts, negConvs, negKinds []string
	hasOtherFilter := false
	for _, c := range r.Conds {
		switch c.Key {
		case condChannel:
			if c.Not {
				negChannels = append(negChannels, c.Values...)
			} else {
				channels = append(channels, c.Values...)
			}
		case condAccount:
			if c.Not {
				negAccounts = append(negAccounts, c.Values...)
			} else {
				accounts = append(accounts, c.Values...)
			}
		case condConv:
			if c.Not {
				negConvs = append(negConvs, c.Values...)
			} else {
				convs = append(convs, c.Values...)
			}
		case condKind:
			if c.Not {
				negKinds = append(negKinds, c.Values...)
			} else {
				kinds = append(kinds, c.Values...)
			}
		default:
			hasOtherFilter = true
		}
	}

	hasPlaceFilter := len(channels) > 0 || len(accounts) > 0 || len(convs) > 0 || len(kinds) > 0 ||
		len(negChannels) > 0 || len(negAccounts) > 0 || len(negConvs) > 0 || len(negKinds) > 0

	if !hasPlaceFilter && !hasOtherFilter {
		// Unfiltered route truly matches everything from this connector.
		add(wire.InboxScopeChannel{Source: connectorID})
		return
	}

	if !hasPlaceFilter {
		// Only non-place filters (from/mentions/prefix): matches across any conversation of this connector.
		add(wire.InboxScopeChannel{Source: connectorID})
		return
	}

	// Exact conversation ids specified positively: emit synthetic ids when channel is known, plus any matching places.
	if len(convs) > 0 && len(negConvs) == 0 {
		if len(channels) > 0 && len(negChannels) == 0 {
			accs := accounts
			if len(accs) == 0 {
				accs = []string{"default"}
			}
			for _, ch := range channels {
				for _, acc := range accs {
					if slices.Contains(negAccounts, acc) {
						continue
					}
					for _, cv := range convs {
						if id := channelIDOf(ch, acc, cv); id != "" {
							add(wire.InboxScopeChannel{Source: connectorID, ID: wire.InboxScopeChannelID(id)})
						}
					}
				}
			}
		}
	}

	// Expand against observed places matching all positive and negative place conditions.
	for _, pl := range places {
		if len(channels) > 0 && !slices.Contains(channels, pl.Channel) {
			continue
		}
		if len(negChannels) > 0 && slices.Contains(negChannels, pl.Channel) {
			continue
		}
		if len(accounts) > 0 && !slices.Contains(accounts, pl.Account) {
			continue
		}
		if len(negAccounts) > 0 && slices.Contains(negAccounts, pl.Account) {
			continue
		}
		if len(convs) > 0 && !slices.Contains(convs, pl.ConvID) {
			continue
		}
		if len(negConvs) > 0 && slices.Contains(negConvs, pl.ConvID) {
			continue
		}
		if len(kinds) > 0 && !slices.ContainsFunc(kinds, func(k string) bool { return kindMatches(k, pl.Kind) }) {
			continue
		}
		if len(negKinds) > 0 && slices.ContainsFunc(negKinds, func(k string) bool { return kindMatches(k, pl.Kind) }) {
			continue
		}
		if id := channelIDOf(pl.Channel, pl.Account, pl.ConvID); id != "" {
			add(wire.InboxScopeChannel{Source: connectorID, ID: wire.InboxScopeChannelID(id)})
		}
	}
}
