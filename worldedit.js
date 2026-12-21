// World edits: a server's owner (and players they give "world" permission,
// perms.js) can move, turn, resize, delete and add anything in the generated
// city: buildings, trees, street lamps, benches, fountains, planters, street
// signs, parked vehicles, fuel pumps, loot spots, and the hand-made Courtyard's
// objects. The city itself is still generated from the seed on every game; the
// server keeps only the differences, one record per changed object, in the
// placed store (placed.js, cat "wedit"), so they persist and every player who
// joins gets the edited map with placed_world.
//
// Ids: "w:" + the object's stable id from the generator, "<cx>_<cz>/<kind><n>"
// (e.g. "w:3_-2/b4" = the fifth building of cell 3,-2), "w:<cx>_<cz>/n<8 hex>"
// for objects added by players, and "w:court/<8 hex>" for Courtyard objects (a hash of the object's path in the scene).
//
// Record: { id, cat: "wedit", kind: op, label, x, y, z, rx, ry, rz, sx, sy, sz, data }
//   op "move": the object now sits at x..z, turned rx..rz (degrees), sized sx..sz
//   op "del":  the object is gone
//   op "add":  a new object; data = {"kind":"Bench"|"Fountain"|"Tree"|"Lamp"|"Planter"|"Sign"|"Building", ...}
//
// Messages: game -> server world_edit {id, op, label, x, y, z, rx, ry, rz, sx, sy, sz, data},
//           world_reset {id} (back to how the generator made it), world_reset_cell {cell: "x_z"}, world_reset_all
// server -> game world_edit {edit}, world_reset {ids}, world_error {id, msg}.
// Create mode holds an edit lock on the selected object (placed.js virtual ids "w:").

const CAT = "wedit";
const LIMIT = Number(process.env.WORLD_EDITS_PER_SERVER) || 6000;
const CELL = 64;
const ADD_KINDS = ["Bench", "Fountain", "Tree", "Lamp", "Planter", "Sign", "Building", "Kiosk"];
const BUILDING_TYPES = ["Home", "Shop", "Apartment", "Office", "Warehouse", "Kiosk", "Farmhouse", "Cafe"];
const ID = /^w:(-?\d{1,4})_(-?\d{1,4})\/([a-z]{1,3}\d{1,5}|n[0-9a-f]{8})$/;
const COURT = /^w:court\/[0-9a-f]{8}$/;
const num = (v, lo, hi) => (Number.isFinite(v) && v >= lo && v <= hi ? Math.round(v * 1000) / 1000 : null);
const text = (v, max) => String(v ?? "").replace(/[\u0000-\u001f]/g, "").slice(0, max);

// Which cell an id belongs to (court ids: the Courtyard's own cell 0,0), or null when malformed.
export function cellOf(id) {
  if (typeof id !== "string") return null;
  if (COURT.test(id)) return { x: 0, z: 0, court: true };
  const m = ID.exec(id);
  return m ? { x: Number(m[1]), z: Number(m[2]), added: m[3][0] === "n" } : null;
}

// What an "add" may carry: the kind and a few numbers, nothing else.
function cleanAdd(raw) {
  let d;
  try { d = typeof raw === "string" ? JSON.parse(raw) : raw; } catch { return null; }
  if (!d || typeof d !== "object" || !ADD_KINDS.includes(d.kind)) return null;
  const out = { kind: d.kind };
  if (d.kind === "Tree") out.olive = d.olive !== false;
  if (d.kind === "Building") {
    out.type = BUILDING_TYPES.includes(d.type) ? d.type : "Home";
    out.w = num(Number(d.w), 3, 40) ?? 8;
    out.d = num(Number(d.d), 3, 40) ?? 8;
    out.h = num(Number(d.h), 3, 60) ?? 6;
  }
  out.seed = Number.isInteger(d.seed) ? d.seed & 0x7fffffff : 0;
  return out;
}
// A restyled building keeps its place but changes type or look.
function cleanMoveData(raw) {
  if (!raw) return "";
  let d;
  try { d = typeof raw === "string" ? JSON.parse(raw) : raw; } catch { return ""; }
  if (!d || typeof d !== "object") return "";
  const out = {};
  if (BUILDING_TYPES.includes(d.type)) out.type = d.type;
  if (Number.isInteger(d.seed)) out.seed = d.seed & 0x7fffffff;
  return Object.keys(out).length ? JSON.stringify(out) : "";
}

