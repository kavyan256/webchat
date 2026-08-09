# Proximity voice

How proximity **voice** was added on top of the existing text chat — the design decisions,
every edit made, and why each one was made that way.

This is the companion to [Proximity chat](proximity-chat.md), which covers the text layer
and explains why text shipped first.

---

## The decision: peer-to-peer mesh, not a server mixer

There are two ways to move audio between browsers, and the choice shapes everything else.

**Option A — route audio through the Go server (SFU/MCU).** Every client uploads its
microphone to the server; the server forwards (SFU) or mixes (MCU) and sends the result
back down. This is how Discord and Zoom work, and it scales to large rooms because each
client has exactly one upstream and one downstream.

**Option B — WebRTC mesh.** Browsers connect directly to each other. The Go server only
relays the handshake (SDP offers/answers and ICE candidates) and never sees a single audio
packet. Each client holds one peer connection per person it can hear, so connection count
grows as N² across the room.

**Mesh was chosen.** The reasoning, in order of weight:

- **Proximity already bounds N.** The N² objection to mesh assumes everyone hears everyone.
  Here `hearRadius` is 320px in a 1280px-wide room, so a client only ever holds peer
  connections to the handful of people standing near it. The feature's core constraint is
  also its scaling fix.
- **The homelab laptop is a bad place to put an audio pipeline.** All traffic already
  funnels through a single `cloudflared` tunnel on one laptop. Routing raw audio through it
  turns a low-bandwidth signalling service into a real-time media server sharing a home
  uplink — and every packet takes a detour through the house instead of going browser to
  browser.
- **It keeps the Go server small and dependency-free.** An SFU means adding Pion, RTP
  handling, jitter buffers and codec plumbing. Mesh means the server relays a few JSON
  blobs it never has to understand. That matches the existing hub, which is ~500 lines with
  one dependency.
- **Latency.** Direct peer paths avoid the browser → Cloudflare → laptop → Cloudflare →
  browser round trip. For conversation, latency is the whole product.

The accepted cost is upload bandwidth: a client talking to 5 neighbours encodes and sends 5
copies of its microphone. At Opus voice bitrates (~30 kbps) that's ~150 kbps up, which is
fine. If rooms ever get crowded enough to hurt, the fix is an SFU, not a bigger mesh.

---

## The security rule this feature must not break

The existing text chat has one hard invariant, documented in `CLAUDE.md` and enforced in
`deliverSay`:

> **Recipient filtering happens on the server, never in the browser.** Broadcasting
> everything and hiding it client-side would put every private conversation on the wire for
> anyone reading their own socket.

Voice has to honour the same rule, and mesh makes that *easier* than it looks — audio flows
directly between peers, so there is no broadcast to leak from. But it moves the boundary:

**The server must decide who is allowed to signal whom.** If any client could send an SDP
offer to any other client, an attacker could stand across the map, negotiate a peer
connection with someone out of earshot, and listen to a conversation they should not be
able to hear. That's exactly the eavesdropping hole `hearRadius` closes for text, reopened
through a different door.

So proximity is enforced on the **signalling relay**: the hub checks the distance between
sender and target before forwarding any voice message, and refuses to introduce two players
who are not in earshot. Position is already validated server-side by `applyMove` (a client
cannot teleport), so the distance check rests on trustworthy coordinates.

---

## Changes

Each edit is recorded here as it is made, with the reasoning.

### 1. `server/main.go` — voice earshot constant with hysteresis

Added alongside the existing `hearRadius`:

```go
// Voice uses the same earshot as text, plus hysteresis: peers connect at
// hearRadius and are only torn down past voiceDropRadius. Without the gap,
// standing exactly on the boundary would renegotiate a peer connection every
// few frames, and each renegotiation is an audible gap.
voiceDropRadius = hearRadius + 60
```

**Why a second, larger radius.** Text is a discrete event — a message is either delivered or
it isn't, and a player hovering on the boundary just sees some lines arrive and some not.
Voice is a *continuous session*. Connecting and disconnecting use the same threshold, so a
player standing near the edge (or jittering by a pixel per frame) would cross it repeatedly
and cause a connect/teardown cycle on every crossing. A WebRTC handshake takes hundreds of
milliseconds and produces an audible dropout, so that flapping is not cosmetic — it makes
the person unintelligible.

