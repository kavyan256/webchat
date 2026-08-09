1. delta time movement
2. lock-free shared state: one goroutine owns the maps, everyone else sends on channels
3. token bucket rate limiting, kept on the struct only one goroutine touches
4. server-side authority: never trust a client's position when position decides who can hear you
5. filtering recipients on the server, because anything on the wire is readable by whoever receives it
6. WebSocket keepalive: ping/pong plus read deadlines, or half-open connections become ghosts
7. input focus as a mode switch — gating game keys while a text field has focus
8. WebRTC mesh signalling: the server relays SDP/ICE it never parses, and audio never touches it
9. proximity as an authorization rule for *introductions*, not just for delivery — in a mesh, gating who may be introduced is the only lever the server has
10. hysteresis (two thresholds) for anything that connects and disconnects, so a boundary can't be flapped
11. the polite-peer pattern: resolving simultaneous WebRTC offers by comparing ids, with no extra round trip
12. rate limits must match the shape of the traffic — human-paced typing and machine-paced ICE bursts need separate buckets
13. Web Audio: ramp gain with setTargetAtTime instead of assigning .value, or every change is an audible click
14. client-side falloff must end exactly where server-side delivery stops, or voices cut off mid-word
