# Proximity chat

How proximity text chat was built, how it's deployed, and what went wrong along the way.

---

## What was built, and why text before voice

The goal for steamchat is proximity **voice** — you hear people near you, quieter as they
walk away. What shipped first is proximity **text**: type a line, it appears as a speech
bubble, and only players within earshot receive it.

Text first was a deliberate detour, and not for the usual reason. The code overlap between
text and voice is small: WebRTC signalling, the audio graph, microphone permissions and NAT
traversal are all new work that text does nothing to prepare. The actual arguments were:

- **Proximity voice cannot be tested alone.** Two tabs on one laptop share a microphone and
  echo; a real test needs two people, two microphones, ideally two networks. Text chat is
  testable in two tabs in thirty seconds — and that difference dominates iteration speed on
  the parts text and voice *do* share (presence, the proximity rule, rate limiting).
- **It isolates failures.** When voice misbehaves the suspects are the hub, the proximity
  maths, ICE, NAT, autoplay policy, or the audio graph. With text already working over the
  same hub, the first two are eliminated for free.
- **It's needed anyway.** Every voice app ships text alongside, for people who denied the
  microphone or are somewhere they can't talk.

---

## Architecture

The client and server are deployed separately and speak over a cross-origin WebSocket.

```mermaid
flowchart LR
    B["Browser"]

    subgraph CF["Cloudflare"]
        W["Workers<br/>static assets"]
        E["Edge<br/>chat.kavyan.dev"]
    end

    subgraph LAP["Homelab laptop"]
        CD["cloudflared"]
        D["Docker container<br/>steamchat-server :8080"]
    end

    B -->|"HTTPS — html, js, css, sprite"| W
    B -->|"wss:// /ws"| E
    E -->|"encrypted tunnel"| CD
    CD -->|"http://localhost:8080"| D
```

The laptop never exposes a port to the internet; `cloudflared` dials out and Cloudflare
routes `chat.kavyan.dev` back down that tunnel. Ingress config lives in
`/etc/cloudflared/config.yml`.

---

## The wire protocol

All JSON, all over the one WebSocket at `/ws`.

**Client → server**

| Type | Payload | Notes |
|------|---------|-------|
| `move` | `x`, `y`, `facing` | Sent ~20 Hz. Validated, never trusted — see below |
| `say`  | `text` | Rate limited, sanitised, capped at 240 runes |

**Server → client**

| Type | Payload | Notes |
|------|---------|-------|
| `welcome` | `id`, `name` | Once, immediately on connect |
| `state` | `players[]` | Broadcast at 20 Hz (50 ms ticker) |
| `say` | `from`, `name`, `text` | **Only to players within earshot** |

`y` is on the wire even though the world currently has a single floor, so adding floors
later needs no protocol change.

```mermaid
sequenceDiagram
    participant A as Alice
    participant S as Hub
    participant B as Bob (nearby)
    participant C as Carol (far away)

    A->>S: WebSocket upgrade /ws
    S-->>A: welcome {id, name}

    loop every 50ms
        S-->>A: state {players[]}
        S-->>B: state {players[]}
    end

    A->>S: move {x, y, facing}
    Note over S: applyMove — clamp to room,<br/>spend distance budget

    A->>S: say {text}
    Note over S: deliverSay — who is within<br/>hearRadius of Alice?
    S-->>A: say (own echo)
    S-->>B: say
    S--xC: not a recipient — nothing sent
```

Note that Alice receives her own message back rather than rendering it locally. That echo
means a visible bubble proves the entire round trip works.

---

## The hub's concurrency model

All shared state lives in one goroutine. Every other goroutine communicates with it over
channels, so there is not a single mutex in the server.

```mermaid
flowchart LR
    subgraph CONN["One pair of goroutines per connection"]
        RP["readPump<br/>parses client messages"]
        WP["writePump<br/>drains send chan, pings"]
    end

    subgraph CHANS["Channels"]
        REG["register"]
        UNREG["unregister"]
        MOVES["moves — buffered 256"]
        SAYS["says — buffered 256"]
    end

    HUB["Hub.run()<br/>single goroutine<br/>owns clients + players maps"]
    TICK["50ms ticker"]

    RP --> REG & UNREG & MOVES & SAYS
    REG & UNREG & MOVES & SAYS --> HUB
    TICK --> HUB
    HUB -->|"per-client send chan<br/>buffered 32"| WP
```

