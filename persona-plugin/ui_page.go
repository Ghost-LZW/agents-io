package main

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/nwverse/persona/sdk/go/ext"
	"github.com/nwverse/persona/sdk/go/wire"
)

const (
	uiOverviewID        = "overview"
	uiTabChannels       = "channels"
	uiTabBindings       = "bindings"
	uiTabWatches        = "watches"
	uiTabKeys           = "keys"
	uiActionTab         = "switch_tab"
	uiActionRefresh     = "refresh"
	uiOverviewRouterMax = 1500 * time.Millisecond
	uiMaxRowsPerSection = 64
)

type routerOverviewCache struct {
	data        routerOverview
	hasSnapshot bool
	updatedAt   time.Time
}

type uiOverviewState struct {
	Tab string `json:"tab,omitempty"`
}

func normalizeOverviewTab(tab string) string {
	switch tab {
	case uiTabChannels, uiTabBindings, uiTabWatches, uiTabKeys:
		return tab
	default:
		return uiTabChannels
	}
}

func (x *app) fetchOverviewSnapshot(ctx context.Context) (routerOverview, bool, bool) {
	rt := x.router()
	if rt != nil && rt.hasFeature(featureOverviewRead) {
		qCtx, cancel := context.WithTimeout(ctx, uiOverviewRouterMax)
		data, err := rt.readOverview(qCtx, uiOverviewRouterMax)
		cancel()
		if err == nil {
			x.overviewMu.Lock()
			x.overviewCache = routerOverviewCache{data: data, hasSnapshot: true, updatedAt: time.Now()}
			x.overviewMu.Unlock()
			return data, true, true
		}
	}
	x.overviewMu.RLock()
	cached := x.overviewCache
	x.overviewMu.RUnlock()
	if cached.hasSnapshot {
		return cached.data, true, false
	}
	return routerOverview{}, false, false
}

func (x *app) renderOverview(ctx context.Context, r *ext.UIRequest) (*wire.View, error) {
	var st uiOverviewState
	_ = r.DecodeState(&st)
	tab := normalizeOverviewTab(st.Tab)
	return x.buildOverviewView(ctx, tab), nil
}

func (x *app) actionOverview(ctx context.Context, r *ext.UIRequest) (*wire.ActionResult, error) {
	var st uiOverviewState
	_ = r.DecodeState(&st)
	tab := normalizeOverviewTab(st.Tab)
	switch r.Action {
	case uiActionTab:
		if next := r.Values["tab"]; next != "" {
			tab = normalizeOverviewTab(next)
		}
	case uiActionRefresh:
		x.wakeScopes()
	}
	return &wire.ActionResult{View: x.buildOverviewView(ctx, tab)}, nil
}

