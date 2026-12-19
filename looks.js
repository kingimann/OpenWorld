// Per-object art style overrides: the "Look" section of Create mode's Inspector
// (Unity: Assets/Studio/Shaders/StudioLook.cs, Network/StudioLookNet.cs). One
// record per object in the placed store (placed.js), cat "look", id "lk:" + the
// object's placed id, data = the look as JSON. Players who join get them with
// placed_world; changes are broadcast to everyone in the server.
//
// Look (all optional, defaults = follow the world setting):
//   l  art style 0 world / 1 unified / 2 original     a  strength 0..1
//   s  shading 0 as modelled / 1 smooth / 2 faceted    o  outline 0 world / 1 on / 2 off
//   h  colour harmony 0..2                            p  palette snap 0..1
//
// Messages: game -> server obj_look_set {id, look, clear}   (clear or an all-default look removes it)
//           server -> game obj_look {id, data}               (data "" = back to the world setting)
//                          obj_look_error {id, msg}
// Who may change an object's look: its owner, or players with "edit" permission (perms.js).
// The record follows its object: dropping the object drops its look.

const CAT = "look";
const PREFIX = "lk:";
const ID_MAX = 40 - PREFIX.length;
const int = (v, lo, hi) => (Number.isInteger(v) && v >= lo && v <= hi ? v : lo);
const frac = (v, lo, hi, d) => (Number.isFinite(v) ? Math.round(Math.min(hi, Math.max(lo, v)) * 100) / 100 : d);

// A look cut down to known fields and ranges, or null when it changes nothing.
export function cleanLook(raw) {
  let d = raw;
  if (typeof raw === "string") { try { d = JSON.parse(raw); } catch { return null; } }
  if (!d || typeof d !== "object") return null;
  const out = { l: int(d.l, 0, 2), a: frac(d.a, 0, 1, 1), s: int(d.s, 0, 2), o: int(d.o, 0, 2), h: frac(d.h, 0, 2, 1), p: frac(d.p, 0, 1, 0) };
  const plain = out.l === 0 && out.a === 1 && out.s === 0 && out.o === 0 && out.h === 1 && out.p === 0;
  return plain ? null : out;
}

export function createLooks({ servers, send, broadcast, placed, allows }) {
  const worldOf = (c) => (c.room ? servers.get(c.room) : null);
  const error = (c, id, msg) => send(c.ws, { t: "obj_look_error", id: id || "", msg });

  // A look goes with its object.
  placed.onDrop?.((world, id) => {
    if (typeof id !== "string" || id.startsWith(PREFIX)) return;
    if (placed.get(world, PREFIX + id)) {
      placed.drop(world, PREFIX + id);
      broadcast(world, { t: "obj_look", id, data: "" });
    }
  });

  function allowed(c) {
    const now = Date.now();
    const b = (c.lookRate ||= { tokens: 20, at: now });
    b.tokens = Math.min(20, b.tokens + ((now - b.at) / 1000) * 8);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  function set(c, world, m) {
    const id = typeof m.id === "string" ? m.id : "";
    if (!id || id.length > ID_MAX || id.startsWith(PREFIX)) return error(c, id, "That object's look can't be changed.");
    const target = placed.get(world, id);
    if (!target || target.cat === CAT || target.cat === "meta") return error(c, id, "That object's look can't be changed.");
    if (c.guest || !(target.owner === c.user || allows(world, c, "edit", placed))) return error(c, id, "Only its owner, or players allowed to edit, can change this object's look.");
    if (!allowed(c)) return error(c, id, "Slow down a little.");
    const l = placed.lockedFor?.(world, id, c);
    if (l) return error(c, id, `${l.name || "Someone"} is editing this right now.`);
    const look = m.clear ? null : cleanLook(m.look);
    const key = PREFIX + id;
    if (!look) {
      if (placed.get(world, key)) placed.drop(world, key);
      broadcast(world, { t: "obj_look", id, data: "" });
      return;
    }
    const data = JSON.stringify(look);
    placed.put(world, { id: key, cat: CAT, kind: "look", owner: c.user, ownerName: c.name || "", label: "", data });
    broadcast(world, { t: "obj_look", id, data });
  }

  function handle(c, m) {
    if (m.t !== "obj_look_set") return false;
    const world = worldOf(c);
    if (!world) return true;
    if (!world.placedLoaded) { placed.ready(world).then(() => { if (c.room === world.id) set(c, world, m); }); return true; }
    set(c, world, m);
    return true;
  }

  return { handle, cleanLook, list: (world) => placed.list(world, CAT) };
}
