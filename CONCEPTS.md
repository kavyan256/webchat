1. delta time movement
2. lock-free shared state: one goroutine owns the maps, everyone else sends on channels
3. token bucket rate limiting, kept on the struct only one goroutine touches
4. server-side authority: never trust a client's position when position decides who can hear you
5. filtering recipients on the server, because anything on the wire is readable by whoever receives it
6. WebSocket keepalive: ping/pong plus read deadlines, or half-open connections become ghosts
7. input focus as a mode switch — gating game keys while a text field has focus