The two-threshold fix is standard hysteresis, the same idea as a thermostat's deadband:
peers **connect** at 320px and only **drop** past 380px. Inside the 60px gap, whatever state
the connection is already in persists. Crossing the boundary now requires walking a real
distance in one direction rather than trembling on a line.

`hearRadius` itself was left unchanged so voice and text share one notion of earshot — the
dashed ring drawn on the canvas keeps meaning the same thing for both.

### 2. `server/main.go` — the `voiceMsg` type

```go
type voiceMsg struct {
	client  *Client
	kind    string          // "offer" | "answer" | "ice"
	to      string          // target player id
	payload json.RawMessage // SDP or ICE candidate, opaque to us
}
```

**Why `json.RawMessage` for the payload.** The server has no reason to understand SDP or
ICE, and every reason not to: parsing it would mean tracking WebRTC's format in Go, and the
format would then have to be updated whenever browsers change what they emit. `RawMessage`
holds the bytes verbatim and re-emits them on the way out, so the hub stays a dumb pipe. It
still costs nothing in safety — `encoding/json` has already validated that the bytes are
well-formed JSON before they land here.

**Why `to` is a single id rather than a broadcast.** WebRTC handshakes are inherently
one-to-one. Sending an offer to everyone nearby would create duplicate peer connections and
leak one player's session details to bystanders.

### 3. `server/main.go` — `voice` channel on the hub

Added a `voice chan voiceMsg` (buffered 256, matching `moves` and `says`), its `make` in
`newHub`, and a `case m := <-h.voice: h.relayVoice(m)` arm in `run`.

**Why a channel and not a lock.** This is the codebase's existing rule, stated in
`CLAUDE.md`: one goroutine owns all shared state, so every mutation arrives over a channel
and there are no mutexes. Voice relay needs to read `h.players` (for the proximity check)
and `h.clients` (to find the target), so it has to run on the hub goroutine like everything
else.

### 4. `server/main.go` — `relayVoice`, the proximity gate

The core of the feature. Placed directly next to `deliverSay`, because the two functions
enforce the same rule at different doors.

It refuses to forward when: the sender or target is unknown, the target is the sender
(a loopback peer connection is just feedback), or the two are further apart than
`voiceDropRadius`.

**Why the check is on the introduction.** In a mesh the audio never reaches this server, so
unlike text there is no broadcast that could leak. The exposure moves to the handshake: if
any client could offer a peer connection to any other, someone could stand across the map,
negotiate a direct audio link with a player well out of earshot, and listen to a
conversation they should not hear — reopening the exact hole `hearRadius` closes for text.
The introduction is the only part of a mesh the server controls, so that is where the rule
goes.

**Why this check can be trusted.** It rests on `p.X`/`p.Y`, which `applyMove` already
re-derives server-side with a speed budget. A client cannot claim to be next to its victim.
This is the payoff for the existing anti-teleport work: voice inherits it for free.

**Why it uses `voiceDropRadius` rather than `hearRadius`.** Mid-handshake ICE candidates
must not be dropped because the pair drifted a few pixels apart while the offer was in
flight — that would leave a half-negotiated connection that never completes. Starting a call
still requires true earshot; see the neighbour list below.

### 5. `server/main.go` — `voiceNeighbors` and per-client `broadcastState`

The client also needs to know *whom to call*. `voiceNeighbors` computes, for one player, the
ids within `hearRadius`, and it now rides along on each `state` message as a `voice` field.

**Why the server decides the peer list.** "Who may I call" is the same authority question as
"who may hear me". If the browser picked its own peers from the positions it sees, the
proximity rule would live in client code, where it can be edited — the exact mistake
`CLAUDE.md` warns against for `deliverSay`. `relayVoice` would still block the attempt, but
the client should never be the one deciding.

**Why it's attached to `state` instead of its own message.** A client acts on positions and
the peer list together; delivering them in one message means they can never disagree about
which instant they describe.

**The cost, and why it's accepted.** `broadcastState` previously marshalled one JSON blob and
sent the same bytes to everyone. The neighbour list is per-player, so it now marshals once
per client — O(clients) marshals and an O(clients²) distance scan per tick. For a room of
this size that is negligible, and the alternative (a separate voice-peers message on its own
schedule) trades it for a synchronisation bug. If the room ever grows large enough to
matter, the fix is a spatial grid, not moving the rule back to the client.

