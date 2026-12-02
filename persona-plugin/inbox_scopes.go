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
	inboxScopeContributionID = "agents"
	inboxScopesMax           = 64
	inboxScopeChannelsMax    = 256
	inboxScopeIDMaxBytes     = 128
	inboxScopeNameMaxChars   = 80
	inboxScopeRouterWait     = 1200 * time.Millisecond
)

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

func (x *app) inboxScopesList(ctx context.Context, _ wire.InboxScopeListParams) (wire.InboxScopeListResult, error) {
	scopes := make([]wire.InboxScope, 0)
	seen := map[string]bool{}
	add := func(it wire.InboxScope) {
		if len(scopes) >= inboxScopesMax || !validScopeID(it.ID) || seen[it.ID] {
			return
		}
		it.Name = clipRunes(it.Name, inboxScopeNameMaxChars)
		if it.Name == "" {
			it.Name = it.ID
		}
		if it.Session != nil && (it.Session.MachineID == "" || it.Session.SessionID == "") {
			it.Session = nil
		}
		seen[it.ID] = true
		scopes = append(scopes, it)
	}

	// 1. Router-provided interactive agent scopes (from routing rules and watches) when supported.
	if rt := x.router(); rt != nil && rt.hasFeature(featureInboxScopes) {
		if rScopes, err := rt.listScopes(ctx, inboxScopeRouterWait); err == nil {
			for _, rs := range rScopes {
				item := wire.InboxScope{ID: rs.ID, Name: rs.Name}
				if rs.Session != nil && rs.Session.MachineID != "" && rs.Session.SessionID != "" {
					item.Session = &wire.InboxScopeSession{MachineID: rs.Session.MachineID, SessionID: rs.Session.SessionID}
				}
				add(item)
			}
		}
	}

	// 2. Configured agent targets (with their exact Persona session coordinates).
	set := x.settings()
	for _, a := range set.agents {
		id := sanitizeScopeID("agent:", a.Name)
		var sess *wire.InboxScopeSession
		if a.MachineID != "" && a.SessionID != "" {
			sess = &wire.InboxScopeSession{MachineID: a.MachineID, SessionID: a.SessionID}
		}
		add(wire.InboxScope{ID: id, Name: a.Name, Session: sess})
	}

	// 3. Configured launchers (attach latest launched session if one exists in store).
	st := x.store()
	for _, l := range set.launchers {
		id := sanitizeScopeID("launch:", l.Name)
		var sess *wire.InboxScopeSession
		if st != nil {
			for _, rec := range st.all() {
				if rec.Tag == tagLaunch && rec.Target == l.Name && rec.Run.MachineID != "" && rec.Run.SessionID != "" {
					sess = &wire.InboxScopeSession{MachineID: rec.Run.MachineID, SessionID: rec.Run.SessionID}
				}
			}
		}
		add(wire.InboxScope{ID: id, Name: l.Name, Session: sess})
	}

	return wire.InboxScopeListResult{Scopes: scopes}, nil
}

func (x *app) inboxScopeChannels(ctx context.Context, p wire.InboxScopeChannelsParams) (wire.InboxScopeChannelsResult, error) {
	if !validScopeID(p.Scope) {
		return wire.InboxScopeChannelsResult{}, &ext.Error{Code: "not_found", Message: "unknown inbox scope"}
	}

	channels := make([]wire.InboxScopeChannel, 0)
	seen := map[string]bool{}
	add := func(ch wire.InboxScopeChannel) {
		if len(channels) >= inboxScopeChannelsMax || ch.Source == "" {
			return
		}
		if len(ch.ID) > channelIDMaxBytes {
			return
		}
		key := ch.Source + "\x00" + ch.ID
		if seen[key] {
			return
		}
		seen[key] = true
		channels = append(channels, ch)
	}

	knownScope := false

	// 1. Router-side inbound channels (from Binding rules and live watches).
	if rt := x.router(); rt != nil && rt.hasFeature(featureInboxScopes) {
		rChans, err := rt.scopeChannels(ctx, p.Scope, inboxScopeRouterWait)
		if err == nil {
			knownScope = true
			for _, rc := range rChans {
				src := rc.Source
				if src == "" {
					src = connectorID
				}
				add(wire.InboxScopeChannel{Source: src, ID: rc.ID})
			}
		}
	}

	// 2. Local extension settings (agent_targets / launchers) and routes.
	set := x.settings()
	var wantAction, wantTarget string
	if strings.HasPrefix(p.Scope, "agent:") {
		name := strings.TrimPrefix(p.Scope, "agent:")
		for _, a := range set.agents {
			if sanitizeScopeID("agent:", a.Name) == p.Scope || a.Name == name {
				knownScope = true
				wantAction, wantTarget = tagAgent, a.Name
				break
			}
		}
	} else if strings.HasPrefix(p.Scope, "launch:") {
		name := strings.TrimPrefix(p.Scope, "launch:")
		for _, l := range set.launchers {
			if sanitizeScopeID("launch:", l.Name) == p.Scope || l.Name == name {
				knownScope = true
				wantAction, wantTarget = tagLaunch, l.Name
				break
			}
		}
	}

	if !knownScope {
		return wire.InboxScopeChannelsResult{}, &ext.Error{Code: "not_found", Message: "unknown inbox scope"}
	}

	st := x.store()
	var places []placeRec
	if st != nil {
		places = st.placesAll()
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
						add(wire.InboxScopeChannel{Source: connectorID, ID: id})
					}
				}
			}
		}
	}

	return wire.InboxScopeChannelsResult{Channels: channels}, nil
}

// collectChannelsForRoute turns one extension route rule into protocol channel entries.
// Specific channel/account/conv conditions emit exact channel ids; broader rules match known places
// and emit a whole-source entry (omitted id) when the rule can match unseen conversations of this connector.
func collectChannelsForRoute(r routeRule, places []placeRec, add func(wire.InboxScopeChannel)) {
	var channels, accounts, convs []string
	hasNeg := false
	for _, c := range r.Conds {
		if c.Not {
			hasNeg = true
			continue
		}
		switch c.Key {
		case condChannel:
			channels = c.Values
		case condAccount:
			accounts = c.Values
		case condConv:
			convs = c.Values
		}
	}
	if len(convs) > 0 && !hasNeg {
		// Exact conversation ids specified in the route rule.
		if len(channels) > 0 {
			accs := accounts
			if len(accs) == 0 {
				accs = []string{"default"}
			}
			for _, ch := range channels {
				for _, acc := range accs {
					for _, cv := range convs {
						if id := channelIDOf(ch, acc, cv); id != "" {
							add(wire.InboxScopeChannel{Source: connectorID, ID: id})
						}
					}
				}
			}
		}
		// Also match against any known places with those conversation ids (in case channel/account differs from default).
		for _, pl := range places {
			if !slices.Contains(convs, pl.ConvID) {
				continue
			}
			if len(channels) > 0 && !slices.Contains(channels, pl.Channel) {
				continue
			}
			if len(accounts) > 0 && !slices.Contains(accounts, pl.Account) {
				continue
			}
			if id := channelIDOf(pl.Channel, pl.Account, pl.ConvID); id != "" {
				add(wire.InboxScopeChannel{Source: connectorID, ID: id})
			}
		}
		return
	}
	// Broad rule (no specific conv): emit whole-source entry for this connector so matching items are included.
	add(wire.InboxScopeChannel{Source: connectorID})
}
