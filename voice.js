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

export function createVoice(ctx) {
  const { servers, notice, isMuted, ac } = ctx;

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
    client.speakingAt = now;

    let out = null;
    for (const c of world.players.values()) {
      if (c === client || c.ws.readyState !== c.ws.OPEN || !c.state || blocks(client, c)) continue;
      if (Math.hypot(c.state.x - from.x, c.state.y - from.y, c.state.z - from.z) > RANGE) continue;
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

  return { handle, range: RANGE, enabled: !OFF };
}