**Note on connect vs. drop asymmetry:** the neighbour list uses `hearRadius` while
`relayVoice` allows up to `voiceDropRadius`. That is the hysteresis from edit 1 expressed in
code — you must be genuinely within earshot for a call to be *started*, but an
already-running one is tolerated slightly beyond it.

### 6. `server/main.go` — separate rate limit for signalling

Added `voiceRate = 25` / `voiceBurst = 60`, a `voiceTokens`/`voiceRefill` pair on `Client`,
and `allowVoice()` mirroring `allowSay()`.

**Why not reuse the `say` bucket.** `say` allows 2/sec bursting to 5 — sized for a human
typing. Signalling is machine-paced: one honest handshake emits a dozen-odd ICE candidates
within a second, and connecting to several neighbours at once multiplies that. Reusing the
chat bucket would rate-limit legitimate handshakes into failure while doing nothing useful.

**Why it's still limited at all**, and why in `readPump` rather than the hub: unchanged
reasoning from `say`. These fields belong to one client and are touched only by its own
goroutine, so there is no race, and a flooding client never reaches the shared channel.

### 7. `server/main.go` — `readPump` handling, with a kind whitelist

```go
switch msg.Kind {
case "offer", "answer", "ice":
default:
    continue // Unknown kind; don't relay arbitrary types between clients.
}
```

**Why whitelist rather than pass through.** `relayVoice` forwards `kind` verbatim to another
browser. Without this, the hub becomes a general-purpose message bus between users: a client
could send any `kind` with any payload to any player in range and have the server deliver
it. Accepting only the three WebRTC verbs keeps the relay to its stated job. Messages with
an empty `to` or payload are dropped for the same reason.

### 8. `server/main.go` — `maxMessageSize` raised to 16 KB

Was 1024 bytes.

**Why it had to change.** An SDP offer listing the browser's codecs, ICE options and DTLS
fingerprint runs to several kilobytes. At 1 KB the read limit would sever the connection the
moment voice was enabled — and as a `SetReadLimit` violation it closes the whole socket, so
the symptom would have been "enabling my mic disconnects me", with nothing pointing at
message size.

**Why this doesn't weaken chat.** `say` is independently capped at `maxSayRunes` (240) by
`sanitizeText`, so text length is unaffected by this ceiling. The limit exists to stop a
client allocating unbounded memory, and 16 KB still does that.

### 9. `server/main.go` — `send` buffer 32 → 128

**Why.** `sendTo` drops any client whose send buffer is full, deliberately, so one slow
consumer can't stall the hub. Relayed ICE bursts now land on top of the steady 20 Hz state
stream, and 32 slots was close enough to that combined burst to risk dropping a healthy
client mid-handshake. That failure would present as a broken microphone rather than a
network problem, which is a bad thing to have to debug. The drop behaviour is unchanged —
only the threshold moved.

### 10. `client/voice.js` — new file, the whole WebRTC layer

A single IIFE exposing a `VOICE` object. **Why a separate file:** `main.js` is a game loop,
and peer lifecycle, an audio graph and signalling would double its length with unrelated
concerns. **Why an IIFE and not a module:** the project has no build step and loads plain
`<script>` tags; `type="module"` would change loading semantics for no gain here.

Notable decisions inside:

**STUN only, no TURN.** `stun:stun.l.google.com:19302` lets peers discover their public
address, which is enough for most home networks to connect directly. TURN — a relay for
peers behind symmetric NAT that can't be introduced — is deliberately out of scope: it means
running and paying for a relay server with real bandwidth, which contradicts the reason mesh
was chosen. The consequence is honest: a small fraction of network pairs will fail to
connect, and their peer connection ends in `failed` rather than silently hanging.

**Volume: linear falloff, not inverse-square.** Real sound follows an inverse-square law,
which in a 1280px room drops to near-silence within a few steps and makes conversation
frustrating. The curve is instead flat within `FULL_VOLUME_RADIUS` (90px, so people standing
together are simply at full volume) then ramps linearly to zero at 320px.

**Why the fade ends exactly at `hearRadius`.** The client's silence point is the same number
as the server's relay cutoff. If the client faded out at a shorter distance, people would go
silent while the server still relayed them; if it faded later, a voice would be cut off
mid-word at full volume when the server dropped the pair. Matching them makes leaving earshot
a smooth fade — which is the entire feel of proximity chat.

