// Proximity voice chat.
//
// The game records the microphone, compresses it (IMA ADPCM, 16 kHz mono,
// 40 ms a frame) and sends each frame as a binary WebSocket message. This
// module relays a frame only to players in the same server who stand within
// VOICE_RANGE metres of the speaker, using the positions the server already
// trusts for movement. The game makes the voice quieter with distance.
//
// Frames from the game:   [1][seq u16][flags u8][ADPCM payload]
// Frames to the game:     [2][speaker netId u32][seq u16][flags u8][ADPCM payload]
// All numbers are little-endian. flags bit 0 marks the last frame of a phrase.
//
// Nothing is decoded or stored here. Voice is refused for players who are
// blocked by (or have blocked) the listener, for staff-muted players (the
// same mute as chat, play.js) and for anyone sending faster than real time.

const VOICE_IN = 1, VOICE_OUT = 2;
const HEADER_IN = 4, HEADER_OUT = 8;
const MAX_FRAME = 1024;                                          // bytes, including the header
const RANGE = Math.max(5, Number(process.env.VOICE_RANGE) || 40);   // metres
const RATE = 30, BURST = 45;                                     // frames a second (25 is real time)
const OFF = process.env.VOICE_OFF === "1";

const blocks = (a, b) => !!(a?.blocked?.has(b?.user) || b?.blocked?.has(a?.user));

import { WALKIE } from "./weapon-table.js";
export function createVoice(ctx) {
  const { servers, notice, isMuted, ac } = ctx;

  // A call belongs to two live sockets. Only the recipient can answer, and an
  // old answer/hangup cannot affect another call between the same accounts.
  let nextId = 0;
  function event(c, op, peer, id = 0) {
    ctx.send(c.ws, { t:"phone", op, id, peer:peer?.user, name:peer?.name });
  }
  function end(c, reason = "ended") {
    const call = c.phoneCall;
    if (!call) return;
    clearTimeout(call.timeout);
    for (const p of [call.a,call.b]) {
      p.phoneCall = null;
      event(p,reason,null,call.id);
    }
  }
  function leave(c) {
    c.phoneReady = false;
    end(c);
  }
  function eligible(c) {
    return c?.authed && !c.guest && !!c.phoneNumber && c.phoneReady && !isMuted?.(c.user) &&
      c.ws.readyState === c.ws.OPEN && servers.get(c.room)?.players.get(c.id) === c;
  }
  function phone(c,m) {
    if (OFF || !c.room || !c.authed || c.guest) return;
    if (m.op === "ready") {
      c.phoneReady = m.ready === true;
      if (!c.phoneReady) end(c);
      return;
    }
    const call = c.phoneCall;
    if (m.op === "dial") {
      if (call) return;
      const now = Date.now();
      if (now < c.dialAt) return event(c,"cooldown");
      c.dialAt = now + 3000;
      const peer = typeof m.peer === "string" && ctx.byUser.get(m.peer);
      if (!eligible(c) || !eligible(peer) || peer === c || c.room !== peer.room || blocks(c,peer))
        return event(c,"unavailable");
      if (peer.phoneCall) return event(c,"busy");
      const link = c.phoneCall = peer.phoneCall = {a:c,b:peer,id:++nextId,connected:false};
      link.timeout = setTimeout(()=>{ if (c.phoneCall === link) end(c,"missed"); },30000);
      link.timeout.unref();
      event(c,"dialing",peer,link.id);
      event(peer,"ringing",c,link.id);
      return;
    }
    if (!call || call.id !== m.id) return;
    if (m.op === "end") return end(c,!call.connected && c===call.b ? "declined" : "ended");
    if (m.op !== "answer" || call.b !== c || call.connected) return;
    if (!eligible(c) || !eligible(call.a) || blocks(c,call.a) || c.room !== call.a.room)
      return end(c,"unavailable");
    clearTimeout(call.timeout);
    call.connected = true;
    event(c,"connected",call.a,call.id);
    event(call.a,"connected",c,call.id);
  }

  // Returns true when the binary message was handled (always, for now:
  // voice is the only binary message).
  function handle(client, data) {
    if (OFF || !client.authed || !client.room) return true;
    const frame = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
    if (frame.length < HEADER_IN + 1 || frame[0] !== VOICE_IN) { ac?.malformed?.(client, "unknown binary message"); return true; }
    if (frame.length > MAX_FRAME) { ac?.malformed?.(client, "voice frame too large"); return true; }

    // Separate token bucket from the JSON messages: voice is steady, not bursty.
    const now = Date.now();
    client.voiceTokens = Math.min(BURST, (client.voiceTokens ?? BURST) + ((now - (client.voiceLast || now)) / 1000) * RATE);
    client.voiceLast = now;
    if (client.voiceTokens < 1) return true;
    client.voiceTokens -= 1;

    if (isMuted?.(client.user)) {
      if (now - (client.voiceMutedAt || 0) > 15_000) {
        client.voiceMutedAt = now;
        notice(client.user, "You are muted. Others can't hear your voice right now.");
      }
      return true;
    }

    const world = servers.get(client.room);
    const from = client.state;
    if (!world || !from || !Number.isInteger(client.netId)) return true;
    // Bits 1..5 encode a public walkie channel. Zero is ordinary proximity.
    const channel=frame[3]>>>1;
    // Route 17 is private. Never fall back to proximity or public radio.
    const call = client.phoneCall;
    let peer;
    if (channel === 17) {
      if (!call?.connected || frame.length !== 327) return true;
      peer = call.a === client ? call.b : call.a;
      if (peer.phoneCall !== call || !eligible(peer) || blocks(client,peer) || client.room !== peer.room) {
        end(client);
        return true;
      }
    } else if (call?.connected || (channel && (channel>16 || channel!==client.radioChannel || frame.length!==327 || !ac?.holds(client,WALKIE)))) return true;
    client.speakingAt = now;

    let out = null;
    for (const c of world.players.values()) {
      if (c === client || c.ws.readyState !== c.ws.OPEN || !c.state || blocks(client, c)) continue;
      if (peer ? c !== peer : channel ? (c.radioChannel!==channel || !ac?.holds(c,WALKIE)) : Math.hypot(c.state.x - from.x, c.state.y - from.y, c.state.z - from.z) > RANGE) continue;
      if (c.ws.bufferedAmount > 256 * 1024) continue;   // a listener who can't keep up skips frames
      if (!out) {
        out = Buffer.allocUnsafe(frame.length + HEADER_OUT - HEADER_IN);
        out[0] = VOICE_OUT;
        out.writeUInt32LE(client.netId >>> 0, 1);
        frame.copy(out, 5, 1);   // seq, flags and payload
      }
      c.ws.send(out, { binary: true });
    }
    return true;
  }

  return { handle, phone, leave, end, range: RANGE, enabled: !OFF };
}