Two consequences worth knowing when extending it:

- **New state goes in the hub, reached by a new channel case.** Adding a mutex would
  defeat the design.
- **A client that can't keep up is dropped, not waited for.** `sendTo` does a non-blocking
  send and calls `drop` on a full buffer, so one slow connection can never stall the hub.

---

## The proximity model

`hearRadius` is 320 px. `deliverSay` walks the player map, computes euclidean distance from
the sender, and sends only to those inside it.

The important design decision is **where** that filter runs. It would have been easier to
broadcast every message to everyone and hide the distant ones in the browser. That would
also have been a privacy hole: anything sent over a WebSocket is readable by whoever
receives it, so every "private" conversation on the map would be sitting in every other
player's socket, one devtools tab away. The filter belongs on the server.

---

## Position is a security boundary

Once proximity decides who hears you, **position stops being cosmetic**. A client that can
claim any position can stand next to any conversation and listen.

Originally the server stored whatever position the client reported. Now `applyMove`
re-derives it:

```mermaid
flowchart TB
    IN["move {x, y}"] --> CLAMP["clamp to room bounds<br/>20..1164 × 20..604"]
    CLAMP --> ACCRUE["budget += 200 px/s × 1.6 × elapsed<br/>capped at moveBudgetMax = 24"]
    ACCRUE --> CHECK{"requested distance<br/>exceeds budget?"}
    CHECK -->|no| APPLY["apply the position"]
    CHECK -->|yes| SCALE["scale the step down<br/>to what the budget allows"]
    SCALE --> APPLY
    APPLY --> SPEND["budget -= distance actually moved"]
```

Rather than rejecting an over-long move outright, it moves the player as far toward the
claim as the budget allows — a hard rejection rubber-bands visibly on a lagging link.

### The bug that was in the first version of this

The first implementation computed the allowance **per message**:

```go
reach := playerSpeed*elapsed*speedTolerance + moveSlack   // moveSlack = 24
```

That looks reasonable and is wrong, because the server does not rate-limit `move`. Each
message granted its own 24 px of slack, so a client sending moves in a tight loop bought
24 px per message and could cross the room instantly — defeating the entire protection.

This was found by review rather than by a failing test, so before fixing it the old logic
was rebuilt in a scratch copy and measured, to confirm the hole was real rather than
theoretical. A client sending 400 `move` messages all claiming `x=1100`:

| Version | Where the server put the spammer |
|---|---|
| Per-message slack (before) | **x = 1100** — full teleport across the room |
| Accruing capped budget (after) | **x = 127** — held to walking pace |

The fix makes the allowance a budget that accrues with *elapsed time* and caps, so sending
messages more often gains nothing. That property — the limit is a function of time, not of
message count — is what makes it robust.

---

## Connection hygiene

The original server had no read deadline, no write deadline, and no ping/pong. A half-open
TCP connection would leave a player standing in the room forever, and a stuck write would
block a goroutine indefinitely.

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server

    Note over S: read deadline = now + 60s (pongWait)
    S->>C: ping (every 54s — pingPeriod)
    C-->>S: pong
    Note over S: deadline pushed to now + 60s

    Note over C,S: client's network drops silently
    S->>C: ping
    Note over S: no pong arrives
    Note over S: read deadline expires →<br/>ReadMessage errors → unregister