**Stereo panning by relative x.** Clamped to ±0.8 rather than full ±1, because hard-panned
audio on headphones is disorienting; it should suggest a direction, not move someone entirely
into one ear.

**Gain changes use `setTargetAtTime`, never `.value =`.** This runs 20× a second as people
walk; assigning gain directly produces a step discontinuity in the waveform, which is an
audible click each time.

**The muted `<audio>` element.** Each peer's stream is attached to an `Audio` element that is
itself muted, in addition to going through the Web Audio graph. This looks redundant and
isn't: several browsers won't pull data from a WebRTC stream that is only connected to a
Web Audio graph, so without the element the graph receives silence. The element keeps the
stream flowing; the audible copy is the graph's.

**Glare handling (the "polite peer" pattern).** If two players walk into range
simultaneously, both may send an offer at the same instant, and a naive implementation has
both roll back forever so no call is ever established. The tiebreak is `myId > id`: string
comparison of the two ids gives both browsers the same answer with no extra round trip. The
polite peer accepts the incoming offer and abandons its own; the impolite one ignores the
incoming offer and lets its own stand.

**Echo cancellation, noise suppression and auto gain are all requested** on
`getUserMedia`. Beyond being what makes a laptop mic tolerable, `echoCancellation` is what
stops two tabs on one machine from howling — which matters because that is exactly how this
gets tested.

**`disable()` calls `track.stop()`.** Merely dropping the peer connections would leave the
microphone open and the browser's recording indicator lit after the user clicked "leave
voice". Stopping the tracks means "leave voice" actually releases the microphone.

**Mute disables the outgoing track** rather than turning down remote gain — muting must stop
audio being *transmitted*, not send it and politely ask the other end not to play it.

### 11. `client/main.js` — wiring

- **`welcome`** → `VOICE.setMyId`, needed for the glare tiebreak.
- **`state`** → `VOICE.syncPeers(msg.voice, remotePlayers, {x, y})`. The server's `voice`
  array is passed through untouched; positions are used only for volume. Our own position
  comes from the local variables rather than the server's echo, since it's a frame fresher
  and volume should track what the player sees.
- **`voice`** → `VOICE.handleSignal`.
- **socket `close`** → `VOICE.reset()`. Signalling rides this socket, so surviving peer
  connections can't be repaired or renegotiated; the reconnect brings a new id and a fresh
  neighbour list anyway.
- **HUD**: join/leave and mute buttons, with peer counts in the button tooltip because
  "joined but 0 nearby" and "2 nearby but silent" are entirely different faults.
- **`M` to mute**, placed inside the existing `typing` gate, so pressing "m" mid-message
  types an "m" instead of silently muting you. Buttons `blur()` after click for the same
  class of reason — a focused button would swallow later space/arrow presses that should
  move the player.

**Why enabling voice is behind a click.** Both `getUserMedia` and `AudioContext` require a
user gesture; an `AudioContext` constructed outside one starts suspended and plays nothing,
with no error to explain it. The permission prompt also has to be a deliberate act.

### 12. `client/index.html`, `client/style.css`

Added the control buttons, the `M to mute` hint, and `<script src="voice.js">` **before**
`main.js` — `main.js` calls `VOICE.init()` at load time, so the order is a real dependency
and is commented as such. CSS reuses the existing panel/amber tokens; amber marks live state,
consistent with `#whoami`.

---

## Testing

Voice is hard to test alone — the problem `docs/proximity-chat.md` predicted. What was
verifiable without a second person and a second network was verified.

**Unit tests (`server/voice_relay_test.go`)** — run with `go test ./...`:

| Test | What it protects |
| --- | --- |
| `TestVoiceNeighborsRespectsEarshot` | the peer list only ever contains players in earshot |
| `TestRelayVoiceBlocksDistantPeers` | **the eavesdropping guard** — a distant offer is not forwarded, and the same offer succeeds once the sender walks into range |
| `TestRelayVoiceRejectsSelfCall` | no loopback peer connection |
| `TestAllowVoiceHandlesIceBurst` | a 40-candidate burst passes the voice bucket, and would *not* have passed the `say` bucket — i.e. the separate limiter is load-bearing |

**End-to-end (`server/e2e_test.go`, build tag `e2e`)** — two real WebSocket clients against a
running server:

```bash
PORT=8099 go run .                      # one shell
go test -tags e2e -run EndToEnd -v .    # another
```

