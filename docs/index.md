# steamchat

A 2D proximity chat world. Anyone who opens the site spawns as a character inside a moving
vehicle, walks around with the arrow keys, and talks to whoever is standing near them —
walk away mid-sentence and you stop hearing each other.

The long-term goal is proximity **voice**. Text chat shipped first because it can be tested
alone in two browser tabs, it proves out the shared proximity layer that voice will reuse,
and it stays as the fallback for anyone who denies microphone access.

**Live:** <https://steamchat.iit2024245.workers.dev>

## Tech stack

- **Client:** vanilla JS + `<canvas>`, no build step, deployed as static assets to
  Cloudflare Workers
- **Server:** Go, `gorilla/websocket`, running in Docker on a homelab laptop
- **Ingress:** Cloudflare Tunnel (`cloudflared`) → `chat.kavyan.dev`

## Documentation

- **[Proximity chat](proximity-chat.md)** — how the feature works, how it's deployed, and
  the problems hit along the way (including a position-spoofing hole found in review).

## Running locally

Start the server:

```bash
sudo docker compose up -d --build
```

Serve the client and open it:

```bash
python3 -m http.server 8000 --directory client
```

Then browse to `http://localhost:8000`. The client auto-detects localhost, Tailscale and
private LAN hosts and talks to the Go server on that same host — no config edit needed.
Append `?port=8090` to point a page at a server on a different port.

If the machine is headless (SSH, no browser), forward both ports and use your own browser:

```bash
ssh -L 8000:localhost:8000 -L 8080:localhost:8080 kavyan@<host>
```

## Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/healthz` | Health check, returns `ok` |
| GET | `/ws` | WebSocket — movement and proximity chat |

Nothing serves the client from the Go server; `/` returns 404 by design.
