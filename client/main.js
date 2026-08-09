const canvas = document.getElementById('mycanvas');
const ctx = canvas.getContext('2d');
ctx.imageSmoothingEnabled = false; // keep pixel art crisp when scaled

//game variables
let x = 100;
let y = 300; // one floor for now, but sent to the server so adding floors needs no protocol change
const size = 96;
const speed = 200;
const wallThickness = 20;

// How far your voice carries. The server enforces this when picking who receives a
// message (see deliverSay in server/main.go); the ring we draw is only a hint, so
// keep the two numbers in sync.
const HEAR_RADIUS = 320;

// Mana Seed Character Base (char_a_p1) sprite sheet: 512x512, 8x8 grid of 64x64 frames.
// Rows 0-3: standing frames facing down/left/right/up (col 0 of each row).
// Rows 4-7: walk cycle facing down/left/right/up, 6 walk frames (cols 0-5) + 2 run frames (cols 6-7).
const spriteSheet = new Image();
spriteSheet.src = 'assets/sprites/char_a_p1_0bas_humn_v01.png';
const FRAME_SIZE = 64;
const DIR_ROW = { down: 0, up: 1, left: 3, right: 2 };
const WALK_FRAME_COUNT = 6;
const WALK_FRAME_TIME = 135; // ms per walk frame, per the asset's animation timing guide

let facing = 'right';
let walkFrame = 0;
let walkTimer = 0;

// Other players, keyed by server-assigned id. Populated from server "state" messages.
const remotePlayers = new Map();

// Speech bubbles, keyed by player id: { text, until }. Our own messages land here too,
// because the server echoes them back to us.
const bubbles = new Map();
const BUBBLE_MS = 6000;
const BUBBLE_FADE_MS = 600;

// ---- drawing ---------------------------------------------------------------

// Draw one character from the sprite sheet at world position px.
// moving -> use the walk row + walkFrame; otherwise the standing frame.
function drawCharacter(px, dir, moving, frame) {
    if (spriteSheet.complete && spriteSheet.naturalWidth > 0) {
        const row = DIR_ROW[dir] ?? DIR_ROW.right;
        const col = moving ? frame : 0;
        const srcY = (moving ? row + 4 : row) * FRAME_SIZE;
        const srcX = col * FRAME_SIZE;
        ctx.drawImage(spriteSheet, srcX, srcY, FRAME_SIZE, FRAME_SIZE, px, y, size, size);
    } else {
        ctx.fillStyle = 'blue';
        ctx.fillRect(px, y, size, size);
    }
}

// Speaking indicator: expanding arcs above the head, brighter and wider the louder the
// person is. Drawn from the measured audio level rather than from "is connected", so it
// only appears when sound is genuinely flowing — which is what makes it a diagnostic and
// not just decoration.
const SPEAKING_THRESHOLD = 0.02; // below this is room noise, not speech

function drawSpeaking(px, py, level) {
    if (level < SPEAKING_THRESHOLD) return;
    // Compress the range: speech peaks are spiky, and a linear scale makes the ring
    // flicker. sqrt makes quiet speech clearly visible without loud speech pinning it.
    const strength = Math.min(1, Math.sqrt(level / 0.35));

    ctx.save();
    ctx.strokeStyle = `rgba(232, 176, 96, ${0.35 + 0.55 * strength})`;
    ctx.lineWidth = 2;
    for (let i = 0; i < 3; i++) {
        const r = 9 + i * 5 + strength * 7;
        // Arcs open to the right, like radiating sound.
        ctx.beginPath();
        ctx.arc(px, py, r, -0.9, 0.9);
        ctx.stroke();
    }
    ctx.restore();
}

function drawNameLabel(px, py, name) {
    if (!name) return;
    ctx.save();
    ctx.font = '13px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillStyle = 'rgba(20,18,16,0.7)';
    const w = ctx.measureText(name).width + 10;
    ctx.fillRect(px - w / 2, py - 14, w, 16);
    ctx.fillStyle = 'rgba(244,239,230,0.85)';
    ctx.fillText(name, px, py);
    ctx.restore();
}

// Split text into lines that fit maxWidth. Assumes ctx.font is already set.
function wrapText(text, maxWidth) {
    const lines = [];
    let line = '';
    for (const word of text.split(' ')) {
        const candidate = line ? line + ' ' + word : word;
        if (ctx.measureText(candidate).width <= maxWidth || !line) {
            line = candidate;
        } else {
            lines.push(line);
            line = word;
        }
    }
    if (line) lines.push(line);
    return lines;
}