All five steps pass: neighbours appear when co-located, an offer relays in earshot, the
neighbour list empties after walking away (respecting the server's own speed limit), a
distant offer is **not** delivered, and an unknown `kind` is refused. It's behind a build tag
because it needs that server on :8099, so plain `go test ./...` stays fast and hermetic.

**Client logic** was exercised headlessly with stub `RTCPeerConnection`/`AudioContext`
objects (harness kept in the scratchpad, not committed): peers are created and closed on the
server's say-so, an offer is sent, a peer whose position is known but who is *absent from the
server's list is never dialled*, the polite peer answers correctly under glare, and
`disable()` releases everything. The volume curve was checked separately — monotonic, no NaN,
1.0 at 0px, and exactly 0.0 at 320px, matching the server's cutoff.

**Not tested, and honestly so:** real audio between two machines, NAT traversal, and browser
autoplay behaviour. Those need two people on two networks. The first live test is where the
STUN-only decision will show up if it's going to.

---

## Deploying

The client is static, so it ships as-is:

```bash
npx wrangler deploy                      # needs CLOUDFLARE_API_TOKEN
```

The server needs a rebuild, since the protocol changed:

```bash
sudo docker compose up -d --build
sudo docker compose logs -f server
```

**Order matters, briefly.** The new client sends `voice` messages an old server ignores, and
the new server's extra `state` field an old client ignores — so either order degrades to
"text works, voice doesn't" rather than breaking. Deploy the server first to keep that window
short.

**One deployment caveat:** WebRTC requires a secure context. The Cloudflare-served site is
HTTPS and fine; a dev page opened over plain `http://` on a LAN IP will have no
`navigator.mediaDevices` at all, and voice will fail at the button. `localhost` is exempt
from this rule, so local testing works.

---

## Bug: connected peers, no sound

First live test: text worked, voice didn't. Worth recording because the fix was one line
and finding it took a real browser.

**Ruling things out.** Signalling was fine — a probe with a browser `Origin` header against
the deployed server showed the two clients being introduced and an offer relayed
cross-origin. So the server was exonerated and the fault was client-side.

**Reproducing it.** Two headless Chrome instances with `--use-fake-device-for-media-stream`,
driven by Playwright against the live site. That immediately showed the negotiation
succeeding — both peers reached `connectionState: connected`, `ontrack` fired on both sides,
and the tooltip read "1/1 peers connected". So WebRTC was working and the problem was
downstream of it, in the audio graph.

**The measurement that found it.** Probing the graph from inside the page:

```
gainValue: 1          ctxState: "running"     energyPeak: 0.177
track.muted: true     audioElsInDom: 0
```

Audio was arriving with real energy, and gain was at full — but `audioElsInDom: 0`.

**The cause.** `buildAudioGraph` created the `<audio>` element with `new Audio()` and never
attached it to the document. A detached element isn't treated by the browser as playing
media, so it doesn't keep the stream being pulled — which is the exact job that element
exists to do. The comment above it described the right reason and the code didn't implement
it. `track.muted: true` was the browser saying so.

**The fix** — append it (hidden), and remove it in `closePeer` so peers don't leak nodes:

```js
audio.style.display = 'none';
document.body.appendChild(audio);
```

**Verified after the fix**, same two-browser harness: `connected: 1`, `audioEls: 1`, receiver
track `muted: false`, and `getStats()` reporting ~596 packets / 35 KB of inbound RTP audio on
both sides. Real audio, measured, not inferred.

**What this says about the earlier testing.** The headless harness stubbed `Audio` as a bare
object, so a detached element looked identical to an attached one — the mock couldn't
express the difference that mattered. Stubs verify *your* logic; only a real browser verifies
your assumptions about the platform. The volume curve and peer reconciliation tests were
still worth having, they just couldn't have caught this.

---

## The speaking indicator

Added after voice still failed in real use while passing every automated check. Its purpose
is diagnostic before it is decorative: **it shows where in the chain audio stops**, so
"voice doesn't work" becomes a specific, answerable question.

Two things are metered separately, and the separation is the whole design:

- **Your own microphone**, tapped straight off `getUserMedia`. If this bar moves when you
  speak, capture and permissions are fine and the fault is downstream. If it doesn't, the
  problem is your mic or the browser's device selection, and nothing about the network is
  worth investigating yet.
- **Each peer's incoming audio**, tapped **before** the distance gain node. This reports
  what they are actually sending, not how loud they end up after falloff — so "they're
  talking but you're too far away" stays distinguishable from "nothing is arriving".

`levels()` also returns each peer's `connectionState` and the current gain, which is what
lets the panel separate the three failure modes that otherwise all present as silence:

| What you see | What it means |
| --- | --- |
| Peer row shows `connecting` / `failed` in red | ICE never completed — the STUN-only setup couldn't traverse the NAT. This is the known no-TURN limitation. |
| Row is connected, meter flat while they talk | Connected but no audio arriving — their capture or encoding side. |
| Meter moves but is drawn dim | Audio *is* arriving, gain is near zero: you're out of earshot. Walk closer. |
| Meter moves, bright, still no sound | Audio reaching the graph but not the speakers — output device or OS volume. |

On the characters themselves, arcs radiate above the head, scaled by measured level. They're
driven by the analyser rather than by "is connected", so the indicator can never claim
someone is speaking when no sound is flowing — that would defeat the point of having it.

Levels are read once per frame in `drawGame` and shared between the panel and the arcs, so
each frame draws one consistent instant. `sqrt` compresses the scale in both places: speech
peaks are spiky, and a linear bar flickers rather than reads.

The local meter is deliberately **not** connected to `ctx.destination`. Routing your own
microphone to your own speakers is immediate feedback howl.

---

## Bug: audible on desktop, silent on mobile

Second live failure, and the speaking indicator earned its keep immediately: the arcs
appeared and the meters moved, but nothing could be heard. Those arcs are drawn from
measured audio energy, so they proved audio was arriving and flowing through the Web Audio
graph. That eliminated the network, the peer connection and the far end's microphone in one
observation, and pointed at the last hop: graph → speakers.

**The cause.** The original design played through the Web Audio graph
(`source → gain → panner → destination`) and kept a **muted** `<audio>` element alongside,
purely to make the browser keep pulling from the stream. That works on desktop. It does not
work on mobile: iOS in particular will not route a `MediaStreamAudioSourceNode` built from a
*remote* WebRTC stream to the speakers. The graph runs, analysers read real energy, and
nothing is audible — precisely the reported symptom. The only element that could have made
sound was the one deliberately muted.

**The fix.** Invert the roles. The `<audio>` element is now the audible path, and the Web
Audio graph is analysis only:

- `audio.muted = true` is gone; distance falloff is applied to `audio.volume` instead of a
  gain node.
- The analyser is still fed from the stream, so the meters and speaking arcs are unchanged.
- The analyser is pointedly **not** connected to `ctx.destination`. Connecting it would play
  every peer a second time — at full volume with no falloff — on desktop browsers where the
  graph does work.

**What this costs.** Stereo panning by relative position is gone: `HTMLMediaElement` has a
volume but no pan. It was cosmetic, and paying for it with silence on half the devices is a
bad trade. `.volume` also has no scheduled-ramp API, so the smoothing `setTargetAtTime` gave
for free is now a hand-rolled exponential step toward the target, clamped to `0..1` because
floating-point drift outside that range makes the setter throw.

**Verified on desktop** (the platform that was already working, since this change could
easily have broken it): one audio element per peer, `muted=false`, `paused=false`, volume
`1.000` when co-located, `0.348` at ~240px, and the element removed entirely when the peer
walks out of earshot. One element per peer means no doubled audio.

**A note on the debugging.** Several probes during this fix reported `audioEls=0` and
`connected=0` and looked like a regression in the change itself. They were polling before
`ontrack` had fired — the connection simply takes longer than the fixed delay I had guessed.
Replacing the sleep with `waitForFunction(...)` on the element's existence made the results
stable and correct. Worth recording because the false signal was convincing, and nearly sent
the fix in the wrong direction.

---

## Known limitations

- **No TURN server**, so peers behind symmetric NAT on both ends won't connect. Their peer
  connection reaches `failed` and is torn down; text still works.
- **Mesh scaling.** Fine at proximity-limited numbers; a crowd standing in one spot means
  every pair connected. The fix would be an SFU, not a larger mesh.
- **Remote players are drawn standing** and there is no speaking indicator, so there's no
  visual cue for who is talking. That's the obvious next improvement.
- **`ALLOWED_ORIGINS` is still empty**, unchanged by this work but worth more now: voice
  signalling flows through the same socket.