func (x *app) buildOverviewView(ctx context.Context, tab string) *wire.View {
	ov, hasRouterOverview, liveOverview := x.fetchOverviewSnapshot(ctx)
	status := x.statusNow()
	set := x.settings()
	st := x.store()
	var places []placeRec
	if st != nil {
		places = st.placesAll()
	}

	// Count summary metrics (read-only).
	agentRows := x.buildAgentChannelRows(ov, hasRouterOverview, places)
	routerRuleCount := 0
	if hasRouterOverview {
		if ov.Bindings.Config != nil {
			routerRuleCount += len(ov.Bindings.Config.Bindings)
		}
		if ov.Bindings.Host != nil {
			routerRuleCount += len(ov.Bindings.Host.Table.Bindings)
		}
	}
	totalRules := routerRuleCount + len(set.routes)
	watchCount := len(ov.Watches)
	keyCount := len(ov.ExternalClients)
	for _, b := range ov.Backends {
		keyCount += len(b.Keys)
	}

	connTone := "caution"
	connText := "未连接"
	if status.State == wire.ConnectorStateOk {
		connTone = "positive"
		connText = "已连接"
	} else if status.State == wire.ConnectorStateError {
		connTone = "danger"
		connText = "连接异常"
	}

	sections := []wire.Section{
		{
			Key: "summary",
			Items: []wire.Component{
				{
					Type: "stat_grid",
					Key:  "stats",
					Stats: []wire.Stat{
						{Label: "路由状态", Value: connText, Tone: connTone},
						{Label: "Agent", Value: strconv.Itoa(len(agentRows))},
						{Label: "规则", Value: strconv.Itoa(totalRules)},
						{Label: "Watch", Value: strconv.Itoa(watchCount)},
						{Label: "钥匙", Value: strconv.Itoa(keyCount)},
					},
				},
				{
					Type:  "segmented",
					Key:   "tab",
					Name:  "tab",
					Value: tab,
					Choices: []wire.Choice{
						{Value: uiTabChannels, Title: "入站渠道"},
						{Value: uiTabBindings, Title: "路由规则"},
						{Value: uiTabWatches, Title: "Watch"},
						{Value: uiTabKeys, Title: "钥匙"},
					},
					Action: &wire.Action{ID: uiActionTab},
				},
				{
					Type:   "button",
					Key:    "refresh",
					Title:  "刷新",
					Action: &wire.Action{ID: uiActionRefresh},
				},
			},
		},
	}

	if !hasRouterOverview && status.State == wire.ConnectorStateOk {
		sections = append(sections, wire.Section{
			Key: "overview-hint",
			Items: []wire.Component{
				{
					Type:  "text",
					Key:   "hint",
					Style: "secondary",
					Text:  "当前路由未开启只读总览（overview.read）；以下展示本扩展已配置与已缓存的信息。可在路由配置中为该后端开启 overview: true 查看完整绑定表、Watch 与钥匙元数据。",
				},
			},
		})
	} else if hasRouterOverview && !liveOverview {
		sections = append(sections, wire.Section{
			Key: "overview-stale",
			Items: []wire.Component{
				{
					Type:  "text",
					Key:   "stale",
					Style: "secondary",
					Text:  "当前显示最近一次成功拉取的只读快照。",
				},
			},
		})
	}

	switch tab {
	case uiTabChannels:
		sections = append(sections, buildChannelsSections(agentRows)...)
	case uiTabBindings:
		sections = append(sections, buildBindingsSections(ov, hasRouterOverview, set.routes)...)
	case uiTabWatches:
		sections = append(sections, buildWatchesSections(ov, hasRouterOverview)...)
	case uiTabKeys:
		sections = append(sections, buildKeysSections(ov, hasRouterOverview)...)
	}

	return &wire.View{
		Title:    "消息路由",
		Sections: sections,
		State:    ext.EncodeState(uiOverviewState{Tab: tab}),
	}
}

type uiAgentChannelRow struct {
	ID       string
	Name     string
	Session  string
	Channels []string
}

