package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"net/http"
	"os"
	"strings"
	"time"
	"unicode"

	"github.com/gorilla/websocket"
)

// Room geometry. These MUST stay in sync with the constants in client/main.js —
// the server re-derives them to validate positions rather than trusting the client.
const (
	roomMinX = 20   // wallThickness
	roomMaxX = 1164 // canvas.width - wallThickness - size
	roomMinY = 20
	roomMaxY = 604 // canvas.height - wallThickness - size

	spawnX = 100
	spawnY = 300
)

const (
	// playerSpeed mirrors the client's movement speed in px/sec.
	playerSpeed = 200
	// Headroom over the nominal speed, for lag and frame jitter.
	speedTolerance = 1.6
	// Ceiling on the saved-up distance budget (see applyMove). This has to be a
	// cap on an accruing budget rather than per-message slack: the server doesn't
	// rate-limit moves, so per-message slack would let a client spamming moves buy
	// unlimited distance and teleport anyway.
	moveBudgetMax = 24

	// How far your voice carries. Beyond this you are not a recipient at all —
	// see deliverSay for why this is enforced here and not in the browser.
	hearRadius = 320

	// Voice uses the same earshot as text, plus hysteresis: peers connect at
	// hearRadius and are only torn down past voiceDropRadius. Without the gap,
	// standing exactly on the boundary would renegotiate a peer connection every
	// few frames, and each renegotiation is an audible gap.
	voiceDropRadius = hearRadius + 60
)

const (
	maxSayRunes = 240
	// Token bucket: sustained rate per second, and how much can burst at once.
	sayRate  = 2
	sayBurst = 5

	// Voice signalling is machine-paced, not human-paced: renegotiating with a few
	// neighbours at once legitimately emits dozens of ICE candidates in a couple of
	// seconds, so the bucket is far larger than say's.
	voiceRate  = 25
	voiceBurst = 60
)

const (
	// An SDP offer with a handful of codecs runs to several KB, so this ceiling is
	// set by voice signalling, not by chat — `say` is separately capped at
	// maxSayRunes and a 1 KB limit used to be plenty for it.
	maxMessageSize = 16 * 1024
	writeWait      = 10 * time.Second
	pongWait       = 60 * time.Second
	pingPeriod     = (pongWait * 9) / 10
)

func main() {
	// Self health-check mode: `steamchat-server -health` hits /healthz and exits 0/1.
	// Used by the Docker HEALTHCHECK, since the distroless image has no shell or curl.
	if len(os.Args) > 1 && os.Args[1] == "-health" {
		os.Exit(healthCheck())
	}

	hub := newHub()
	go hub.run()

	mux := http.NewServeMux()

	// Health check — Docker and Cloudflare Tunnel use this to confirm the server is up.
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})

	// Real-time multiplayer endpoint. The client connects here over wss://.
	mux.HandleFunc("/ws", hub.serveWS)

	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}
	addr := ":" + port

	log.Printf("steamchat server listening on %s", addr)
	if err := http.ListenAndServe(addr, mux); err != nil {
		log.Fatal(err)
	}
}

// ---- multiplayer hub -------------------------------------------------------

// Player is the state broadcast to every client.
type Player struct {
	ID     string  `json:"id"`
	Name   string  `json:"name"`
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Facing string  `json:"facing"`

	// Unexported, so they stay out of the broadcast: the clock the speed check
	// measures against, and the distance it has saved up.
	lastMove time.Time
	budget   float64
}

// Client is one connected browser.
type Client struct {
	id   string
	name string
	conn *websocket.Conn
	send chan []byte

	// Token bucket for `say`, touched only by this client's readPump goroutine.
	sayTokens float64
	sayRefill time.Time

	// Separate bucket for voice signalling, same goroutine. It needs its own budget
	// because the shapes differ: `say` is a slow human action, while a single honest
	// WebRTC handshake emits a burst of a dozen-odd ICE candidates in a second.
	voiceTokens float64
	voiceRefill time.Time
}

type moveMsg struct {
	client *Client
	x      float64
	y      float64
	facing string
}

type sayMsg struct {
	client *Client
	text   string
}

// voiceMsg is one WebRTC signalling message on its way from one browser to another.
// The server never interprets the payload — it only decides whether these two players
// are allowed to talk at all (see relayVoice).
type voiceMsg struct {
	client  *Client
	kind    string          // "offer" | "answer" | "ice"
	to      string          // target player id
	payload json.RawMessage // SDP or ICE candidate, opaque to us
}

// Hub owns all shared state; a single goroutine (run) mutates it, so no locks needed.
type Hub struct {
	clients    map[*Client]bool
	players    map[string]*Player
	register   chan *Client
	unregister chan *Client
	moves      chan moveMsg
	says       chan sayMsg
	voice      chan voiceMsg
}

