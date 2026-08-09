package main

import (
	"encoding/json"
	"testing"
	"time"
)

// Two players close together should be listed as voice neighbours; far apart, not.
func TestVoiceNeighborsRespectsEarshot(t *testing.T) {
	h := newHub()
	a := &Player{ID: "a", X: 100, Y: 300}
	b := &Player{ID: "b", X: 200, Y: 300} // 100px away: within hearRadius (320)
	c := &Player{ID: "c", X: 900, Y: 300} // 800px away: out of earshot
	h.players["a"], h.players["b"], h.players["c"] = a, b, c

	near := h.voiceNeighbors(a)
	if len(near) != 1 || near[0] != "b" {
		t.Fatalf("expected only b in earshot, got %v", near)
	}
	if got := h.voiceNeighbors(c); len(got) != 0 {
		t.Fatalf("expected c to hear nobody, got %v", got)
	}
}

// The relay must refuse to introduce two players who are out of earshot — this is the
// eavesdropping guard, so it gets a direct test.
func TestRelayVoiceBlocksDistantPeers(t *testing.T) {
	h := newHub()
	attacker := &Client{id: "atk", send: make(chan []byte, 8)}
	victim := &Client{id: "vic", send: make(chan []byte, 8)}
	h.clients[attacker], h.clients[victim] = true, true
	h.players["atk"] = &Player{ID: "atk", X: 20, Y: 300}
	h.players["vic"] = &Player{ID: "vic", X: 1100, Y: 300} // far away

	h.relayVoice(voiceMsg{client: attacker, kind: "offer", to: "vic", payload: json.RawMessage(`{"sdp":"x"}`)})

	select {
	case msg := <-victim.send:
		t.Fatalf("distant offer was relayed: %s", msg)
	default: // correct: nothing delivered
	}

	// Now walk the attacker into earshot; the same offer must go through.
	h.players["atk"].X = 1000
	h.relayVoice(voiceMsg{client: attacker, kind: "offer", to: "vic", payload: json.RawMessage(`{"sdp":"x"}`)})
	select {
	case msg := <-victim.send:
		var got map[string]any
		if err := json.Unmarshal(msg, &got); err != nil {
			t.Fatal(err)
		}
		if got["type"] != "voice" || got["kind"] != "offer" || got["from"] != "atk" {
			t.Fatalf("unexpected relayed message: %v", got)
		}
	default:
		t.Fatal("nearby offer was not relayed")
	}
}

func TestRelayVoiceRejectsSelfCall(t *testing.T) {
	h := newHub()
	c := &Client{id: "a", send: make(chan []byte, 8)}
	h.clients[c] = true
	h.players["a"] = &Player{ID: "a", X: 100, Y: 300}

	h.relayVoice(voiceMsg{client: c, kind: "offer", to: "a", payload: json.RawMessage(`{}`)})
	select {
	case <-c.send:
		t.Fatal("self-call was relayed")
	default:
	}
}

// The signalling bucket must survive a realistic ICE burst; the say bucket would not.
func TestAllowVoiceHandlesIceBurst(t *testing.T) {
	c := &Client{voiceTokens: voiceBurst, voiceRefill: time.Now()}
	for i := 0; i < 40; i++ {
		if !c.allowVoice() {
			t.Fatalf("legitimate ICE burst throttled at candidate %d", i)
		}
	}
	sc := &Client{sayTokens: sayBurst, sayRefill: time.Now()}
	n := 0
	for i := 0; i < 40; i++ {
		if sc.allowSay() {
			n++
		}
	}
	if n >= 40 {
		t.Fatal("say bucket unexpectedly permissive; the separate voice bucket would be pointless")
	}
}