func (x *app) buildAgentChannelRows(ov routerOverview, hasOverview bool, places []placeRec) []uiAgentChannelRow {
	rows := make([]uiAgentChannelRow, 0)
	byID := map[string]int{}
	merge := func(id, name, session string, chs []string) {
		if id == "" {
			return
		}
		if idx, ok := byID[id]; ok {
			if rows[idx].Session == "" && session != "" {
				rows[idx].Session = session
			}
			for _, c := range chs {
				if c != "" && !containsStr(rows[idx].Channels, c) {
					rows[idx].Channels = append(rows[idx].Channels, c)
				}
			}
			return
		}
		if len(rows) >= uiMaxRowsPerSection {
			return
		}
		byID[id] = len(rows)
		dedup := make([]string, 0, len(chs))
		for _, c := range chs {
			if c != "" && !containsStr(dedup, c) {
				dedup = append(dedup, c)
			}
		}
		rows = append(rows, uiAgentChannelRow{ID: id, Name: name, Session: session, Channels: dedup})
	}

	// 1. Local configured agent_targets and launchers.
	set := x.settings()
	st := x.store()
	for _, a := range set.agents {
		id := sanitizeScopeID("agent:", a.Name)
		sess := ""
		if a.MachineID != "" && a.SessionID != "" {
			sess = a.MachineID + "/" + a.SessionID
		}
		var chs []string
		add := func(ch wire.InboxScopeChannel) {
			chs = append(chs, formatScopeChannelLabel(ch))
		}
		for _, r := range set.routes {
			if r.Action == tagAgent && r.Target == a.Name {
				collectChannelsForRoute(r, places, add)
			}
		}
		merge(id, a.Name, sess, chs)
	}
	for _, l := range set.launchers {
		id := sanitizeScopeID("launch:", l.Name)
		sess := ""
		if st != nil {
			for _, rec := range st.all() {
				if rec.Tag == tagLaunch && rec.Target == l.Name && rec.Run.MachineID != "" && rec.Run.SessionID != "" {
					sess = rec.Run.MachineID + "/" + rec.Run.SessionID
				}
			}
		}
		var chs []string
		add := func(ch wire.InboxScopeChannel) {
			chs = append(chs, formatScopeChannelLabel(ch))
		}
		for _, r := range set.routes {
			if r.Action == tagLaunch && r.Target == l.Name {
				collectChannelsForRoute(r, places, add)
			}
		}
		merge(id, l.Name, sess, chs)
	}

	// 2. Router overview agents (or fallback cached inbox scopes).
	if hasOverview {
		for _, ag := range ov.Agents {
			sess := ""
			if ag.Scope.Session != nil && ag.Scope.Session.MachineID != "" && ag.Scope.Session.SessionID != "" {
				sess = ag.Scope.Session.MachineID + "/" + ag.Scope.Session.SessionID
			}
			var chs []string
			for _, rc := range ag.Channels {
				chs = append(chs, formatRouterChannelLabel(rc))
			}
			merge(ag.Scope.ID, ag.Scope.Name, sess, chs)
		}
	} else {
		snap := x.routerScopesSnapshot()
		if snap.hasSnapshot {
			for _, sc := range snap.scopes {
				sess := ""
				if sc.Session != nil && sc.Session.MachineID != "" && sc.Session.SessionID != "" {
					sess = sc.Session.MachineID + "/" + sc.Session.SessionID
				}
				var chs []string
				for _, rc := range snap.channels[sc.ID] {
					chs = append(chs, formatRouterChannelLabel(rc))
				}
				merge(sc.ID, sc.Name, sess, chs)
			}
		}
	}

	return rows
}

func buildChannelsSections(rows []uiAgentChannelRow) []wire.Section {
	if len(rows) == 0 {
		return []wire.Section{
			{
				Key:   "channels-empty",
				Title: "Agent 入站渠道",
				Items: []wire.Component{
					{Type: "empty", Key: "empty-channels", Title: "暂无 Agent 入站渠道", Detail: "尚未配置路由规则、Agent 目标或 watch 订阅。"},
				},
			},
		}
	}
	items := make([]wire.Component, 0, len(rows))
	for _, r := range rows {
		subParts := make([]string, 0, 2)
		if r.Session != "" {
			subParts = append(subParts, "会话 "+r.Session)
		}
		if len(r.Channels) == 0 {
			subParts = append(subParts, "无绑定入站渠道")
		} else {
			subParts = append(subParts, clipRunes(strings.Join(r.Channels, " · "), 300))
		}
		items = append(items, wire.Component{
			Type:     "row",
			Key:      "agent:" + r.ID,
			Title:    clipRunes(r.Name, 80),
			Subtitle: strings.Join(subParts, " | "),
			Badge: &wire.Badge{
				Text: fmt.Sprintf("%d 渠道", len(r.Channels)),
				Tone: "neutral",
			},
		})
	}
	return []wire.Section{{Key: "channels", Title: "Agent 入站渠道（只读）", Items: items}}
}