func newHub() *Hub {
	return &Hub{
		clients:    make(map[*Client]bool),
		players:    make(map[string]*Player),
		register:   make(chan *Client),
		unregister: make(chan *Client),
		moves:      make(chan moveMsg, 256),
		says:       make(chan sayMsg, 256),
		voice:      make(chan voiceMsg, 256),
	}
}

func (h *Hub) run() {
	ticker := time.NewTicker(50 * time.Millisecond) // 20 Hz state broadcast
	defer ticker.Stop()

	for {
		select {
		case c := <-h.register:
			h.clients[c] = true
			h.players[c.id] = &Player{
				ID: c.id, Name: c.name,
				X: spawnX, Y: spawnY, Facing: "right",
				lastMove: time.Now(),
				budget:   moveBudgetMax,
			}
			log.Printf("player %s (%s) joined (%d online)", c.id, c.name, len(h.clients))

		case c := <-h.unregister:
			if h.clients[c] {
				h.drop(c)
				log.Printf("player %s left (%d online)", c.id, len(h.clients))
			}

		case m := <-h.moves:
			if p, ok := h.players[m.client.id]; ok {
				applyMove(p, m.x, m.y, time.Now())
				if m.facing == "left" || m.facing == "right" {
					p.Facing = m.facing
				}
			}

		case m := <-h.says:
			h.deliverSay(m)

		case m := <-h.voice:
			h.relayVoice(m)

		case <-ticker.C:
			h.broadcastState()
		}
	}
}

// applyMove keeps a claimed position inside the room and within walking distance of
// where the player actually was. Position is not cosmetic here: it decides who can
// hear you, so a client that could teleport could eavesdrop on any conversation.
//
// The allowance is a budget that accrues with elapsed time and caps, not a per-message
// allowance — otherwise a client could simply send moves more often to travel further.
func applyMove(p *Player, x, y float64, now time.Time) {
	elapsed := now.Sub(p.lastMove).Seconds()
	p.lastMove = now

	x = clamp(x, roomMinX, roomMaxX)
	y = clamp(y, roomMinY, roomMaxY)

	p.budget = math.Min(moveBudgetMax, p.budget+playerSpeed*speedTolerance*elapsed)

	dx, dy := x-p.X, y-p.Y
	d := math.Hypot(dx, dy)
	if d == 0 {
		return
	}
	if d > p.budget {
		// Move as far toward the claim as the budget allows, rather than rejecting
		// outright — a rejected move rubber-bands visibly on a lagging link.
		s := p.budget / d
		x, y = p.X+dx*s, p.Y+dy*s
		d = p.budget
	}
	p.budget -= d
	p.X, p.Y = x, y
}

func clamp(v, lo, hi float64) float64 {
	return math.Max(lo, math.Min(v, hi))
}

// deliverSay sends a chat line only to the players standing within hearRadius.
// The filtering has to happen here: broadcasting to everyone and hiding distant
// messages in the browser would put every private conversation on the wire, where
// anyone reading their own socket could see it.
func (h *Hub) deliverSay(m sayMsg) {
	sender, ok := h.players[m.client.id]
	if !ok {
		return
	}
	data, err := json.Marshal(map[string]any{
		"type": "say",
		"from": sender.ID,
		"name": sender.Name,
		"text": m.text,
	})
	if err != nil {
		return
	}
	for c := range h.clients {
		p, ok := h.players[c.id]
		if !ok {
			continue
		}
		// The sender is at distance 0 from itself, so it always gets its own line
		// back — the echo doubles as confirmation the round trip works.
		if math.Hypot(p.X-sender.X, p.Y-sender.Y) > hearRadius {
			continue
		}
		h.sendTo(c, data)
	}
}

// relayVoice forwards one WebRTC signalling message to a single named target, but only
// if the two players are close enough to hear each other.
//
// This is the same security boundary as deliverSay, at a different door. Audio in a mesh
// never touches this server, so there is no broadcast to leak — but if any client could
// offer a peer connection to any other client, someone standing across the map could
// negotiate a direct audio link with a player out of earshot and listen in. The proximity
// rule therefore has to gate the *introduction*, since that is the only part we control.
//
// The check uses voiceDropRadius, not hearRadius: an established call is allowed to
// continue slightly past the range where it could be started (see the constant), and
// mid-call ICE candidates must not be dropped just because the pair drifted a few pixels
// apart while the handshake was in flight.
func (h *Hub) relayVoice(m voiceMsg) {
	from, ok := h.players[m.client.id]
	if !ok {
		return
	}
	to, ok := h.players[m.to]
	if !ok {
		return // Target left; their peer connection will time out on the other side.
	}
	if m.to == m.client.id {
		return // No self-calls: a loopback peer connection is just feedback.
	}
	if math.Hypot(to.X-from.X, to.Y-from.Y) > voiceDropRadius {
		return
	}

	data, err := json.Marshal(map[string]any{
		"type":    "voice",
		"kind":    m.kind,
		"from":    from.ID,
		"name":    from.Name,
		"payload": m.payload,
	})
	if err != nil {
		return
	}
	for c := range h.clients {
		if c.id == m.to {
			h.sendTo(c, data)
			return
		}
	}
}

