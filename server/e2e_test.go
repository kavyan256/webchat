//go:build e2e

// End-to-end check against a server already running on :8099 — it exercises the real
// WebSocket path rather than calling hub methods directly, which is the only way to
// cover readPump's validation and the speed-limited walk out of earshot.
//
//	PORT=8099 go run .            # in another shell
//	go test -tags e2e -run EndToEnd -v .
package main

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

type inbox struct {
	voiceList []string
	signals   []map[string]any
	id        string
}

func dial(t *testing.T, box *inbox, done chan struct{}) *websocket.Conn {
	t.Helper()
	c, _, err := websocket.DefaultDialer.Dial("ws://localhost:8099/ws", nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	go func() {
		for {
			_, data, err := c.ReadMessage()
			if err != nil {
				close(done)
				return
			}
			var m map[string]any
			if json.Unmarshal(data, &m) != nil {
				continue
			}
			switch m["type"] {
			case "welcome":
				box.id, _ = m["id"].(string)
			case "state":
				box.voiceList = box.voiceList[:0]
				if v, ok := m["voice"].([]any); ok {
					for _, e := range v {
						box.voiceList = append(box.voiceList, e.(string))
					}
				}
			case "voice":
				box.signals = append(box.signals, m)
			}
		}
	}()
	return c
}

func TestEndToEndVoiceRelay(t *testing.T) {
	var boxA, boxB inbox
	dA, dB := make(chan struct{}), make(chan struct{})
	a := dial(t, &boxA, dA)
	b := dial(t, &boxB, dB)
	defer a.Close()
	defer b.Close()
	time.Sleep(500 * time.Millisecond)

	if len(boxA.voiceList) != 1 || boxA.voiceList[0] != boxB.id {
		t.Fatalf("co-located players should be voice neighbours, got %v", boxA.voiceList)
	}
	t.Log("1) neighbour list when co-located: PASS")

	send := func(c *websocket.Conn, v any) {
		data, _ := json.Marshal(v)
		if err := c.WriteMessage(websocket.TextMessage, data); err != nil {
			t.Fatal(err)
		}
	}

	send(a, map[string]any{"type": "voice", "kind": "offer", "to": boxB.id, "payload": map[string]string{"sdp": "hello"}})
	time.Sleep(400 * time.Millisecond)
	if len(boxB.signals) != 1 {
		t.Fatalf("offer in earshot not relayed: %v", boxB.signals)
	}
	t.Log("2) offer relayed in earshot: PASS")

	// Walk A away, respecting the server's speed limit.
	for i := 0; i < 70; i++ {
		send(a, map[string]any{"type": "move", "x": 100 + i*16, "y": 300, "facing": "right"})
		time.Sleep(50 * time.Millisecond)
	}
	time.Sleep(300 * time.Millisecond)
	if len(boxA.voiceList) != 0 {
		t.Fatalf("neighbour list should empty when out of earshot, got %v", boxA.voiceList)
	}
	t.Log("3) neighbour list empties when far: PASS")

	boxB.signals = nil
	send(a, map[string]any{"type": "voice", "kind": "offer", "to": boxB.id, "payload": map[string]string{"sdp": "eavesdrop"}})
	time.Sleep(400 * time.Millisecond)
	if len(boxB.signals) != 0 {
		t.Fatalf("SECURITY: distant offer leaked: %v", boxB.signals)
	}
	t.Log("4) distant offer blocked: PASS")

	// Walk back and confirm an unknown kind is still refused.
	for i := 0; i < 70; i++ {
		send(a, map[string]any{"type": "move", "x": 1200 - i*16, "y": 300, "facing": "left"})
		time.Sleep(50 * time.Millisecond)
	}
	time.Sleep(300 * time.Millisecond)
	boxB.signals = nil
	send(a, map[string]any{"type": "voice", "kind": "evil", "to": boxB.id, "payload": map[string]int{"x": 1}})
	time.Sleep(400 * time.Millisecond)
	if len(boxB.signals) != 0 {
		t.Fatalf("unknown kind relayed: %v", boxB.signals)
	}
	t.Log("5) unknown kind rejected: PASS")
}
