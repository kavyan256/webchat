# CLAUDE.md

Steamchat — a 2D proximity-chat world where visitors spawn as a character inside a
moving vehicle (steampunk castle / Snowpiercer-style train), walk around, and talk to
strangers. See `README.md` for the full product idea; most of it is not built yet.

## Architecture

Split deployment — the static client and the realtime server are hosted separately:

- **`client/`** — vanilla JS + `<canvas>`, no build step. Deployed as static assets to
  Cloudflare Workers (`wrangler.jsonc`, worker name `steamchat`, `assets.directory: ./client`).
  Files are served as-is, so anything committed here ships as-is.
- **`server/`** — Go WebSocket server (`gorilla/websocket`), runs in Docker on the
  homelab laptop, exposed publicly through the existing `cloudflared` tunnel at
  `https://chat.kavyan.dev` (ingress in `/etc/cloudflared/config.yml` →
  `http://localhost:8080`).

The client reaches the server cross-origin over `wss://chat.kavyan.dev/ws`.
`client/config.js` builds that URL and is loaded **before** `main.js` — it is the only
place the server hostname is configured (blank `serverHost` = same host that served
the page).

### Server model (`server/main.go`)

- One `Hub` goroutine owns all shared state (`clients`, `players`); every mutation
  arrives over a channel, so there are **no mutexes** — keep it that way when adding state.
- Client → server: `{"type":"move","x":…,"y":…,"facing":…}`, `{"type":"say","text":…}` and
  `{"type":"voice","kind":"offer"|"answer"|"ice","to":…,"payload":…}`.
- Server → client: `{"type":"welcome","id":…,"name":…}` once on connect, then
  `{"type":"state","players":[…],"voice":[ids…]}` at 20 Hz (50 ms ticker), plus
  `{"type":"say","from":…,"name":…,"text":…}` and
  `{"type":"voice","kind":…,"from":…,"name":…,"payload":…}` to players within earshot.
- `state` is marshalled **per client**, not once for the room, because the `voice` peer list
  differs for every player.
- **Position is a security boundary, not decoration.** `hearRadius` decides who receives
  your chat, so `clampMove` re-derives every claimed position server-side: room bounds,
  plus a speed check against `lastMove`. A client that could teleport could eavesdrop on
  any conversation on the map. The room constants here must stay in sync with `main.js`.
- **Recipient filtering happens on the server** (`deliverSay`), never in the browser —
  broadcasting everything and hiding it client-side would put every private conversation
  on the wire for anyone reading their own socket.
- **Voice is a WebRTC mesh; the server relays signalling and never sees audio.** `relayVoice`
  forwards SDP/ICE as opaque `json.RawMessage` to one named target — but only after checking
  the two players are in range. That check is the same security boundary as `deliverSay` at a
  different door: if any client could offer a peer connection to any other, it could
  negotiate direct audio with someone out of earshot and listen in. The `voice` list in each
  `state` message is likewise the server's decision, never the client's. Only the three
  WebRTC kinds are relayed, so the hub can't be used as a general message bus between users.
- Voice connects at `hearRadius` but is only torn down past `voiceDropRadius` (hysteresis).
  Without the gap, standing on the boundary renegotiates constantly and each renegotiation is
  an audible dropout. Keep the client's volume falloff ending at exactly `hearRadius`, or
  voices cut off mid-word instead of fading.
- `maxMessageSize` is 16 KB because SDP offers are multi-KB — it is *not* the chat limit,
  which is `maxSayRunes`.
- `say` is rate limited by a per-`Client` token bucket, checked in `readPump` rather than
  the hub: those fields belong to one goroutine, so there's no race, and a flooding client
  never reaches the shared channel. Voice signalling has its **own** bucket (`allowVoice`,
  25/s bursting to 60) — one honest handshake emits a dozen ICE candidates, so reusing the
  human-paced `say` bucket would throttle legitimate calls into failure.
- A client whose `send` buffer is full is dropped rather than allowed to block the hub
  (`sendTo` → `drop`). Deleting from a map while ranging over it is safe in Go, so callers
  may range over `h.clients` and drop as they go.
- Keepalive: read deadline (`pongWait`) extended by a pong handler, pings every
  `pingPeriod` from `writePump`, write deadlines on every write. Without these a half-open
  connection leaves a ghost player standing in the room forever.
- Routes: `/healthz` (plain `ok`) and `/ws`. Nothing serves the client — `/` returns 404
  by design.

### Client model (`client/main.js`)

