// Lights, particle emitters and empty objects placed in Create mode (the
// game's Assets/Studio/Placeables).
//
// The server:
//   - checks every object before sharing it: known kinds and fields only,
//     numbers clamped to the game's ranges, colours as #RRGGBB, clean names;
//   - decides who may build (the same rules and "Everyone can build" switch as
//     scripts.js) and who may edit (the owner, the server owner or staff);
//   - limits how many of each kind a server and a player may have;
//   - keeps them in the shared placed-object store (placed.js, cat "fx",
//     kind Light / Emitter / Empty, data = settings JSON with the parent's id,
//     state = changes made by scripts, reported by the keeper's game), so they
//     come back after a restart.
//
// Empty objects group the others: data.parent names an Empty in the same
// world. Moving an empty sends the empty and its children in one fx_update.
// Removing an empty moves anything still inside it to the top level.
// While another player has an object selected (placed.js edit lock) it can't be changed or removed.
//
// Messages (game -> server): fx_place {items}, fx_update {items}, fx_remove {ids}.
// (server -> game): fx_put {items}, fx_gone {ids}, fx_error {msg}; objects also arrive in placed_world.
import { allows } from "./perms.js";   // who may build, edit and shape here (server permissions)

const env = (name, fallback) => Number(process.env[name]) || fallback;
export const FX_LIMITS = {
  batch: 32, name: 32, reach: env("FX_REACH", 60),
  server: { Light: env("FX_LIGHTS_PER_SERVER", 64), Emitter: env("FX_EMITTERS_PER_SERVER", 48), Empty: env("FX_EMPTIES_PER_SERVER", 200), Range: 64, Road: 128, Roadside: 512, Shelving: 512, Camp: 96, Workshop: 256, Wildlife: 96, Nature: 768, Water: 32, Blaze: 32 },
  player: { Light: env("FX_LIGHTS_PER_PLAYER", 24), Emitter: env("FX_EMITTERS_PER_PLAYER", 16), Empty: env("FX_EMPTIES_PER_PLAYER", 80), Range: 24, Road: 48, Roadside: 160, Shelving: 160, Camp: 32, Workshop: 96, Wildlife: 32, Nature: 256, Water: 12, Blaze: 12 },
};
export const FX_KINDS = ["Light", "Emitter", "Empty", "Range", "Road", "Roadside", "Shelving", "Camp", "Workshop", "Wildlife", "Nature", "Water", "Blaze"];
const LIGHT_TYPES = ["Point", "Spot", "Area", "Directional"];
const LIGHT_WHEN = ["Always", "Night", "Day"];
const SHAPES = ["Point", "Sphere", "Box", "Cone", "Ring"];
const LOOKS = ["Dot", "Puff", "Streak", "Ring", "Chip", "Flame", "Drop", "Leaf"];
const RECIPES = ["Custom", "Smoke", "Fire", "Embers", "Sparks", "Steam", "Exhaust", "Dust", "Leaves", "Fireflies", "Droplets", "Debris", "WoodChips", "Rain", "Snow", "FallingLeaves", "Mist", "Ripples", "DustMotes", "Orbs"];
const OFFICIAL_BUILD = (process.env.SCRIPTS_OFFICIAL || "staff").toLowerCase();
const ID = /^f[0-9a-f]{8}$/;

const round = (v) => Math.round(v * 1000) / 1000;
const num = (v, lo, hi, fallback) => (Number.isFinite(v) ? round(Math.max(lo, Math.min(hi, v))) : fallback);
const text = (raw, max) => String(raw ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").slice(0, max);
const pick = (v, list, fallback) => (list.includes(v) ? v : fallback);
const bool = (v, fallback) => (typeof v === "boolean" ? v : fallback);
const hex = (v, fallback) => (typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v) ? v.toUpperCase() : fallback);
const angle = (v) => round((((Number.isFinite(v) ? v : 0) % 360) + 360) % 360);
const size = (v) => (Number.isFinite(v) && v > 0 ? round(Math.min(1000, Math.max(0.1, v))) : 1);
const name = (v, fallback) => text(v, FX_LIMITS.name).trim() || fallback;
const parentOf = (v) => (typeof v === "string" && ID.test(v) ? v : "");

