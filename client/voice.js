// Proximity voice: a WebRTC mesh where each player holds one peer connection per
// neighbour the server says is within earshot.
//
// Audio never touches the Go server — it only relays the handshake (see relayVoice in
// server/main.go). The server also decides *who* we may call: the "voice" array on every
// state message is the authoritative peer list, and we do not compute it ourselves.
//
// Loaded before main.js, which calls into the small API at the bottom of this file.

const VOICE = (() => {
    // Public STUN only. Most home networks negotiate a direct path with this alone; a
    // symmetric NAT on both ends would need a TURN relay, which is a server to run and
    // pay for, so it's deliberately out of scope here. See docs/voice-chat.md.
    const ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }];

    // How loud a peer is at distance 0, and where audio fades to nothing. The fade end
    // matches the server's hearRadius so a voice reaches silence exactly as the server
    // stops relaying — otherwise people would cut out mid-word while still audible.
    const HEAR_RADIUS = 320;
    const FULL_VOLUME_RADIUS = 90; // no falloff at conversational range

    // One entry per remote player we're connected (or connecting) to.
    // id -> { pc, audio, stream, analyser, levelBuf, polite }
    const peers = new Map();

    let localStream = null; // our microphone, once granted
    let enabled = false;    // has the user turned voice on
    let muted = false;
    let audioCtx = null;
    let localAnalyser = null; // meter on our own mic
    let localBuf = null;
    let send = null;        // set by init(); sends a message over the game socket
    let onStatus = () => {};
    let myId = null;

    // ---- audio graph -------------------------------------------------------

    // Browsers suspend an AudioContext created before a user gesture. We only ever
    // build one after the enable click, but resume defensively — a suspended context
    // is silent with no error anywhere.
    function ensureAudioCtx() {
        if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        if (audioCtx.state === 'suspended') audioCtx.resume();
        return audioCtx;
    }

    // Volume as a function of distance: full up close, then a linear ramp to silence at
    // earshot. Linear rather than the inverse-square of real sound because a game room
    // is small and true physical falloff drops off far too fast to hold a conversation.
    function volumeForDistance(d) {
        if (d <= FULL_VOLUME_RADIUS) return 1;
        if (d >= HEAR_RADIUS) return 0;
        return 1 - (d - FULL_VOLUME_RADIUS) / (HEAR_RADIUS - FULL_VOLUME_RADIUS);
    }

    // Set up playback and metering for one peer.
    //
    // The <audio> element plays the sound and carries the distance falloff in .volume;
    // the Web Audio graph alongside it is analysis only, feeding the level meters. See
    // the comment on audio.volume below for why it is this way round.
    function buildAudioGraph(entry, stream) {
        const ctx = ensureAudioCtx();

        const audio = new Audio();
        audio.srcObject = stream;
        audio.autoplay = true;
        audio.playsInline = true;
        // It must actually be *in the document*. A detached element isn't treated as
        // playing media, so the browser never pulls from the stream and the graph below
        // receives silence.
        audio.style.display = 'none';
        document.body.appendChild(audio);
        audio.play().catch(() => {}); // rejects if the tab isn't allowed to autoplay yet

        // The <audio> element is the audible path, and its .volume carries the distance
        // falloff. It would be neater to play through the Web Audio graph and use a gain
        // node — but mobile browsers (iOS in particular) will not route a
        // MediaStreamAudioSourceNode built from a *remote* WebRTC stream to the speakers.
        // The graph runs, meters read real energy, and nothing is audible. So the element
        // plays, and the graph below is kept for analysis only.
        audio.volume = 0; // silent until the first position update sets it

        const src = ctx.createMediaStreamSource(stream);

        // Analysis only — deliberately NOT connected to ctx.destination. Connecting it
        // would play every peer a second time, at full volume with no falloff, on the
        // desktop browsers where the graph does work.
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        src.connect(analyser);

        entry.audio = audio;
        entry.stream = stream;
        entry.analyser = analyser;
        entry.levelBuf = new Float32Array(analyser.fftSize);
    }

    // Peak amplitude (0..1) currently passing through an analyser. Peak rather than RMS
    // because speech is spiky and we want the meter to react on syllables, not average
    // them away into a flat line.
    function levelOf(analyser, buf) {
        if (!analyser) return 0;
        analyser.getFloatTimeDomainData(buf);
        let peak = 0;
        for (let i = 0; i < buf.length; i++) {
            const v = Math.abs(buf[i]);
            if (v > peak) peak = v;
        }
        return peak;
    }

    // ---- peer connections --------------------------------------------------

    // Meter our own microphone. This is the first link in the chain, so being able to
    // confirm it independently turns "voice is broken" into "my mic is fine, the problem
    // is downstream" without needing a second person.
    function buildLocalMeter() {
        const ctx = ensureAudioCtx();
        const src = ctx.createMediaStreamSource(localStream);
        localAnalyser = ctx.createAnalyser();
        localAnalyser.fftSize = 512;
        localBuf = new Float32Array(localAnalyser.fftSize);
        // Deliberately NOT connected to ctx.destination — routing your own mic to your
        // speakers is instant feedback howl.
        src.connect(localAnalyser);
    }

    async function ensureMic() {
        if (localStream) return localStream;
        localStream = await navigator.mediaDevices.getUserMedia({
            // Two tabs on one laptop feed back instantly without these, and they're
            // what makes a laptop mic usable in a room at all.
            audio: {
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true,
            },
            video: false,
        });
        return localStream;
    }

    // Create the peer connection for a given id.
    //
    // `polite` decides who backs down if both sides happen to offer at the same instant
    // (glare). Comparing ids gives both browsers the same answer without another round
    // trip: the peer with the smaller id is the impolite one and keeps its offer.
    function createPeer(id) {
        const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
        const entry = { pc, polite: myId > id, makingOffer: false, candidateTypes: new Set() };
        peers.set(id, entry);

        for (const track of localStream.getTracks()) pc.addTrack(track, localStream);

        pc.addEventListener('icecandidate', (e) => {
            if (e.candidate) {
                // Record which candidate types we managed to gather. "host" only means
                // STUN never answered; "srflx" present but still not connecting is the
                // symmetric-NAT case that needs a TURN relay. Knowing which one it is
                // decides whether the fix is networking or a relay server.
                if (e.candidate.type) entry.candidateTypes.add(e.candidate.type);
                send({ type: 'voice', kind: 'ice', to: id, payload: e.candidate });
            }
        });

        pc.addEventListener('track', (e) => {
            buildAudioGraph(entry, e.streams[0]);
            onStatus();
        });

        // A failed connection is recoverable by starting over; the neighbour list will
        // ask for this peer again on the next state message if they're still in range.
        pc.addEventListener('connectionstatechange', () => {
            if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
                closePeer(id);
                onStatus();
            }
        });

        return entry;
    }

    async function callPeer(id) {
        const entry = createPeer(id);
        try {
            entry.makingOffer = true;
            const offer = await entry.pc.createOffer();
            await entry.pc.setLocalDescription(offer);
            send({ type: 'voice', kind: 'offer', to: id, payload: entry.pc.localDescription });
        } catch {
            closePeer(id);
        } finally {
            entry.makingOffer = false;
        }
    }

    function closePeer(id) {
        const entry = peers.get(id);
        if (!entry) return;
        try { entry.pc.close(); } catch {}
        if (entry.audio) {
            entry.audio.pause();
            entry.audio.srcObject = null;
            entry.audio.remove(); // it lives in the DOM now, so it has to be taken out
        }
        peers.delete(id);
    }

    // ---- signalling --------------------------------------------------------

    // Handle one relayed message. The server has already checked that this sender is
    // within earshot, so anything arriving here is from someone we're allowed to hear.
    async function handleSignal(msg) {
        if (!enabled || !localStream) return;
        const { from, kind, payload } = msg;
        if (!from) return;

        try {
            if (kind === 'offer') {
                let entry = peers.get(from);

                // Glare: we're mid-offer to someone who just offered us. The polite peer
                // discards its own offer and accepts theirs; the impolite one ignores
                // the incoming offer and lets its own stand. Without this rule both
                // sides roll back forever and no connection is ever established.
                if (entry) {
                    const busy = entry.makingOffer || entry.pc.signalingState !== 'stable';
                    if (busy && !entry.polite) return;
                } else {
                    entry = createPeer(from);
                }

                await entry.pc.setRemoteDescription(payload);
                const answer = await entry.pc.createAnswer();
                await entry.pc.setLocalDescription(answer);
                send({ type: 'voice', kind: 'answer', to: from, payload: entry.pc.localDescription });
            } else if (kind === 'answer') {
                const entry = peers.get(from);
                if (entry && entry.pc.signalingState === 'have-local-offer') {
                    await entry.pc.setRemoteDescription(payload);
                }
            } else if (kind === 'ice') {
                const entry = peers.get(from);
                if (entry) await entry.pc.addIceCandidate(payload);
            }
        } catch {
            // A rejected candidate or a description arriving in the wrong state isn't
            // fatal on its own — ICE retries. Only a failed connectionState tears down.
        }
    }

    // ---- proximity ---------------------------------------------------------

    // Reconcile our peer set against the server's list, then update per-peer volume.
    //
    // `near` is authoritative: we connect to exactly who the server says, and never to
    // someone it left out. `positions` is only used for volume, which is cosmetic — the
    // security-relevant decision was already made server-side.
    function syncPeers(near, positions, self) {
        if (!enabled || !localStream) return;

        const want = new Set(near);

        for (const id of want) {
            if (!peers.has(id)) callPeer(id);
        }

        // Drop anyone the server no longer lists. The server's list uses hearRadius
        // while its relay tolerates a wider voiceDropRadius, so a peer walking out is
        // torn down here rather than lingering.
        // Snapshot the keys first: closePeer deletes from the map we'd be iterating.
        for (const id of [...peers.keys()]) {
            if (!want.has(id)) closePeer(id);
        }

        for (const [id, entry] of peers) {
            if (!entry.audio) continue; // audio hasn't arrived yet
            const p = positions.get(id);
            if (!p) continue;

            const d = Math.hypot(p.x - self.x, p.y - self.y);

            // Distance falloff, applied to the element because that is what is audible.
            // HTMLMediaElement.volume has no scheduled-ramp API, so smooth it by hand:
            // this runs 20x a second and jumping straight to the target steps audibly.
            // Stereo panning is gone with the gain node — it was cosmetic, and paying for
            // it with silence on mobile is a bad trade.
            const target = volumeForDistance(d);
            const next = entry.audio.volume + (target - entry.audio.volume) * 0.35;
            // Clamp: floating-point drift outside 0..1 makes the setter throw.
            entry.audio.volume = Math.max(0, Math.min(1, next));
        }
    }

    // ---- public API --------------------------------------------------------

    async function enable() {
        if (enabled) return;
        await ensureMic(); // throws if permission is denied; caller reports it
        ensureAudioCtx();
        buildLocalMeter();
        enabled = true;
        onStatus();
    }

    function disable() {
        enabled = false;
        for (const id of [...peers.keys()]) closePeer(id);
        if (localStream) {
            // Actually stop the tracks so the browser's recording indicator goes out.
            // Leaving them live would mean the mic stays on after "leave voice", which
            // is exactly the kind of thing a user should never have to trust us about.
            for (const t of localStream.getTracks()) t.stop();
            localStream = null;
        }
        localAnalyser = null; // or the meter keeps showing the last level forever
        onStatus();
    }

    function setMuted(v) {
        muted = v;
        // Disable the track rather than only dropping our gain: this stops audio being
        // transmitted at all, instead of sending it and asking the far end not to play it.
        if (localStream) {
            for (const t of localStream.getAudioTracks()) t.enabled = !v;
        }
        onStatus();
    }

    return {
        init(opts) {
            send = opts.send;
            onStatus = opts.onStatus || (() => {});
        },
        setMyId(id) { myId = id; },
        enable,
        disable,
        setMuted,
        handleSignal,
        syncPeers,
        // Everything the HUD needs to render itself.
        status() {
            return {
                enabled,
                muted,
                peerCount: peers.size,
                connected: [...peers.values()].filter((e) => e.audio).length,
            };
        },
        // Live meter reading: our own mic level, and one entry per peer. `state` is the
        // peer connection state, so a peer that never gets past "connecting" (the
        // signature of a NAT the STUN-only setup can't traverse) is visibly different
        // from one that is connected but silent.
        levels() {
            const out = { local: 0, peers: [] };
            if (!enabled) return out;
            out.local = muted ? 0 : levelOf(localAnalyser, localBuf);
            for (const [id, entry] of peers) {
                out.peers.push({
                    id,
                    level: levelOf(entry.analyser, entry.levelBuf),
                    state: entry.pc.connectionState,
                    // What the far end is actually being played at, after distance
                    // falloff — distinguishes "too far away" from "no audio arriving".
                    gain: entry.audio ? entry.audio.volume : 0,
                    ice: [...entry.candidateTypes].join('+') || 'none',
                });
            }
            return out;
        },
        // Called when the game socket drops: those peer connections are stale, and the
        // reconnect will hand us a new id and a fresh neighbour list.
        reset() {
            for (const id of [...peers.keys()]) closePeer(id);
        },
    };
})();