```

Measured: a client that connects and then never answers a ping is removed from the room
**58 seconds** later.

---

## The client

Vanilla JS on a `<canvas>`, no build step, no framework.

- **The typing gate.** The keydown handler writes every key into a `keys[]` map, so without
  a guard, typing "dad" walks you across the room. A `typing` flag gates movement while the
  chat input has focus. Focusing also *clears held keys*, because the matching keyup arrives
  while input is being ignored and would otherwise leave a key stuck down.
- **Speech bubbles** are canvas-drawn above each character with word wrapping and a 6 s
  fade, keyed by player id. They're populated from the server's echo, never locally.
- **A transcript** in the corner. Cheap to add, and it's the thing you read when a bubble
  doesn't appear — it tells you whether the message arrived at all.
- **The earshot ring**, a dashed circle at `HEAR_RADIUS`. The server is authoritative; the
  ring is a hint, so the two constants must be kept in sync.
- **Delta-time movement** throughout — position changes by `speed × deltaSeconds`, with
  delta clamped to 100 ms so a backgrounded tab doesn't teleport on return.

---

## How it was tested

No browser was available on the host (see below), so verification was done with two Go
harnesses driving real WebSocket connections, plus a final human check in two browser tabs.

The harnesses simulate browsers honestly: they step toward a target at the client's real
speed and send at 20 Hz, so the server sees traffic indistinguishable from a real player.

| Check | Result |
|---|---|
| `welcome` carries id and name | PASS |
| Hears a nearby player | PASS — distance 100 < 320 |
| Sender gets its own echo back | PASS |
| Teleport is clamped by the speed check | PASS — claimed 1100, server has 200 |
| Does not hear a distant player | PASS — distance 1000 > 320, 0 delivered |
| Distant sender still hears itself | PASS |
| `say` flood is rate limited | PASS — sent 40, delivered 5 |
| Blank / control-only text dropped | PASS |
| Move spam can't outrun the speed limit | PASS — 400 moves claiming 1100 → server has 127 |
| Silent client is reaped | PASS — after 58 s |

---

## How it's deployed

Two independent deploys:

```bash
sudo docker compose up -d --build    # Go server → Docker on the laptop, port 8080
npx wrangler deploy                  # client/ → Cloudflare Workers static assets
```

`docker compose` publishes 8080 on the host so the existing `cloudflared` service can reach
it at `http://localhost:8080`; the tunnel maps `chat.kavyan.dev` to that. The client is
served from Cloudflare's edge and connects back to `wss://chat.kavyan.dev/ws`.

The server image is a two-stage build ending in **distroless** — no shell, no curl. That's
why `main.go` implements its own `-health` flag: the Docker `HEALTHCHECK` runs the binary
against its own `/healthz` because there's no shell to curl with.

### Verifying a deploy

Health through the tunnel, then a real WebSocket handshake:

```bash
curl https://chat.kavyan.dev/healthz     # → ok

curl -i --http1.1 \
  -H "Connection: Upgrade" -H "Upgrade: websocket" \
  -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" \
  https://chat.kavyan.dev/ws               # → 101 Switching Protocols
```

A handshake only proves the socket opens. The stronger check is running the test harness
against the deployed server rather than a local one — same assertions, real network path:

```
PASS  welcome carries id and name            A=bd655daa "Velvet Stowaway"
PASS  hears a nearby player                  distance 100 < 320
PASS  sender gets its own echo back
PASS  teleport is clamped by the speed check claimed 1100, server has 200
PASS  does not hear a distant player         distance 1000 > 320, 0 delivered
PASS  distant sender still hears itself
PASS  say flood is rate limited              sent 40, delivered 5
PASS  blank and control-only text dropped
PASS  move spam can't outrun the speed limit 400 moves claiming 1100 → server has 150
```

Worth noting that the numbers shift slightly against production (the spammer reached 150
here versus 127 locally) because the distance budget accrues with *elapsed time*, and the
round trip through Cloudflare is slower than loopback. The bound holds either way, which is
the point of expressing the limit as a function of time rather than of message count.

The two halves currently live at:

| Half | URL |
|---|---|
| Client (Workers static assets) | <https://steamchat.iit2024245.workers.dev> |
| Server (tunnel → homelab) | <https://chat.kavyan.dev> |

### Next hardening step

`ALLOWED_ORIGINS` is unset, so `checkOrigin` accepts WebSocket connections from any
origin. To lock it to the deployed client, add to the `environment:` block in
`docker-compose.yml`:

```yaml
- ALLOWED_ORIGINS=https://steamchat.iit2024245.workers.dev
```

Two things to know before doing it. A wrong value rejects every connection with no
obvious symptom, so verify a handshake immediately after. And it will also reject local
development pages, whose origin is `http://localhost:8000` or a tailnet address — so
either include those in the comma-separated list or leave the variable unset while
iterating.

---

## Problems faced, and how they were resolved

### No Go toolchain, no Docker access

The laptop has no `go` installed, and the Docker socket needs root (the user isn't in the
`docker` group), so neither `go build` nor `docker compose build` was available for
checking the server compiled.