function roundRect(bx, by, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(bx + r, by);
    ctx.arcTo(bx + w, by, bx + w, by + h, r);
    ctx.arcTo(bx + w, by + h, bx, by + h, r);
    ctx.arcTo(bx, by + h, bx, by, r);
    ctx.arcTo(bx, by, bx + w, by, r);
    ctx.closePath();
}

// Draw a bubble whose bottom tip sits at (px, py).
function drawBubble(px, py, text, alpha) {
    const maxWidth = 230;
    const lineHeight = 19;
    const padX = 10;
    const padY = 7;

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.font = '15px system-ui, sans-serif';
    ctx.textBaseline = 'top';

    const lines = wrapText(text, maxWidth);
    const textWidth = Math.max(...lines.map((l) => ctx.measureText(l).width));
    const w = Math.min(maxWidth, textWidth) + padX * 2;
    const h = lines.length * lineHeight + padY * 2;
    const bx = Math.round(px - w / 2);
    const by = Math.round(py - h - 6);

    ctx.fillStyle = 'rgba(20,18,16,0.9)';
    roundRect(bx, by, w, h, 8);
    ctx.fill();

    // tail
    ctx.beginPath();
    ctx.moveTo(px - 6, by + h);
    ctx.lineTo(px, by + h + 7);
    ctx.lineTo(px + 6, by + h);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = '#f4efe6';
    ctx.textAlign = 'left';
    lines.forEach((l, i) => ctx.fillText(l, bx + padX, by + padY + i * lineHeight));
    ctx.restore();
}

// Returns 0 when the bubble has expired, ramping down over the last BUBBLE_FADE_MS.
function bubbleAlpha(entry, now) {
    const left = entry.until - now;
    if (left <= 0) return 0;
    return Math.min(1, left / BUBBLE_FADE_MS);
}

function drawBubbleFor(id, px, py, now) {
    const entry = bubbles.get(id);
    if (!entry) return;
    const alpha = bubbleAlpha(entry, now);
    if (alpha <= 0) {
        bubbles.delete(id);
        return;
    }
    drawBubble(px, py, entry.text, alpha);
}

//draw game
function drawGame(now) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    //walls
    ctx.fillStyle = 'gray';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    //floor
    ctx.fillStyle = 'lightgray';
    ctx.fillRect(wallThickness, wallThickness, canvas.width - 2 * wallThickness, canvas.height - 2 * wallThickness);

    //earshot ring — shows who is close enough to hear you
    ctx.save();
    ctx.strokeStyle = 'rgba(90,80,70,0.35)';
    ctx.setLineDash([6, 8]);
    ctx.beginPath();
    ctx.arc(x + size / 2, y + size / 2, HEAR_RADIUS, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    // Audio levels for the speaking indicators, sampled once per frame so every
    // character is drawn from the same instant.
    const levels = VOICE.levels();
    const peerLevels = new Map(levels.peers.map((p) => [p.id, p.level]));

    //other players (drawn standing; we don't track their animation state)
    for (const p of remotePlayers.values()) {
        drawCharacter(p.x, p.facing, false, 0);
        drawSpeaking(p.x + size / 2, p.y + 4, peerLevels.get(p.id) || 0);
        drawNameLabel(p.x + size / 2, p.y, p.name);
        drawBubbleFor(p.id, p.x + size / 2, p.y - 18, now);
    }

    //this player
    const isMoving = !typing && (keys['arrowright'] || keys['d'] || keys['arrowleft'] || keys['a']);
    drawCharacter(x, facing, isMoving, walkFrame);
    drawSpeaking(x + size / 2, y + 4, levels.local);
    drawNameLabel(x + size / 2, y, myName);
    drawBubbleFor(myId, x + size / 2, y - 18, now);

    drawVoicePanel(levels);
}