// Cleans one object's settings. Returns { data, parsed } or { error }.
export function checkSettings(kind, raw) {
  if (!FX_KINDS.includes(kind)) return { error: "Unknown kind of object." };
  // Unity may serialize all 48 point triples at full float precision, plus
  // the shared FieldSettings fields. Only cleaned, rounded coordinates persist.
  const limit = kind === "Road" ? 6144 : 4096;
  if (typeof raw !== "string" || raw.length > limit) return { error: "Those settings aren't valid." };
  let d;
  try { d = JSON.parse(raw); } catch { return { error: "Those settings aren't valid." }; }
  if (!d || typeof d !== "object" || Array.isArray(d)) return { error: "Those settings aren't valid." };
  let s;
  if (kind === "Light") {
    s = { v: 1, name: name(d.name, "Light"), type: pick(d.type, LIGHT_TYPES, "Point"), color: hex(d.color, "#FFC48A"),
          intensity: num(d.intensity, 0, 8, 2), range: num(d.range, 0.5, 40, 10), angle: num(d.angle, 10, 160, 60),
          w: num(d.w, 0.1, 8, 1), h: num(d.h, 0.1, 8, 1), shadows: bool(d.shadows, false), flicker: bool(d.flicker, false),
          flickerMode: pick(d.flickerMode, ["Classic", "Torch", "Neon", "Campfire"], "Classic"),
          flickerSpeed: num(d.flickerSpeed, .1, 2, 1), flickerAmount: num(d.flickerAmount, 0, 1, 1),
          when: pick(d.when, LIGHT_WHEN, "Always"), on: bool(d.on, true), bulb: bool(d.bulb, true), parent: parentOf(d.parent) };
    if (s.type === "Point" && ["Flush ceiling light","Pendant light","Wall sconce"].includes(d.fixture))
      s.fixture = d.fixture;
  } else if (kind === "Emitter") {
    s = { v: 1, name: name(d.name, "Emitter"), recipe: pick(d.recipe, RECIPES, "Custom"), rate: num(d.rate, 0, 200, 10),
          color: hex(d.color, "#FFFFFF"), bright: num(d.bright, 0, 4, 1), alpha: num(d.alpha, 0, 1, 1), color2: hex(d.color2, "#FFFFFF"),
          size: num(d.size, 0.005, 1.5, 0.1), grow: num(d.grow, 0, 10, 1), life: num(d.life, 0.1, 10, 2), speed: num(d.speed, 0, 20, 1),
          spread: num(d.spread, 0, 2, 0.3), gravity: num(d.gravity, -2, 2, 0), drag: num(d.drag, 0, 10, 0.5),
          shape: pick(d.shape, SHAPES, "Point"), radius: num(d.radius, 0, 5, 0.2), look: pick(d.look, LOOKS, "Puff"),
          glow: bool(d.glow, false), lit: bool(d.lit, true), windy: bool(d.windy, true), swirl: bool(d.swirl, true),
          stretch: bool(d.stretch, false), collide: bool(d.collide, false), on: bool(d.on, true), parent: parentOf(d.parent) };
  } else if (kind !== "Empty") {
    s = { v: 1, name: name(d.name, kind), parent: parentOf(d.parent) };
    const index = (a,lo,hi,def=0) => Math.round(num(a,lo,hi,def));
    if (kind === "Water") Object.assign(s, {
      width: num(d.width,.5,60,10), length: num(d.length,.5,60,8), depth: num(d.depth,.15,10,1.4),
      wave: num(d.wave,0,.45,.085), speed: num(d.speed,0,3,1), opacity: num(d.opacity,.15,1,.66),
      color: hex(d.color,"#23818C"), foam: bool(d.foam,true), ripples: bool(d.ripples,true)
    });
    if (kind === "Blaze") Object.assign(s, {
      height: num(d.height,.2,6,1.6), width: num(d.width,.25,8,1.1), intensity: num(d.intensity,.2,2,1),
      wind: num(d.wind,-1,1,0), color: hex(d.color,"#FF7B24"), smoke: bool(d.smoke,true),
      sparks: bool(d.sparks,true), light: bool(d.light,true), damage: d.damage === true,
      // Spread is a subset of damaging fire. The same owner/staff checks
      // below guard both new and edited fires, including position changes.
      spread: d.damage === true && d.spread === true, spreadRate: num(d.spreadRate, .25, 2, 1)
    });
    if (kind === "Roadside") Object.assign(s,{variant:index(d.variant,0,8),light:bool(d.light,true)});
    if (kind === "Wildlife") Object.assign(s,{variant:index(d.variant,0,4),look:index(d.look,0,59)});
    // Workshop scenery owns no inventory. Variant IDs follow WorkshopKit.Names.
    if (kind === "Workshop") Object.assign(s, {
      variant: index(d.variant, 0, 216), finish: index(d.finish, 0, 5)
    });
    if (kind === "Camp") {
      if(!Number.isInteger(d.variant) || d.variant<0 || d.variant>16) return {error:"Unknown camper."};
      s.variant=d.variant;
    }
    if (kind === "Shelving") Object.assign(s, {
      variant: index(d.variant, 0, 9), finish: index(d.finish, 0, 5), stocked: bool(d.stocked, false)
    });
    if (kind === "Nature") Object.assign(s, {variant:index(d.variant,0,95), sway:num(d.sway,0,2,1)});
    if (kind === "Range") Object.assign(s, {
      variant: index(d.variant,0,2), radius: num(d.radius,.18,.6,.34), travel:num(d.travel,1,10,3),
      reset:num(d.reset,.5,6,2), speed:num(d.speed,.25,3,1)
    });
    if (kind === "Road") {
      if (!Array.isArray(d.points) || d.points.length < 2 || d.points.length > 48)
        return { error: "Use 2 to 48 points for each road." };
      const points = [];
      for (const p of d.points) {
        if (!p || ![p.x,p.y,p.z].every(Number.isFinite) || Math.abs(p.x)>512 || Math.abs(p.y)>128 || Math.abs(p.z)>512)
          return { error: "Invalid road point." };
        const last = points.at(-1);
        if (last && Math.hypot(p.x-last.x,p.z-last.z)<.4) return { error: "Space road points farther apart." };
        points.push({ x:round(p.x), y:round(p.y), z:round(p.z) });
      }
      Object.assign(s,{variant:index(d.variant,0,6), points, width:num(d.width,2,16,6), shoulder:num(d.shoulder,0,3.5,.45),
        smooth:num(d.smooth,0,1,.72), thickness:num(d.thickness,.03,1,.14), lines:bool(d.lines,true),
        lanes:index(d.lanes,1,4,2), surface:index(d.surface,0,5)});
    }
  } else {
    s = { v: 1, name: name(d.name, "Empty"), parent: parentOf(d.parent) };
    if (d.camera === true) s.camera = true;
  }
  return { data: JSON.stringify(s), parsed: s };
}