**Resolved** by downloading the Go toolchain into a scratch directory and building from
there, leaving the system untouched. (Minor snag: `curl -O` against `go.dev/dl/...` saved a
75-byte HTML redirect stub instead of the tarball — it needs `-L` to follow the redirect to
`dl.google.com`.)

### A `pkill` that would have taken production down

Cleaning up a test server, the obvious command was:

```bash
pkill -f steamchat-server
```

The test binary was running as `./steamchat-server` and the **production container's**
process as `/steamchat-server`. That pattern matches both — the command would have killed
the live server along with the test one. Caught before running; the test process was killed
by PID instead, and production was confirmed healthy afterwards.

The general lesson: `pkill -f` with a substring is dangerous on a machine where a
development copy and a production copy of the same binary are running side by side.

### A headless laptop, and a firewall that dropped the test URL

The laptop is accessed over SSH via Tailscale and has no `DISPLAY`, so there was no browser
on it to open the client in.

Since both machines are on the same tailnet, the first attempt was to serve the client on
the laptop's tailnet address and browse to it directly. The page hung on "waiting for
100.67.40.71". The static server's own log gave it away — it had logged only local
requests, never one from the browser's address, so the packets were being dropped before
reaching the process. A hang rather than a connection refusal points at a firewall `DROP`
rather than a `REJECT`, and inbound on 8000 isn't permitted.

**Resolved** with SSH port forwarding, which needs no firewall change and no root because
it rides the already-permitted SSH connection:

```mermaid
flowchart LR
    BR["Browser on laptop 2<br/>100.113.237.35"]
    FW{"Host firewall"}
    ST["http.server :8000"]
    GO["steamchat-server :8090"]
    SSHD["sshd :22"]

    BR -.->|"direct to :8000"| FW
    FW -.->|"DROP — request hangs"| ST
    BR -->|"ssh -L 8000 -L 8090"| SSHD
    SSHD -->|"→ localhost:8000"| ST
    SSHD -->|"→ localhost:8090"| GO
```

```bash
ssh -L 8000:localhost:8000 -L 8090:localhost:8090 kavyan@100.67.40.71
# then browse to http://localhost:8000/?port=8090
```

Two forwards are needed because the page and the WebSocket are separate connections.

This also prompted a real improvement rather than a workaround: `config.js` now detects
when the page is served from localhost, a Tailscale CGNAT address, or a private LAN range
and talks to the Go server on that same host, so local testing needs no config edit. A
`?port=` override allows pointing at a specific build. Both are scoped to development
hosts — on the deployed site the override is ignored, so a crafted link can't retarget the
public page at another server.

### Testing against a possibly-stale container

For most of development the container on 8080 ran the pre-feature binary, which has no
`say` handler at all. Testing the new client against it would have shown no bubbles and
looked exactly like a client bug — a slow thing to diagnose from the browser side.

Because rebuilding the container needs sudo, the new build was instead run on a spare port
and reached with `?port=8090`, which keeps the live service untouched and removes any
ambiguity about which binary is answering. That ambiguity is the real hazard: "which
version is actually running" is worth making explicit rather than assuming, and a process
start time (`ps -o lstart`) is a quick way to check.

### `go.sum` appeared

`go mod tidy` generated a `go.sum` that hadn't been in the repo. It was kept: the Docker
build now verifies module checksums, and the Dockerfile's own comment had already
anticipated committing it.

---

## What's next: proximity voice

The server work for voice is small — the hub gains one relay case for
`{"type":"signal","to":…}` and forwards opaque SDP/ICE payloads between peers without
parsing them. Almost all the difficulty is in the browser: a peer connection mesh, an
audio graph with distance-based gain and stereo panning, hysteresis so someone pacing on
the earshot boundary doesn't thrash connections open and closed, and a deterministic
tie-break on who sends the offer so both peers don't offer at once.

**WebRTC media is peer-to-peer and never transits the laptop**, so the homelab's only job
stays signalling — far less work than the 20 Hz position broadcast it already handles.

The one piece that cannot live behind the tunnel is **TURN**: public-hostname tunnel
ingress carries HTTP and WebSocket, while TURN needs raw UDP on a public address. TURN is
only a fallback for peer pairs that can't connect directly (both behind restrictive NAT),
so voice can ship on STUN alone and add it later — via Cloudflare's managed TURN, or
`coturn` on a forwarded port if the ISP isn't behind CGNAT.