// voiceNeighbors lists the ids a player should currently hold a voice connection to.
// The client cannot work this out for itself and must not try: who you may call is the
// same authority question as who may hear you, so the answer comes from the hub.
//
// Sent with each state broadcast rather than as its own event, so a client always sees
// positions and the peer list from the same instant.
func (h *Hub) voiceNeighbors(self *Player) []string {
	near := make([]string, 0, 4)
	for _, p := range h.players {
		if p.ID == self.ID {
			continue
		}
		if math.Hypot(p.X-self.X, p.Y-self.Y) <= hearRadius {
			near = append(near, p.ID)
		}
	}
	return near
}

func (h *Hub) broadcastState() {
	if len(h.clients) == 0 {
		return
	}
	players := make([]*Player, 0, len(h.players))
	for _, p := range h.players {
		players = append(players, p)
	}

	// One marshal per client rather than one for the room: the "voice" list is the set
	// of peers *this* player should be connected to, so it differs for everyone. At the
	// handful of players this room holds, 20 small marshals per tick is cheaper than the
	// alternative of a separate voice message with its own timing.
	for c := range h.clients {
		self, ok := h.players[c.id]
		if !ok {
			continue
		}
		data, err := json.Marshal(map[string]any{
			"type":    "state",
			"players": players,
			"voice":   h.voiceNeighbors(self),
		})
		if err != nil {
			continue
		}
		h.sendTo(c, data)
	}
}

// sendTo queues data for one client, dropping the client if it can't keep up.
// Deleting from a map while ranging over it is safe in Go, so callers may range.
func (h *Hub) sendTo(c *Client, data []byte) {
	select {
	case c.send <- data:
	default:
		// Slow client: drop it rather than block the whole hub.
		h.drop(c)
	}
}

func (h *Hub) drop(c *Client) {
	if !h.clients[c] {
		return // Already gone; don't close send twice.
	}
	delete(h.clients, c)
	delete(h.players, c.id)
	close(c.send)
}

var upgrader = websocket.Upgrader{
	CheckOrigin: checkOrigin,
}

// checkOrigin allows connections from the origins listed in ALLOWED_ORIGINS
// (comma-separated). If the env var is empty, all origins are allowed — fine for
// a private homelab toy, but set it to your Cloudflare site once you go public.
func checkOrigin(r *http.Request) bool {
	allowed := os.Getenv("ALLOWED_ORIGINS")
	if allowed == "" {
		return true
	}
	origin := r.Header.Get("Origin")
	for _, a := range strings.Split(allowed, ",") {
		if strings.TrimSpace(a) == origin {
			return true
		}
	}
	return false
}

func (h *Hub) serveWS(w http.ResponseWriter, r *http.Request) {
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return // Upgrade already wrote an error response.
	}

	// The send buffer is deep enough that a burst of relayed ICE candidates arriving on
	// top of the 20 Hz state stream can't trip the slow-client drop in sendTo. Being
	// dropped mid-handshake would look like a broken microphone, not a slow network.
	c := &Client{
		id:        newID(),
		name:      newName(),
		conn:      conn,
		send:      make(chan []byte, 128),
		sayTokens: sayBurst,
		sayRefill: time.Now(),

		voiceTokens: voiceBurst,
		voiceRefill: time.Now(),
	}

	// Tell the client its own id and name before anything else.
	if welcome, err := json.Marshal(map[string]any{
		"type": "welcome", "id": c.id, "name": c.name,
	}); err == nil {
		c.send <- welcome
	}

	h.register <- c
	go c.writePump()
	c.readPump(h) // blocks until the socket closes
}

// clientMsg is what the browser sends us.
type clientMsg struct {
	Type   string  `json:"type"`
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Facing string  `json:"facing"`
	Text   string  `json:"text"`

	// Voice signalling. Payload stays raw — the server relays SDP and ICE without
	// ever parsing them.
	Kind    string          `json:"kind"`
	To      string          `json:"to"`
	Payload json.RawMessage `json:"payload"`
}