// Live state from scripts: { on: -1|0|1, color: "" | "#RRGGBB", intensity: -1 | 0..8, rate: -1 | 0..200 }.
export function checkState(raw) {
  let s;
  try { s = JSON.parse(raw); } catch { return null; }
  if (!s || typeof s !== "object" || Array.isArray(s)) return null;
  return JSON.stringify({ on: s.on === 1 ? 1 : s.on === 0 ? 0 : -1, color: hex(s.color, ""),
                          intensity: Number.isFinite(s.intensity) && s.intensity >= 0 ? num(s.intensity, 0, 8, -1) : -1,
                          rate: Number.isFinite(s.rate) && s.rate >= 0 ? num(s.rate, 0, 200, -1) : -1 });
}

// Full replacement, including [] when the last patch goes out. Send once per
// change per viewer so late arrivals catch up even when the fire is stable.
// These patches belong only to the live simulation, never to a saved map.
export function sendFirePatches(world, patches, sendText) {
  if (world.draft) return;
  const wire = JSON.stringify({ t: "fire_patches", patches });
  for (const c of world.players.values()) {
    if (c.draft || c.draftJoining || c.room !== world.id) {
      c.fireWire = null;
      continue;
    }
    if (c.fireWire === wire || !c.ws || c.ws.readyState !== c.ws.OPEN) continue;
    sendText(c, wire);
    c.fireWire = wire;
  }
}