func buildBindingsSections(ov routerOverview, hasOverview bool, localRoutes []routeRule) []wire.Section {
	sections := make([]wire.Section, 0, 3)

	if hasOverview {
		if ov.Bindings.Host != nil {
			hostItems := bindingComponents("host", ov.Bindings.Host.Table.Bindings)
			title := "宿主绑定表（只读）"
			if !ov.Bindings.Host.Active {
				title = "宿主绑定表（已暂停）"
			}
			if len(hostItems) > 0 {
				sections = append(sections, wire.Section{Key: "bindings-host", Title: title, Items: hostItems})
			}
		}
		if ov.Bindings.Config != nil && len(ov.Bindings.Config.Bindings) > 0 {
			sections = append(sections, wire.Section{
				Key:   "bindings-config",
				Title: "路由绑定表（只读）",
				Items: bindingComponents("cfg", ov.Bindings.Config.Bindings),
			})
		}
	}

	if len(localRoutes) > 0 {
		items := make([]wire.Component, 0, len(localRoutes))
		for i, r := range localRoutes {
			if i >= uiMaxRowsPerSection {
				break
			}
			action := r.Action
			if r.Target != "" {
				action += ":" + r.Target
			}
			items = append(items, wire.Component{
				Type:     "row",
				Key:      fmt.Sprintf("local-route-%d", i),
				Title:    clipRunes(r.Name, 80),
				Subtitle: clipRunes(formatLocalRouteConds(r), 240),
				Badge:    &wire.Badge{Text: clipRunes(action, 32), Tone: "neutral"},
			})
		}
		sections = append(sections, wire.Section{Key: "bindings-local", Title: "扩展本地分流规则（只读）", Items: items})
	}

	if len(sections) == 0 {
		sections = append(sections, wire.Section{
			Key:   "bindings-empty",
			Title: "路由与绑定表",
			Items: []wire.Component{
				{Type: "empty", Key: "empty-bindings", Title: "暂无路由或绑定规则", Detail: "当前没有可展示的绑定表或本地分流规则。"},
			},
		})
	}
	return sections
}

func bindingComponents(prefix string, bindings []routerBinding) []wire.Component {
	limit := len(bindings)
	if limit > uiMaxRowsPerSection {
		limit = uiMaxRowsPerSection
	}
	items := make([]wire.Component, 0, limit)
	for i := 0; i < limit; i++ {
		b := bindings[i]
		target := b.On
		if b.Agent != "" {
			target += " → " + b.Agent
			if b.Session != "" {
				target += ":" + b.Session
			}
		} else if b.To != "" {
			target += " → " + b.To
		}
		if b.Tag != "" {
			target += " [" + b.Tag + "]"
		}
		items = append(items, wire.Component{
			Type:     "row",
			Key:      fmt.Sprintf("%s-%d-%s", prefix, i, b.ID),
			Title:    clipRunes(b.ID, 80),
			Subtitle: clipRunes(formatRouterMatch(b.Match), 240),
			Badge:    &wire.Badge{Text: clipRunes(target, 48), Tone: "neutral"},
		})
	}
	return items
}

func buildWatchesSections(ov routerOverview, hasOverview bool) []wire.Section {
	if !hasOverview || len(ov.Watches) == 0 {
		detail := "当前没有生效中的短期订阅。"
		if !hasOverview {
			detail = "需在路由端开启 overview: true 后查看当前生效的 Watch 列表。"
		}
		return []wire.Section{
			{
				Key:   "watches-empty",
				Title: "Watch 订阅（只读）",
				Items: []wire.Component{
					{Type: "empty", Key: "empty-watches", Title: "暂无 Watch", Detail: detail},
				},
			},
		}
	}
	limit := len(ov.Watches)
	if limit > uiMaxRowsPerSection {
		limit = uiMaxRowsPerSection
	}
	items := make([]wire.Component, 0, limit)
	now := time.Now()
	for i := 0; i < limit; i++ {
		w := ov.Watches[i]
		parts := []string{
			"来源 " + formatWatchSource(w.Source),
			"目标 " + w.Target.SessionKey,
		}
		if w.ExpiresAt > 0 {
			rem := time.Until(time.UnixMilli(w.ExpiresAt)).Round(time.Second)
			if rem > 0 {
				parts = append(parts, "剩余 "+rem.String())
			} else if now.UnixMilli() >= w.ExpiresAt {
				parts = append(parts, "已过期")
			}
		}
		if w.Note != "" {
			parts = append(parts, w.Note)
		}
		badge := w.Mode
		if w.Once {
			badge += " · 一次"
		}
		items = append(items, wire.Component{
			Type:     "row",
			Key:      "watch:" + w.ID,
			Title:    clipRunes(w.ID, 80),
			Subtitle: clipRunes(strings.Join(parts, " | "), 280),
			Badge:    &wire.Badge{Text: clipRunes(badge, 32), Tone: "neutral"},
		})
	}
	return []wire.Section{{Key: "watches", Title: "Watch 订阅（只读）", Items: items}}
}