func (c *Client) readPump(h *Hub) {
	defer func() {
		h.unregister <- c
		_ = c.conn.Close()
	}()

	c.conn.SetReadLimit(maxMessageSize)
	// Without a deadline a half-open connection leaves a ghost player standing in
	// the room forever; the pong handler pushes it back on every keepalive.
	_ = c.conn.SetReadDeadline(time.Now().Add(pongWait))
	c.conn.SetPongHandler(func(string) error {
		return c.conn.SetReadDeadline(time.Now().Add(pongWait))
	})

	for {
		_, data, err := c.conn.ReadMessage()
		if err != nil {
			return
		}
		var msg clientMsg
		if json.Unmarshal(data, &msg) != nil {
			continue
		}
		switch msg.Type {
		case "move":
			h.moves <- moveMsg{client: c, x: msg.X, y: msg.Y, facing: msg.Facing}
		case "say":
			// Rate limited here rather than in the hub: these fields belong to this
			// client and only this goroutine touches them, so there's no race and a
			// flooding client never reaches the shared channel.
			if !c.allowSay() {
				continue
			}
			if text := sanitizeText(msg.Text); text != "" {
				h.says <- sayMsg{client: c, text: text}
			}
		case "voice":
			// Same reasoning as `say`: rate limited on this goroutine so a flood never
			// reaches the shared channel.
			if !c.allowVoice() {
				continue
			}
			switch msg.Kind {
			case "offer", "answer", "ice":
			default:
				continue // Unknown kind; don't relay arbitrary types between clients.
			}
			if msg.To == "" || len(msg.Payload) == 0 {
				continue
			}
			h.voice <- voiceMsg{client: c, kind: msg.Kind, to: msg.To, payload: msg.Payload}
		}
	}
}

// allowSay is a token bucket: sayRate messages per second, bursting to sayBurst.
func (c *Client) allowSay() bool {
	now := time.Now()
	c.sayTokens = math.Min(sayBurst, c.sayTokens+now.Sub(c.sayRefill).Seconds()*sayRate)
	c.sayRefill = now
	if c.sayTokens < 1 {
		return false
	}
	c.sayTokens--
	return true
}

// allowVoice is the signalling equivalent of allowSay, with a bucket sized for
// machine-generated bursts rather than typing.
func (c *Client) allowVoice() bool {
	now := time.Now()
	c.voiceTokens = math.Min(voiceBurst, c.voiceTokens+now.Sub(c.voiceRefill).Seconds()*voiceRate)
	c.voiceRefill = now
	if c.voiceTokens < 1 {
		return false
	}
	c.voiceTokens--
	return true
}

// sanitizeText strips control characters (which would corrupt the canvas bubbles),
// collapses newlines to spaces, and caps the length. Returns "" if nothing is left.
func sanitizeText(s string) string {
	s = strings.Map(func(r rune) rune {
		switch {
		case r == '\n' || r == '\r' || r == '\t':
			return ' '
		case unicode.IsControl(r):
			return -1
		default:
			return r
		}
	}, s)
	s = strings.TrimSpace(s)
	if r := []rune(s); len(r) > maxSayRunes {
		s = string(r[:maxSayRunes])
	}
	return s
}

func (c *Client) writePump() {
	ticker := time.NewTicker(pingPeriod)
	defer func() {
		ticker.Stop()
		_ = c.conn.Close()
	}()

	for {
		select {
		case data, ok := <-c.send:
			_ = c.conn.SetWriteDeadline(time.Now().Add(writeWait))
			if !ok {
				// The hub closed us out; say goodbye properly.
				_ = c.conn.WriteMessage(websocket.CloseMessage, []byte{})
				return
			}
			if err := c.conn.WriteMessage(websocket.TextMessage, data); err != nil {
				return
			}

		case <-ticker.C:
			_ = c.conn.SetWriteDeadline(time.Now().Add(writeWait))
			if err := c.conn.WriteMessage(websocket.PingMessage, nil); err != nil {
				return
			}
		}
	}
}

func newID() string {
	b := make([]byte, 4)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// Display names, so a speech bubble has something to attribute itself to.
var (
	nameAdjectives = []string{
		"Brass", "Copper", "Velvet", "Restless", "Wandering", "Gilded", "Soot",
		"Amber", "Clockwork", "Quiet", "Rusted", "Lantern", "Ember", "Iron",
	}
	nameNouns = []string{
		"Passenger", "Stoker", "Conductor", "Stranger", "Machinist", "Vagrant",
		"Tinker", "Stowaway", "Engineer", "Drifter", "Porter", "Nomad",
	}
)

func newName() string {
	b := make([]byte, 2)
	_, _ = rand.Read(b)
	// Modulo bias doesn't matter for a display name.
	return nameAdjectives[int(b[0])%len(nameAdjectives)] + " " + nameNouns[int(b[1])%len(nameNouns)]
}

// ---- health check ----------------------------------------------------------

// healthCheck GETs /healthz on the local server and returns an exit code (0 = healthy).
func healthCheck() int {
	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}
	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Get(fmt.Sprintf("http://127.0.0.1:%s/healthz", port))
	if err != nil {
		return 1
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return 1
	}
	return 0
}