- Single `requestAnimationFrame` loop; **all movement is delta-time based**
  (`speed` in px/sec × `deltaSeconds`), delta clamped to 100 ms. Never move by a
  per-frame constant.
- Movement is currently left/right only — `y` is a fixed constant.
- Sprite sheet: Mana Seed `char_a_p1` — 512×512, 8×8 grid of 64×64 frames. Rows 0–3 are
  standing (down/up/right/left per `DIR_ROW`), rows 4–7 the same directions walking with
  6 walk frames + 2 run frames. `imageSmoothingEnabled = false` keeps the pixel art crisp.
- Position state is sent throttled to ~20 Hz; the socket auto-reconnects after 2 s.
- Remote players are re-populated from scratch on each `state` message and drawn standing
  (their animation state isn't tracked).
- **The `typing` flag gates movement.** The keydown handler writes every key into `keys[]`,
  so without it typing "dad" walks you across the room. Focusing the chat input also clears
  held keys, because the matching keyup arrives while input is being ignored and would
  otherwise stay stuck down.
- Speech bubbles live in a `bubbles` map keyed by player id and fade after `BUBBLE_MS`.
  Your own messages get there via the server's echo, not a local shortcut — so a visible
  bubble proves the whole round trip works.
- The dashed ring is `HEAR_RADIUS` drawn as a hint. The server is authoritative; keep the
  constant in sync with `hearRadius` in `main.go`.
- `voice.js` (loaded **before** `main.js`, which calls `VOICE.init()` at load time) owns all
  WebRTC. It connects to exactly the ids in the server's `voice` list and never picks peers
  itself — positions are used only for volume and panning, which are cosmetic.
- Enabling voice must stay inside a click handler: `getUserMedia` and `AudioContext` both
  need a user gesture, and a context built outside one starts suspended and silently plays
  nothing. `disable()` calls `track.stop()` so leaving voice really releases the mic.
- **The `<audio>` element is the audible path, not the Web Audio graph.** Mobile browsers
  (iOS especially) won't route a `MediaStreamAudioSourceNode` built from a *remote* stream to
  the speakers, so playing through the graph is silent on phones while the meters still read
  energy. Distance falloff is therefore `audio.volume`, and the graph is analysis only —
  never connect the analyser to `ctx.destination` or every peer plays twice on desktop.
- `.volume` has no ramp API, so it's smoothed by hand and clamped to `0..1` (drift outside
  that range throws). Stereo panning was dropped with the gain node: an element has no pan.
- Simultaneous offers are resolved by the polite-peer rule (`myId > id`); without it both
  sides roll back forever and no call connects.

## Running it

```bash
# server (from repo root) — needs sudo, kavyan is not in the docker group
sudo docker compose up -d --build
sudo docker compose logs -f server

# client — needs CLOUDFLARE_API_TOKEN in this environment (no interactive login here)
npx wrangler deploy
```

Tests (`server/`):

```bash
go test ./...                            # fast unit tests, incl. the voice proximity guard

# end-to-end over real WebSockets; needs a server on :8099 in another shell
PORT=8099 go run .
go test -tags e2e -run EndToEnd -v .
```

Voice needs a **secure context**: the HTTPS site and `localhost` work, but a dev page opened
over plain `http://` on a LAN IP has no `navigator.mediaDevices` and voice fails at the button.

Health checks:

```bash
curl http://localhost:8080/healthz      # local container
curl https://chat.kavyan.dev/healthz    # through the tunnel
```

To verify the WebSocket path end-to-end (`101 Switching Protocols` = good):

```bash
curl -i --http1.1 -H "Connection: Upgrade" -H "Upgrade: websocket" \
  -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" \
  https://chat.kavyan.dev/ws
```

`go.sum` is committed, so the Docker build verifies module checksums. The Dockerfile still
runs `go mod tidy`, so the host needs no Go toolchain either way. The runtime image is
distroless (no shell, no curl), which is why `main.go` implements its own `-health` flag
for `HEALTHCHECK`.

## Conventions

- Comments explain *why* (asset frame layout, why there are no locks, why `/` 404s), not
  what the line does. Match that density.
- No frameworks, no bundler, no package.json on the client — resist adding one.
- `ALLOWED_ORIGINS` (comma-separated) locks down WebSocket origins; empty means allow all,
  which is the current state. Set it once the client has a stable public origin.
- `CONCEPTS.md` is the running list of techniques learned while building — append to it
  when a genuinely new concept is used.