func buildKeysSections(ov routerOverview, hasOverview bool) []wire.Section {
	if !hasOverview {
		return []wire.Section{
			{
				Key:   "keys-empty",
				Title: "钥匙与连接（只读）",
				Items: []wire.Component{
					{
						Type:   "empty",
						Key:    "empty-keys",
						Title:  "暂无钥匙元数据",
						Detail: "需在路由端开启 overview: true 查看后端与外部客户端的钥匙编号、级别与连接数（不展示钥匙内容）。",
					},
				},
			},
		}
	}

	sections := make([]wire.Section, 0, 2)

	backendItems := make([]wire.Component, 0)
	for _, b := range ov.Backends {
		if len(b.Keys) == 0 {
			if len(backendItems) >= uiMaxRowsPerSection {
				break
			}
			backendItems = append(backendItems, wire.Component{
				Type:     "row",
				Key:      "backend-nokey:" + b.ID,
				Title:    clipRunes(b.ID, 80),
				Subtitle: "未签发钥匙",
				Badge:    &wire.Badge{Text: "0 连接", Tone: "neutral"},
			})
			continue
		}
		for _, k := range b.Keys {
			if len(backendItems) >= uiMaxRowsPerSection {
				break
			}
			tone := "neutral"
			if k.Connections > 0 {
				tone = "positive"
			}
			sub := fmt.Sprintf("后端 %s · 钥匙编号 %s · 级别 %s", b.ID, k.ID, k.Level)
			if b.Note != "" {
				sub += " · " + b.Note
			}
			backendItems = append(backendItems, wire.Component{
				Type:     "row",
				Key:      fmt.Sprintf("backend-key:%s:%s:%s", b.ID, k.Level, k.ID),
				Title:    clipRunes(b.ID+" ("+k.ID+")", 80),
				Subtitle: clipRunes(sub, 240),
				Badge:    &wire.Badge{Text: fmt.Sprintf("%s · %d 连接", k.Level, k.Connections), Tone: tone},
			})
		}
	}
	if len(backendItems) > 0 {
		sections = append(sections, wire.Section{
			Key:    "keys-backends",
			Title:  "后端钥匙（只读）",
			Footer: "仅展示钥匙编号、级别与连接数，不展示钥匙内容；签发/轮换/吊销请使用 aio CLI。",
			Items:  backendItems,
		})
	}

	if len(ov.ExternalClients) > 0 {
		limit := len(ov.ExternalClients)
		if limit > uiMaxRowsPerSection {
			limit = uiMaxRowsPerSection
		}
		extItems := make([]wire.Component, 0, limit)
		for i := 0; i < limit; i++ {
			c := ov.ExternalClients[i]
			tone := "neutral"
			if c.Connections > 0 {
				tone = "positive"
			}
			extItems = append(extItems, wire.Component{
				Type:     "row",
				Key:      fmt.Sprintf("ext-client:%s:%s", c.Module, c.ID),
				Title:    clipRunes(c.ID, 80),
				Subtitle: clipRunes(fmt.Sprintf("客户端 %s · 级别 %s", c.ID, c.Level), 200),
				Badge:    &wire.Badge{Text: fmt.Sprintf("%s · %d 连接", c.Level, c.Connections), Tone: tone},
			})
		}
		sections = append(sections, wire.Section{
			Key:   "keys-external",
			Title: "外部客户端钥匙（只读）",
			Items: extItems,
		})
	}

	if len(sections) == 0 {
		sections = append(sections, wire.Section{
			Key:   "keys-none",
			Title: "钥匙与连接（只读）",
			Items: []wire.Component{
				{Type: "empty", Key: "empty-keys-none", Title: "暂无已配置的后端或外部客户端钥匙"},
			},
		})
	}
	return sections
}

