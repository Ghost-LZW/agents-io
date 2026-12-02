package main

import (
	"strings"
	"testing"
	"unicode/utf8"
)

func TestThingChannelMappingAndBounds(t *testing.T) {
	cases := []struct {
		name     string
		rec      itemRec
		wantKind string
		wantName string
	}{
		{
			name:     "dm maps to direct",
			rec:      itemRec{Channel: "lark-bot", Account: "default", ConvID: "oc_1", ConvKind: "dm", ChatName: "Alice"},
			wantKind: "direct",
			wantName: "Alice",
		},
		{
			name:     "group keeps group",
			rec:      itemRec{Channel: "lark-bot", Account: "default", ConvID: "oc_123", ConvKind: "group", ChatName: "Release room"},
			wantKind: "group",
			wantName: "Release room",
		},
		{
			name:     "thread maps to topic",
			rec:      itemRec{Channel: "lark-bot", Account: "default", ConvID: "oc_123", ConvKind: "thread", ChatName: "Deploy thread"},
			wantKind: "topic",
			wantName: "Deploy thread",
		},
		{
			name:     "mail keeps mail",
			rec:      itemRec{Channel: "mail", Account: "work", ConvID: "th_9", ConvKind: "mail", ChatName: "Invoice"},
			wantKind: "mail",
			wantName: "Invoice",
		},
		{
			name:     "webhook source maps to webhook",
			rec:      itemRec{Channel: "http-webhook", Account: "default", ConvID: "stripe", ConvKind: "other", SourceKind: "webhook", SourceChannelName: "Stripe Hooks"},
			wantKind: "webhook",
			wantName: "Stripe Hooks",
		},
		{
			name:     "timer source maps to schedule",
			rec:      itemRec{Channel: "schedule", Account: "default", ConvID: "daily", ConvKind: "other", SourceKind: "timer", ChatName: "Daily check"},
			wantKind: "schedule",
			wantName: "Daily check",
		},
		{
			name:     "invalid convKind falls back to other",
			rec:      itemRec{Channel: "custom", Account: "a", ConvID: "c1", ConvKind: "Bad-Kind!", SenderName: "Bob"},
			wantKind: "other",
			wantName: "Bob",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ch := channelOf(tc.rec)
			if ch == nil {
				t.Fatalf("expected non-nil channel")
			}
			if !channelKindPattern.MatchString(ch.Kind) {
				t.Errorf("kind %q does not match protocol pattern", ch.Kind)
			}
			if ch.Kind != tc.wantKind {
				t.Errorf("kind = %q, want %q", ch.Kind, tc.wantKind)
			}
			if ch.Name != tc.wantName {
				t.Errorf("name = %q, want %q", ch.Name, tc.wantName)
			}
			if len(ch.ID) == 0 || len(ch.ID) > channelIDMaxBytes {
				t.Errorf("id length = %d, want 1..%d", len(ch.ID), channelIDMaxBytes)
			}
		})
	}

	// Long channel ID compacts deterministically within 128 bytes.
	longRec := itemRec{
		Channel:  "lark-bot",
		Account:  "default",
		ConvID:   strings.Repeat("x", 200),
		ConvKind: "group",
		ChatName: strings.Repeat("字", 100),
	}
	ch := channelOf(longRec)
	if ch == nil {
		t.Fatal("expected channel for long record")
	}
	if len(ch.ID) > channelIDMaxBytes {
		t.Errorf("compacted id too long: %d bytes", len(ch.ID))
	}
	if utf8.RuneCountInString(ch.Name) > channelNameMaxChar {
		t.Errorf("clipped name too long: %d runes", utf8.RuneCountInString(ch.Name))
	}
	if ch.ID != channelOf(longRec).ID {
		t.Errorf("compacted id is not stable")
	}

	// Empty channel and convID omits channel cleanly.
	if got := channelOf(itemRec{}); got != nil {
		t.Errorf("expected nil channel for empty itemRec, got %+v", got)
	}
}

func TestCollectThingsCarriesChannelAndNewestWins(t *testing.T) {
	fr := newFakeRouter(t)
	r := startRig(t, fr, newFakeHub(t))
	first := fr.add(itemOpt{msg: "om_ch1", text: "first", tag: "inbox", conv: "oc_room", kind: "group", chatName: "Old room name"})
	r.waitItem(first, stateInbox)
	things := r.collect()
	if len(things) != 1 {
		t.Fatalf("things = %v", things)
	}
	ch1, ok := things[0]["channel"].(map[string]any)
	if !ok {
		t.Fatalf("expected channel object on thing, got %v", things[0])
	}
	if ch1["id"] != "demo-chat:default:oc_room" || ch1["kind"] != "group" || ch1["name"] != "Old room name" {
		t.Errorf("channel1 = %v", ch1)
	}

	// Second message in same conversation with updated room name -> newest move wins.
	second := fr.add(itemOpt{msg: "om_ch2", text: "second", tag: "inbox", conv: "oc_room", kind: "group", chatName: "Release room"})
	r.waitItem(second, stateInbox)
	things = r.collect()
	if len(things) != 1 {
		t.Fatalf("things = %v", things)
	}
	ch2 := things[0]["channel"].(map[string]any)
	if ch2["id"] != "demo-chat:default:oc_room" || ch2["kind"] != "group" || ch2["name"] != "Release room" {
		t.Errorf("channel2 = %v", ch2)
	}
}