export function createFX({ servers, send, broadcast, rank, placed, serve }) {
  const CAT = "fx";
  const worldOf = (c) => (c.room ? servers.get(c.room) : null);
  const error = (c, msg) => send(c.ws, { t: "fx_error", msg });
  const everyone = (world) => placed.meta(world, "scripts.everyone") !== false;
  const all = (world) => placed.list(world, CAT);
  const wire = (r) => ({ id: r.id, kind: r.kind, label: r.label, owner: r.owner, ownerName: r.ownerName, data: r.data, state: r.state || "",
                         x: r.x, y: r.y, z: r.z, rx: r.rx, ry: r.ry, rz: r.rz, sx: r.sx, sy: r.sy, sz: r.sz });

  function allowed(c, kind, perSecond, burst) {
    const now = Date.now();
    const b = (c.fxRate ||= {})[kind] ||= { tokens: burst, at: now };
    b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * perSecond);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  function canBuild(c, world) {
    if (c.guest) return false;
    if (rank(c) >= 1) return true;
    if (world.official) return OFFICIAL_BUILD === "all";
    return allows(world, c, "build", placed);
  }
  const canEdit = (c, world, r) => !c.guest && (r.owner === c.user || rank(c) >= 1 || allows(world, c, "edit", placed));
  placed.editable?.(CAT, canEdit);   // who may hold the edit lock while selecting it in Create mode (placed.js)
  const busy = (c, world, r) => {
    if(world.campLinks?.has(r.id)){error(c,"Unhitch the trailer before editing it.");return true;}
    const l = placed.lockedFor?.(world, r.id, c);
    if (l) error(c, `${l.name || "Someone"} is editing that right now.`);
    return !!l;
  };
  const refuseBuild = (c, world) => error(c, world.official ? "Only staff can build on official servers." : c.guest ? "Guests can't build. Create an account to build." : "Only the server owner can build here.");

  function near(c, x, y, z) {
    const s = c.state;
    if (!s) return true;
    return Math.hypot(s.x - x, s.y - y, s.z - z) <= FX_LIMITS.reach;
  }

  const items = (m) => (Array.isArray(m.items) ? m.items.slice(0, FX_LIMITS.batch + 1) : []);

  // The parent must be an Empty in this world (or in the same batch) that the player may change, without loops.
  function parentOk(c, world, id, parent, batch) {
    if (!parent) return true;
    if (parent === id) return false;
    const pending = batch.get(parent);
    const p = pending || placed.get(world, parent);
    if (!p || p.cat !== CAT || p.kind !== "Empty") return false;
    if (!pending && !canEdit(c, world, p)) return false;
    // Walk up: never reach this object again.
    let at = p, guard = 0;
    while (at && guard++ < 64) {
      const up = parentOf(JSON.parse(at.data || "{}").parent);
      if (!up) return true;
      if (up === id) return false;
      at = batch.get(up) || placed.get(world, up);
    }
    return guard < 64;
  }

  function place(c, m) {
    const world = worldOf(c);
    if (!world) return;
    if (!canBuild(c, world)) return refuseBuild(c, world);
    if (!allowed(c, "place", 2, 6)) return error(c, "Slow down a little.");
    const list = items(m);
    if (!list.length) return;
    if (list.length > FX_LIMITS.batch) return error(c, `At most ${FX_LIMITS.batch} objects at once.`);
    const have = all(world);
    const staff = rank(c) >= 1;
    const adding = Object.fromEntries(FX_KINDS.map(k => [k,0]));
    const batch = new Map();
    const made = [];
    for (const it of list) {
      if (!it || typeof it !== "object") return error(c, "That object isn't valid.");
      const checked = checkSettings(it.kind, it.data);
      if (checked.error) return error(c, checked.error);
      if (checked.parsed.damage && !staff && c.user !== world.owner)
        return error(c, "Only the server owner or staff can place damaging fire.");
      const id = typeof it.id === "string" && ID.test(it.id) && !placed.get(world, it.id) && !batch.has(it.id) ? it.id : null;
      if (!id) return error(c, "That object has a bad id.");
      const x = num(it.x, -5000, 5000, 0), y = num(it.y, -5000, 5000, 0), z = num(it.z, -5000, 5000, 0);
      if (!near(c, x, y, z)) return error(c, "Place it close to you.");
      adding[it.kind]++;
      const rec = { id, cat: CAT, kind: it.kind, owner: c.user, ownerName: c.name || "", label: checked.parsed.name,
                    x, y, z, rx: angle(it.rx), ry: angle(it.ry), rz: angle(it.rz), sx: size(it.sx), sy: size(it.sy), sz: size(it.sz),
                    data: checked.data, state: "" };
      batch.set(id, rec);
      made.push(rec);
    }
    for (const kind of FX_KINDS) {
      if (!adding[kind]) continue;
      const word = kind === "Light" ? "lights" : kind === "Emitter" ? "emitters" : kind === "Empty" ? "empty objects" : kind.toLowerCase() + " objects";
      if (have.filter((r) => r.kind === kind).length + adding[kind] > FX_LIMITS.server[kind]) return error(c, `This server has the most ${word} allowed (${FX_LIMITS.server[kind]}).`);
      if (!staff && have.filter((r) => r.kind === kind && r.owner === c.user).length + adding[kind] > FX_LIMITS.player[kind]) return error(c, `You have placed the most ${word} allowed (${FX_LIMITS.player[kind]}).`);
    }
    for (const rec of made) {
      const parent = parentOf(JSON.parse(rec.data).parent);
      if (!parentOk(c, world, rec.id, parent, batch)) return error(c, "Objects can only go inside your own empty objects.");
    }
    const saved = made.map((r) => placed.put(world, r));
    broadcast(world, { t: "fx_put", items: saved.map(wire) });
  }

  function update(c, m) {
    const world = worldOf(c);
    if (!world) return;
    if (!allowed(c, "update", 6, 15)) return error(c, "Slow down a little.");
    const list = items(m);
    if (!list.length) return;
    if (list.length > FX_LIMITS.batch) return error(c, `At most ${FX_LIMITS.batch} objects at once.`);
    const batch = new Map();
    const next = [];
    for (const it of list) {
      if (!it || typeof it !== "object") continue;
      const r = placed.get(world, String(it.id || ""));
      if (!r || r.cat !== CAT) continue;
      if (!canEdit(c, world, r)) { error(c, "Only the owner, the server owner or staff can change this."); continue; }
      if (busy(c, world, r)) continue;
      if (r.kind === "Blaze" && rank(c)<1 && c.user !== world.owner && checkSettings(r.kind,r.data).parsed?.damage)
        return error(c, "Only the server owner or staff can move damaging fire.");
      const n = { ...r };
      if (typeof it.data === "string" && it.data !== r.data) {
        const checked = checkSettings(r.kind, it.data);
        if (checked.error) return error(c, checked.error);
        if (checked.parsed.damage && rank(c)<1 && c.user !== world.owner)
          return error(c, "Only the server owner or staff can enable fire damage.");
        n.data = checked.data;
        n.label = checked.parsed.name;
        if (r.kind !== "Shelving" && r.kind !== "Camp" && r.kind !== "Workshop") n.state = "";   // Shelf inventory survives changes of style.
      }
      const x = num(it.x, -5000, 5000, r.x), y = num(it.y, -5000, 5000, r.y), z = num(it.z, -5000, 5000, r.z);
      if (Math.hypot(x - r.x, y - r.y, z - r.z) > 0.001 && !near(c, x, y, z)) { error(c, "Move it close to you."); continue; }
      Object.assign(n, { x, y, z });
      for (const k of ["rx", "ry", "rz"]) if (Number.isFinite(it[k])) n[k] = angle(it[k]);
      for (const k of ["sx", "sy", "sz"]) if (Number.isFinite(it[k])) n[k] = size(it[k]);
      batch.set(n.id, n);
      next.push(n);
    }
    const ok = [];
    for (const n of next) {
      const parent = parentOf(JSON.parse(n.data).parent);
      const old = parentOf(JSON.parse(placed.get(world, n.id).data).parent);
      if (parent !== old && !parentOk(c, world, n.id, parent, batch)) { error(c, "Objects can only go inside your own empty objects."); continue; }
      ok.push(n);
    }
    if (!ok.length) return;
    const saved = ok.map((n) => placed.put(world, n));
    broadcast(world, { t: "fx_put", items: saved.map(wire) });
  }

  function remove(c, m) {
    const world = worldOf(c);
    if (!world) return;
    if (!allowed(c, "remove", 2, 6)) return error(c, "Slow down a little.");
    const ids = (Array.isArray(m.ids) ? m.ids : []).slice(0, FX_LIMITS.batch).map((v) => String(v || ""));
    const gone = [];
    for (const id of ids) {
      const r = placed.get(world, id);
      if (!r || r.cat !== CAT) continue;
      if (!canEdit(c, world, r)) { error(c, "Only the owner, the server owner or staff can remove this."); continue; }
      if (busy(c, world, r)) continue;
      if ((r.kind === "Shelving" || r.kind === "Camp") && r.state) {
        const contents = JSON.parse(r.state);
        if (contents.items?.length) { error(c, "Empty this shelf before removing it."); continue; }
      }
      placed.drop(world, id);
      gone.push(id);
    }
    if (!gone.length) return;
    broadcast(world, { t: "fx_gone", ids: gone });
    // Anything still inside a removed empty moves to the top level.
    const goneSet = new Set(gone);
    const moved = [];
    for (const r of all(world)) {
      let d;
      try { d = JSON.parse(r.data); } catch { continue; }
      if (!goneSet.has(parentOf(d.parent))) continue;
      d.parent = "";
      moved.push(placed.put(world, { ...r, data: JSON.stringify(d) }));
    }
    for (let i = 0; i < moved.length; i += FX_LIMITS.batch) broadcast(world, { t: "fx_put", items: moved.slice(i, i + FX_LIMITS.batch).map(wire) });
  }

  function handle(c, m) {
    if (typeof m.t !== "string" || !m.t.startsWith("fx_")) return false;
    const world = worldOf(c);
    if (!world) return true;
    if (!world.placedLoaded) { placed.ready(world).then(() => { if (c.room === world.id) run(c, m); }); return true; }
    return run(c, m);
  }
  function run(c, m) {
    switch (m.t) {
      case "fx_consume": {
        const world = worldOf(c), p = c.state;
        if (!serve || !p || !world || !allowed(c,"consume",2,4) || typeof m.id !== "string" || !ID.test(m.id)) return true;
        const r = placed.get(world,m.id);
        if (!r || r.cat !== CAT || r.kind !== "Workshop" || busy(c,world,r)) return true;
        if (!(Math.hypot(p.x-r.x,p.y+1.12-r.y,p.z-r.z) <= 2.65)) { error(c,"Get closer to the food."); return true; }
        let data, state;
        try { data=JSON.parse(r.data); state=JSON.parse(r.state || "{}"); } catch { return true; }
        const now=Date.now();
        if (state?.servingUntil > now) { error(c,"That serving was taken."); return true; }
        let saved;
        const ok = serve(c,world,data?.variant,()=> {
          saved=placed.put(world,{...r,state:JSON.stringify({servingUntil:now+300000})});
          return !!saved;
        });
        if (ok) broadcast(world,{t:"fx_put",items:[wire(saved)]});
        else error(c,"Cannot eat or drink that right now.");
        return true;
      }
      case "fx_hit": {
        // Cosmetic target reaction only. No XP, loot, damage or other players' scores.
        const world=worldOf(c);
        if (!world || !c.state || !allowed(c,"hit",15,22) || !ID.test(String(m.id)) ||
            !Number.isFinite(m.x) || !Number.isFinite(m.y) || Math.hypot(m.x,m.y)>1.004) return true;
        const r=placed.get(world,m.id);
        if (!r || r.cat!==CAT || r.kind!=="Range" || !(Math.hypot(c.state.x-r.x,c.state.y-r.y,c.state.z-r.z)<350)) return true;
        broadcast(world,{ t:"fx_hit", id:r.id, x:round(m.x), y:round(m.y), side:m.side===-1?-1:1 },c);
        return true;
      }
      case "fx_place": place(c, m); return true;
      case "fx_update": update(c, m); return true;
      case "fx_remove": remove(c, m); return true;
    }
    return false;
  }

  return { handle, checkSettings, checkState, LIMITS: FX_LIMITS };
}