// Diagnostic panel: mic meter plus one row per peer. This exists to answer "why is voice
// silent" without a debugger — each row shows the peer connection state and the measured
// level, so a peer stuck at "connecting" (STUN couldn't traverse the NAT) looks different
// from one that is connected but sending no audio, which looks different again from audio
// arriving at gain 0 because you are out of earshot.
function drawVoicePanel(levels) {
    if (!VOICE.status().enabled) return;

    const px = 16;
    let py = 16;
    const w = 260; // wide enough for a two-word display name plus its meter
    const rows = 1 + levels.peers.length;

    ctx.save();
    ctx.fillStyle = 'rgba(20,18,16,0.82)';
    roundRect(px, py, w, 26 + rows * 20, 8);
    ctx.fill();

    ctx.font = '12px system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';

    py += 16;
    ctx.fillStyle = 'rgba(232,176,96,0.9)';
    ctx.fillText('voice', px + 10, py);
    py += 18;

    // Our own mic.
    const muted = VOICE.status().muted;
    ctx.fillStyle = 'rgba(244,239,230,0.75)';
    ctx.fillText(muted ? 'you (muted)' : 'you', px + 10, py);
    drawMeter(px + 146, py - 4, 100, levels.local, muted);
    py += 20;

    if (levels.peers.length === 0) {
        ctx.fillStyle = 'rgba(244,239,230,0.45)';
        ctx.fillText('nobody in earshot', px + 10, py);
    }

    for (const p of levels.peers) {
        const connected = p.state === 'connected';
        // Prefer the player's name; ids mean nothing to a person reading this panel.
        const who = (remotePlayers.get(p.id) || {}).name || p.id.slice(0, 6);
        ctx.fillStyle = connected ? 'rgba(244,239,230,0.75)' : 'rgba(224,140,120,0.9)';
        // Show the state when it isn't connected — that word is the whole diagnosis.
        // When it isn't connected, the state plus the ICE candidate types gathered are
        // the whole diagnosis: "host" alone means STUN never answered, while "srflx"
        // present and still stuck means the NAT needs a TURN relay.
        ctx.fillText(connected ? who : `${who} · ${p.state} · ${p.ice}`, px + 10, py);
        if (connected) drawMeter(px + 146, py - 4, 100, p.level, p.gain < 0.02);
        py += 20;
    }
    ctx.restore();
}

// A small level bar. `dim` marks audio that is present but inaudible — muted, or faded
// to nothing by distance — so "arriving but silent" is visibly distinct from "absent".
function drawMeter(mx, my, mw, level, dim) {
    const h = 8;
    ctx.fillStyle = 'rgba(244,239,230,0.14)';
    roundRect(mx, my, mw, h, 4);
    ctx.fill();

    const filled = Math.min(1, Math.sqrt(level / 0.35)) * mw;
    if (filled > 1) {
        ctx.fillStyle = dim ? 'rgba(244,239,230,0.3)' : 'rgba(232,176,96,0.9)';
        roundRect(mx, my, filled, h, 4);
        ctx.fill();
    }
}

// ---- networking: talk to the homeserver over the Cloudflare tunnel ----------
let myId = null;
let myName = null;
let socket = null;

const whoami = document.getElementById('whoami');
const transcript = document.getElementById('transcript');

function logLine(name, text) {
    const el = document.createElement('p');
    el.className = 'line';
    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = name + ':';
    el.append(who, document.createTextNode(text));
    transcript.append(el);
    transcript.scrollTop = transcript.scrollHeight;
    while (transcript.childElementCount > 50) transcript.firstElementChild.remove();
}

function connect() {
    socket = new WebSocket(window.STEAMCHAT_WS_URL);

    socket.addEventListener('open', () => {
        whoami.textContent = myName ? `you are ${myName}` : 'connected';
    });

    socket.addEventListener('message', (event) => {
        let msg;
        try { msg = JSON.parse(event.data); } catch { return; }
        if (msg.type === 'welcome') {
            myId = msg.id;
            myName = msg.name;
            whoami.textContent = `you are ${myName}`;
            // Voice needs our id to settle offer collisions (see createPeer).
            VOICE.setMyId(myId);
        } else if (msg.type === 'state') {
            remotePlayers.clear();
            for (const p of msg.players) {
                if (p.id !== myId) remotePlayers.set(p.id, p);
            }
            // msg.voice is the server's authoritative list of who we may talk to; we
            // pass our own position separately because we trust our local copy more
            // than the echo (it's a frame fresher, and volume should track what we see).
            VOICE.syncPeers(msg.voice || [], remotePlayers, { x, y });
        } else if (msg.type === 'voice') {
            VOICE.handleSignal(msg);
        } else if (msg.type === 'say') {
            bubbles.set(msg.from, { text: msg.text, until: performance.now() + BUBBLE_MS });
            logLine(msg.name, msg.text);
        }
    });

    // Reconnect if the connection drops.
    socket.addEventListener('close', () => {
        remotePlayers.clear();
        // Tear down peer connections too: signalling goes through this socket, so they
        // can't be repaired, and we come back with a new id and a fresh neighbour list.
        VOICE.reset();
        whoami.textContent = 'reconnecting…';
        setTimeout(connect, 2000);
    });
}
connect();

// Send our position to the server, throttled to ~20 Hz.
let lastSent = 0;
function sendState(timestamp) {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if (timestamp - lastSent < 50) return;
    lastSent = timestamp;
    socket.send(JSON.stringify({ type: 'move', x, y, facing }));
}

// ---- chat input ------------------------------------------------------------

const chatForm = document.getElementById('chatform');
const chatInput = document.getElementById('chatinput');