export function createWorldEdit({ servers, send, broadcast, placed, allows }) {
  const worldOf = (c) => (c.room ? servers.get(c.room) : null);
  const error = (c, id, msg) => send(c.ws, { t: "world_error", id: id || "", msg });
  const wire = (r) => ({ id: r.id, op: r.kind, label: r.label, owner: r.owner, ownerName: r.ownerName, x: r.x, y: r.y, z: r.z,
                         rx: r.rx, ry: r.ry, rz: r.rz, sx: r.sx, sy: r.sy, sz: r.sz, data: r.data });
  const may = (c, world) => allows(world, c, "world");

  // Create mode locks on generated objects that have no record yet.
  placed.virtual?.("w:", CAT);
  placed.editable?.(CAT, (c, world) => may(c, world));

  function allowed(c, perSecond, burst) {
    const now = Date.now();
    const b = (c.worldEditRate ||= { tokens: burst, at: now });
    b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * perSecond);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }
  // Puts one player's copy back to what the server has.
  function restore(c, world, id) {
    const r = placed.get(world, id);
    if (r && r.cat === CAT) send(c.ws, { t: "world_edit", edit: wire(r) });
    else send(c.ws, { t: "world_reset", ids: [id] });
  }
  function busy(c, world, id) {
    const l = placed.lockedFor?.(world, id, c);
    if (!l) return false;
    error(c, id, `${l.name || "Someone"} is editing this right now.`);
    restore(c, world, id);
    return true;
  }

  function edit(c, world, m) {
    const id = typeof m.id === "string" ? m.id : "";
    const cell = cellOf(id);
    if (!cell) return error(c, id, "That can't be edited.");
    const added = !!cell.added;
    if (!may(c, world)) { restore(c, world, id); return error(c, id, world.official ? "Only staff can edit the world on official servers." : c.guest ? "Guests can't edit the world." : "Only the server owner, or players they allow, can edit the world here."); }
    if (!allowed(c, 8, 24)) { restore(c, world, id); return error(c, id, "Slow down a little."); }
    if (busy(c, world, id)) return;
    const op = m.op === "del" ? "del" : m.op === "add" ? "add" : m.op === "move" ? "move" : null;
    if (!op) return error(c, id, "Unknown change.");
    const old = placed.get(world, id);
    if (old && old.cat !== CAT) return error(c, id, "That can't be edited.");
    // Added objects keep being "add" when moved; generated ones can't become "add".
    if (added && op === "move" && old?.kind === "add") return edit(c, world, { ...m, op: "add", data: m.data ?? old.data });
    if (added !== (op === "add") && !(added && op === "del")) return error(c, id, "That can't be edited.");
    if (added && op === "del") {
      if (old) { placed.drop(world, id); broadcast(world, { t: "world_reset", ids: [id] }); }
      return;
    }
    if (!old && placed.list(world, CAT).length >= LIMIT) return error(c, id, `This server has the most world changes allowed (${LIMIT}).`);
    const rec = { id, cat: CAT, kind: op, owner: c.user, ownerName: c.name || "", label: text(m.label, 60), x: 0, y: 0, z: 0, rx: 0, ry: 0, rz: 0, sx: 1, sy: 1, sz: 1, data: "" };
    if (op !== "del") {
      const cx = cell.x * CELL, cz = cell.z * CELL;
      const x = num(Number(m.x), cx - CELL * 1.5, cx + CELL * 1.5), z = num(Number(m.z), cz - CELL * 1.5, cz + CELL * 1.5), y = num(Number(m.y), -50, 300);
      if (x === null || y === null || z === null) { restore(c, world, id); return error(c, id, "Keep it near where it was."); }
      const turn = (v) => num(Number(v ?? 0), -720, 720);
      const size = (v) => num(Number(v ?? 1), 0.05, 1000);
      const rx = turn(m.rx), ry = turn(m.ry), rz = turn(m.rz), sx = size(m.sx), sy = size(m.sy), sz = size(m.sz);
      if ([rx, ry, rz, sx, sy, sz].includes(null)) { restore(c, world, id); return error(c, id, "That turn or size isn't allowed."); }
      Object.assign(rec, { x, y, z, rx, ry, rz, sx, sy, sz });
      if (op === "add") {
        const d = cleanAdd(m.data);
        if (!d) return error(c, id, "Unknown kind of object.");
        rec.data = JSON.stringify(d);
        rec.label = rec.label || d.kind;
      } else rec.data = cleanMoveData(m.data);
    }
    const r = placed.put(world, rec);
    if (r) broadcast(world, { t: "world_edit", edit: wire(r) });
  }

  function reset(c, world, ids) {
    if (!may(c, world)) return error(c, "", "Only the server owner, or players they allow, can edit the world here.");
    const gone = [];
    for (const id of ids) {
      const r = placed.get(world, id);
      if (!r || r.cat !== CAT || placed.lockedFor?.(world, id, c)) continue;
      placed.drop(world, id);
      gone.push(id);
    }
    if (gone.length) broadcast(world, { t: "world_reset", ids: gone });
  }

  function run(c, world, m) {
    switch (m.t) {
      case "world_edit": edit(c, world, m); return true;
      case "world_reset": if (typeof m.id === "string" && cellOf(m.id)) { if (allowed(c, 8, 24)) reset(c, world, [m.id]); } return true;
      case "world_reset_cell": {
        const k = typeof m.cell === "string" && /^-?\d{1,4}_-?\d{1,4}$/.test(m.cell) ? m.cell : null;
        if (!k || !allowed(c, 1, 3)) return true;
        reset(c, world, placed.list(world, CAT).filter((r) => r.id.startsWith(`w:${k}/`) || (k === "0_0" && r.id.startsWith("w:court/"))).map((r) => r.id));
        return true;
      }
      case "world_reset_all":
        if (!allowed(c, .2, 1)) return true;
        if (!allows(world, c, "manage")) { error(c, "", "Only the server owner can put the whole world back."); return true; }
        reset(c, world, placed.list(world, CAT).map((r) => r.id));
        return true;
    }
    return false;
  }

  function handle(c, m) {
    if (typeof m.t !== "string" || !m.t.startsWith("world_")) return false;
    const world = worldOf(c);
    if (!world) return true;
    if (!world.placedLoaded) { placed.ready(world).then(() => { if (c.room === world.id) run(c, world, m); }); return true; }
    return run(c, world, m);
  }

  return { handle, cellOf, list: (world) => placed.list(world, CAT).map(wire) };
}