func formatScopeChannelLabel(ch wire.InboxScopeChannel) string {
	if ch.ID != "" {
		return ch.ID.String()
	}
	return ch.Source + ":*"
}

func formatRouterChannelLabel(rc routerScopeChannel) string {
	if rc.ID != "" {
		return rc.ID
	}
	parts := make([]string, 0, 4)
	if rc.Provider != "" {
		parts = append(parts, "provider="+rc.Provider)
	}
	if rc.Webhook != "" {
		parts = append(parts, "webhook="+rc.Webhook)
	}
	if rc.Channel != "" {
		parts = append(parts, "channel="+rc.Channel)
	}
	if rc.Account != "" {
		parts = append(parts, "account="+rc.Account)
	}
	if rc.Conversation != "" {
		parts = append(parts, "conv="+rc.Conversation)
	}
	if rc.ConversationKind != "" {
		parts = append(parts, "kind="+rc.ConversationKind)
	}
	if len(parts) == 0 {
		return rc.Source + ":*"
	}
	return strings.Join(parts, " ")
}

func formatRouterMatch(m routerBindingMatch) string {
	parts := make([]string, 0, 6)
	if m.Channel != "" {
		parts = append(parts, "channel="+m.Channel)
	}
	if m.Account != "" {
		parts = append(parts, "account="+m.Account)
	}
	if m.Conversation != "" {
		parts = append(parts, "conv="+m.Conversation)
	}
	if m.ConversationKind != "" {
		parts = append(parts, "kind="+m.ConversationKind)
	}
	if m.SourceKind != "" {
		parts = append(parts, "sourceKind="+m.SourceKind)
	}
	if m.Provider != "" {
		parts = append(parts, "provider="+m.Provider)
	}
	if m.Webhook != "" {
		parts = append(parts, "webhook="+m.Webhook)
	}
	if m.From != "" {
		parts = append(parts, "from="+m.From)
	}
	if len(m.Mentions) > 0 {
		parts = append(parts, "mentions="+strings.Join(m.Mentions, ","))
	}
	if m.ActionPrefix != "" {
		parts = append(parts, "actionPrefix="+m.ActionPrefix)
	}
	if len(parts) == 0 {
		return "*"
	}
	return strings.Join(parts, " ")
}

func formatLocalRouteConds(r routeRule) string {
	if len(r.Conds) == 0 {
		return "*"
	}
	parts := make([]string, 0, len(r.Conds))
	for _, c := range r.Conds {
		op := "="
		if c.Not {
			op = "!="
		}
		parts = append(parts, c.Key+op+strings.Join(c.Values, ","))
	}
	return strings.Join(parts, " ")
}

func formatWatchSource(s routerWatchSource) string {
	parts := make([]string, 0, 4)
	if s.Provider != "" {
		parts = append(parts, "provider="+s.Provider)
	}
	if s.Webhook != "" {
		parts = append(parts, "webhook="+s.Webhook)
	}
	if s.Schedule != "" {
		parts = append(parts, "schedule="+s.Schedule)
	}
	if s.Channel != "" {
		parts = append(parts, "channel="+s.Channel)
	}
	if s.Account != "" {
		parts = append(parts, "account="+s.Account)
	}
	if s.Conversation != "" {
		parts = append(parts, "conv="+s.Conversation)
	}
	if s.ConversationKind != "" {
		parts = append(parts, "kind="+s.ConversationKind)
	}
	if s.AgentEvent != nil {
		ae := "agentEvent"
		if s.AgentEvent.Event != "" {
			ae += "=" + s.AgentEvent.Event
		}
		if s.AgentEvent.Agent != "" {
			ae += "(" + s.AgentEvent.Agent + ")"
		}
		parts = append(parts, ae)
	}
	if len(parts) == 0 {
		return "*"
	}
	return strings.Join(parts, " ")
}

func containsStr(list []string, target string) bool {
	for _, s := range list {
		if s == target {
			return true
		}
	}
	return false
}