// While the input has focus every keystroke belongs to the message, not to movement —
// without this, typing "dad" walks you across the room.
let typing = false;

chatInput.addEventListener('focus', () => {
    typing = true;
    // Drop any keys held at the moment of focus, or they'd stay stuck down: the
    // matching keyup arrives while we're ignoring input.
    for (const k of Object.keys(keys)) keys[k] = false;
});
chatInput.addEventListener('blur', () => { typing = false; });

chatForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = chatInput.value.trim();
    chatInput.value = '';
    if (!text) {
        chatInput.blur();
        return;
    }
    if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'say', text }));
    }
});

// ---- voice controls --------------------------------------------------------

const voiceBtn = document.getElementById('voicebtn');
const muteBtn = document.getElementById('mutebtn');

VOICE.init({
    send: (msg) => {
        if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
    },
    onStatus: renderVoiceStatus,
});

function renderVoiceStatus() {
    const s = VOICE.status();
    voiceBtn.textContent = s.enabled ? 'leave voice' : 'join voice';
    voiceBtn.classList.toggle('on', s.enabled);
    muteBtn.hidden = !s.enabled;
    muteBtn.textContent = s.muted ? 'unmute' : 'mute';
    muteBtn.classList.toggle('on', s.muted);
    // Peer count is the useful debugging signal: "joined but 0 nearby" and "2 nearby but
    // silent" are completely different problems.
    voiceBtn.title = s.enabled ? `${s.connected}/${s.peerCount} peers connected` : '';
}

voiceBtn.addEventListener('click', async () => {
    if (VOICE.status().enabled) {
        VOICE.disable();
        return;
    }
    voiceBtn.disabled = true;
    try {
        // Must happen inside the click: getUserMedia and AudioContext both require a
        // user gesture, and an AudioContext built outside one starts suspended (silent).
        await VOICE.enable();
    } catch (err) {
        // Denied permission, or no microphone. Say so where the user is already looking.
        logLine('voice', err && err.name === 'NotAllowedError'
            ? 'microphone permission denied'
            : 'could not start microphone');
    } finally {
        voiceBtn.disabled = false;
        renderVoiceStatus();
    }
});

muteBtn.addEventListener('click', () => VOICE.setMuted(!VOICE.status().muted));

// Buttons keep focus after a click, so a later space or arrow key would re-trigger them
// instead of moving the player. Hand focus back to the game.
for (const b of [voiceBtn, muteBtn]) {
    b.addEventListener('click', () => b.blur());
}

renderVoiceStatus();

const keys = {}; //to store the state of keys

//event listeners to capture key presses
window.addEventListener('keydown', (e) => {
    if (typing) {
        if (e.key === 'Escape') chatInput.blur();
        return; // Enter is handled by the form's submit event.
    }
    if (e.key === 'Enter' || e.key.toLowerCase() === 't') {
        e.preventDefault(); // keep the 't' out of the freshly focused input
        chatInput.focus();
        return;
    }
    // Mute toggle. Inside the typing gate like every other game key, so pressing 'm'
    // while writing a message types an 'm' instead of muting you mid-sentence.
    if (e.key.toLowerCase() === 'm' && VOICE.status().enabled) {
        VOICE.setMuted(!VOICE.status().muted);
        return;
    }
    keys[e.key.toLowerCase()] = true;
});

window.addEventListener('keyup', (e) => {
    if (typing) return;
    keys[e.key.toLowerCase()] = false;
});

//game loop
let lastTime = 0;
function gameLoop(timestamp) {
    const deltaTime = Math.min(timestamp - lastTime, 100);
    lastTime = timestamp;

    //update position based on keys pressed
    const deltaSeconds = deltaTime / 1000;
    const moveX = typing
        ? 0
        : (keys['arrowright'] || keys['d'] ? 1 : 0) - (keys['arrowleft'] || keys['a'] ? 1 : 0);
    x += moveX * speed * deltaSeconds;

    //keep the player inside the room walls
    x = Math.max(wallThickness, Math.min(x, canvas.width - wallThickness - size));

    //update facing direction and walk animation
    if (moveX > 0) facing = 'right';
    else if (moveX < 0) facing = 'left';

    if (moveX !== 0) {
        walkTimer += deltaTime;
        while (walkTimer >= WALK_FRAME_TIME) {
            walkTimer -= WALK_FRAME_TIME;
            walkFrame = (walkFrame + 1) % WALK_FRAME_COUNT;
        }
    } else {
        walkTimer = 0;
        walkFrame = 0;
    }

    sendState(timestamp);
    drawGame(timestamp);
    requestAnimationFrame(gameLoop);
}

//start the game loop
requestAnimationFrame(gameLoop);
