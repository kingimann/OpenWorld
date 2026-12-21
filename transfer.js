// Ordered application frames for large Create edits. A WebSocket message
// stays within the existing 16 KiB receive limit, including base64 overhead.
// Only peers that negotiated the extension see these frames.
export const PART = 12000, MAX_EDIT = 512 * 1024, MAX_WORLD = 32 * 1024 * 1024;
const allowed = new Set(["ui_place", "ui_update", "script_place", "script_update", "terrain_set", "model_place", "model_update",
  "prefab_put", "comp_set", "fx_place", "fx_update", "anim_set", "media_place", "media_update", "look_set"]);
export function sendText(ws, text) {
  if (!ws.client?.bulk || text.length < 65536) { ws.send(text); return; }
  const bytes = Buffer.from(text);
  if (bytes.length > MAX_WORLD || ws.bufferedAmount > MAX_WORLD) {
    ws.close(1009, "World transfer limit reached. Reduce world size and reconnect.");
    return;
  }
  for (let pos = 0; pos < bytes.length; pos += PART) {
    ws.send("~1:" + pos + ":" + bytes.length + ":" + bytes.toString("base64", pos, Math.min(pos + PART, bytes.length)));
  }
}

// Exactly one in-order upload at a time. Never pass a partial document
// to an edit handler. A completed upload still uses all normal permissions.
export function readEdit(c, data, now) {
  // Wire bytes, including base64 and framing. A 2 MiB burst fits two
  // maximum documents. Charge at least 4 KiB even on a tiny invalid frame.
  const burst = 2 * 1024 * 1024, cost = Math.max(data.length, 4096);
  const elapsed = Math.max(0, now - (c.bulkAt ?? now));
  c.bulkAt = now;
  c.bulkBytes = Math.min(burst, (c.bulkBytes ?? burst) + elapsed * 1024);
  if (c.bulkBytes < cost) throw Error("Upload rate exceeded");
  c.bulkBytes -= cost;
  const match = /^~1:(\d{1,6}):(\d{1,6}):([A-Za-z0-9+/]+={0,2})$/.exec(data.toString("ascii"));
  if (!match || !c.bulk || !c.room || !c.authed) throw Error("Unexpected editor frame");
  const offset = Number(match[1]), size = Number(match[2]);
  if (size <= 16384 || size > MAX_EDIT || offset >= size) throw Error("Invalid size");
  const bytes = Buffer.from(match[3], "base64");
  if (bytes.length !== Math.min(size - offset, PART) || bytes.toString("base64") !== match[3]) throw Error("Invalid part");
  if (!offset) {
    if (c.upload && now <= c.upload.until) throw Error("Already receiving");
    c.upload = { room: c.room, until: now + 15000, offset: 0, size, parts: [] };
  }
  const u = c.upload;
  if (!u || u.room !== c.room || u.size !== size || u.offset !== offset || now > u.until) throw Error("Out of sequence");
  u.parts.push(bytes);
  u.offset += bytes.length;
  if (u.offset !== size) return null;
  c.upload = null;
  const m = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(Buffer.concat(u.parts, size)));
  // A full moving truck and its matching player save can exceed one frame.
  if (m?.t === "veh_storage" && m.op === "set" && size <= 65536) return m;
  if (!allowed.has(m?.t)) throw Error("Only editor documents support this transfer");
  return m;
}

// A disconnected body owns one place during its existing grace interval.
export const occupancy = w => w.players.size + w.ghosts.size;
export const fullFor = (w, user) => w.players.size >= w.max || (!w.ghosts.has(user) && occupancy(w) >= w.max);
