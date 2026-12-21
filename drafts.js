// Private editing ("Scene" in Create mode). A player who switches Create mode to
// Private gets their own copy of the server's placed objects (everything Create
// mode makes: scripts, base pieces, models, lights, terrain, UI, media, prefabs,
// components, materials). Their edits change only that copy, and only they see
// it; everyone else keeps seeing the live world. Publish copies their changes
// into the live world; Discard throws the copy away.
//
// How it works: a draft is a world object of its own with the same id, owner and
// settings as the live world and a copy of its placed map (placed.js keeps it in
// memory only). The Create mode modules look worlds up with servers.get(c.room);
// they get `view(servers)`, which answers with the player's draft while a
// message of theirs is being handled (scope), including the promises it starts.
// Their broadcasts go through `quiet(broadcast)`, which skips players who are
// drafting when the world is a live one, so live edits don't land in a draft.
//
//   game -> server  draft_on            start (or resume) private editing
//                   draft_off {discard} back to the live world; the draft is kept
//                                       (DRAFT_KEEP_MS after the player leaves) unless discard
//                   draft_publish       copy my changes into the live world
//   server -> game  draft_state {on, changes, resumed}
//                   draft_published {put, removed, skipped: [{id, label, why}]}
//                   world_reload        ask for the world again (script_hello, build_hello)
//
// Publishing compares three versions of each object: the live world when the
// draft started (base), the draft, and the live world now. Objects the player
// didn't change are left alone. A change is skipped when someone else changed or
// removed the same object meanwhile, or is editing it right now (edit lock).
// Every change in the draft already passed the same module checks (permissions,
// limits, claims) as a live edit by the same player would.
import { AsyncLocalStorage } from "node:async_hooks";

const KEEP_MS = Number(process.env.DRAFT_KEEP_MS) || 30 * 60 * 1000;
const COUNT_MS = 300;
// Live state (scripts' doors, lamps, variables) is play, not an edit.
const SAME_FIELDS = ["cat", "kind", "owner", "ownerName", "label", "x", "y", "z", "rx", "ry", "rz", "sx", "sy", "sz", "data"];

export function createDrafts({ servers, placed, send, rank = () => 0 }) {
  const scope = new AsyncLocalStorage();
  const kept = new Map();   // `${user}|${placed key}` -> { draft, base, live, timer }

  const copyMap = (map) => new Map([...map].map(([id, r]) => [id, { ...r }]));
  const liveMap = (live) => { placed.list(live); return live.placed; };   // list() makes sure the map exists

  function same(a, b) {
    if (!a || !b) return !a && !b;
    for (const f of SAME_FIELDS) if (a[f] !== b[f]) return false;
    return true;
  }

  function keyFor(c, live) { return `${c.user}|${placed.keyOf(live)}`; }

  function makeDraft(c, live) {
    const base = copyMap(liveMap(live));
    const draft = {
      id: live.id, name: live.name, max: live.max, official: live.official, owner: live.owner, ownerName: live.ownerName,
      access: live.access, listed: false, pvp: live.pvp, created: live.created, spawns: live.spawns, banned: live.banned,
      invited: live.invited, secret: live.secret, ghosts: new Map(), nextNet: 1,
      players: new Map(), draft: true, live,
      placed: copyMap(base), placedKey: "d:" + keyFor(c, live), placedLoaded: true,
    };
    return { draft, base };
  }

  // The world a player's Create mode messages go to: their draft, else the live world.
  function worldOf(c) {
    const live = c.room ? servers.get(c.room) : null;
    if (!live) return null;
    const d = c.draft;
    return d && d.live === live ? d : live;
  }

  // What the modules get instead of `servers`.
  function view(map) {
    return new Proxy(map, {
      get(target, prop) {
        if (prop === "get") return (id) => {
          const c = scope.getStore();
          const d = c?.draft;
          if (d && d.id === id && target.get(id) === d.live) return d;
          return target.get(id);
        };
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  }

  // Wrapped broadcast for the modules: drafting players don't hear live edits.
  function quiet(broadcast) {
    return (world, obj, except) => {
      if (!world || world.draft) return broadcast(world, obj, except);
      let any = false;
      for (const p of world.players.values()) if (p.draft) { any = true; break; }
      if (!any) return broadcast(world, obj, except);
      const text = JSON.stringify(obj);
      for (const p of world.players.values()) {
        if (p === except || p.draft || p.ws?.readyState !== p.ws?.OPEN) continue;
        p.ws.send(text);
      }
    };
  }

  // Runs a module's handler with the player's draft in view.
  function run(c, fn) {
    if (!c.draft) return fn();
    const out = scope.run(c, fn);
    countSoon(c);
    return out;
  }

  // ---- Things that would leak out of a draft ----
  // Items and resources are real everywhere, so nothing in a draft may hand them
  // out or take them: script and component gives, storage boxes, breaking pieces
  // (bags). Base building with costs stays live-only for everyone but the
  // server's owner and staff (removing a live piece in a draft would refund it).
  const ALWAYS = new Set(["script_give", "comp_pickup", "build_box", "build_hit"]);
  const PRICED = new Set(["build_place", "build_remove", "build_repair"]);
  const buildFree = (live) => { const v = placed.meta(live, "build.free"); return v === undefined ? process.env.BUILD_FREE === "1" : v === true; };
  function refuse(c, m) {
    if (!c.draft || typeof m?.t !== "string") return false;
    let why = "";
    if (ALWAYS.has(m.t)) why = "That only works in the live world. Switch Create mode to Live, or test with Play.";
    else if (PRICED.has(m.t) && !buildFree(c.draft.live) && c.draft.live.owner !== c.user && rank(c) < 1)
      why = "Base pieces cost resources on this server, so build them in Live mode.";
    if (!why) return false;
    send(c.ws, { t: "draft_note", text: why, about: m.t });
    return true;
  }

  // ---- Changes ----
  function diff(entry) {
    const { draft, base } = entry;
    const out = [];
    const ids = new Set([...base.keys(), ...draft.placed.keys()]);
    for (const id of ids) {
      const b = base.get(id) || null, d = draft.placed.get(id) || null;
      if (!same(b, d)) out.push({ id, b, d });
    }
    return out;
  }

  function countSoon(c) {
    if (c.draftCountTimer) return;
    c.draftCountTimer = setTimeout(() => {
      c.draftCountTimer = null;
      const e = c.draft && kept.get(c.draftKey);
      if (e) send(c.ws, { t: "draft_state", on: true, changes: diff(e).length });
    }, COUNT_MS);
    c.draftCountTimer.unref?.();
  }

  // ---- Start / stop ----
  async function on(c) {
    const live = c.room ? servers.get(c.room) : null;
    if (!live || !c.user || c.guest) return send(c.ws, { t: "draft_state", on: false, changes: 0, error: c.guest ? "Guests can't edit privately. Create an account first." : "" });
    await placed.ready(live);
    if (c.room !== live.id) return;
    const key = keyFor(c, live);
    let e = kept.get(key);
    let resumed = !!e;
    if (e && e.live !== live) { kept.delete(key); e = null; resumed = false; }   // the server was closed and made again
    if (!e) { e = { ...makeDraft(c, live), live }; kept.set(key, e); }
    clearTimeout(e.timer);
    e.timer = null;
    e.draft.players = new Map([[c.id, c]]);
    e.draft.owner = live.owner;   // the owner can change while the draft waits
    e.draft.ownerName = live.ownerName;
    c.draft = e.draft;
    c.draftKey = key;
    send(c.ws, { t: "draft_state", on: true, changes: diff(e).length, resumed });
    send(c.ws, { t: "world_reload" });
  }

  function off(c, discard) {
    const key = c.draftKey;
    const e = key && kept.get(key);
    const wasOn = !!c.draft;
    detach(c);
    if (e && discard) { clearTimeout(e.timer); kept.delete(key); }
    send(c.ws, { t: "draft_state", on: false, changes: e && !discard ? diff(e).length : 0 });
    if (wasOn) send(c.ws, { t: "world_reload" });
  }

  // The player is no longer looking at their draft (switched off, left the server, disconnected).
  function detach(c) {
    const key = c.draftKey;
    const e = key && kept.get(key);
    c.draft = null;
    c.draftKey = null;
    if (!e) return;
    e.draft.players = new Map();
    clearTimeout(e.timer);
    e.timer = setTimeout(() => kept.delete(key), KEEP_MS);
    e.timer.unref?.();
  }

  // ---- Publish ----
  function publish(c) {
    const e = c.draft && kept.get(c.draftKey);
    if (!e) return send(c.ws, { t: "draft_published", put: 0, removed: 0, skipped: [], error: "You're not editing privately." });
    const live = e.live;
    if (servers.get(c.room) !== live) return;
    const lm = liveMap(live);
    let put = 0, removed = 0;
    const skipped = [];
    for (const { id, b, d } of diff(e)) {
      const l = lm.get(id) || null;
      const label = (d || b)?.label || (d || b)?.kind || id;
      if (!same(b, l) && !same(d, l)) { skipped.push({ id, label, why: l ? "changed by someone else" : "removed by someone else" }); continue; }
      const lock = placed.lockedFor?.(live, id, c);
      if (lock) { skipped.push({ id, label, why: `${lock.name || "someone"} is editing it` }); continue; }
      if (same(d, l)) continue;   // already live
      // State is deliberately absent from same(). A live deposit can follow a
      // private deletion. Preserve that storage and let the editor retry later.
      if (l?.state && (l.cat === "build" || (l.cat === "fx" && l.kind === "Shelving")) &&
          (!d || d.cat !== l.cat || d.kind !== l.kind)) {
        let occupied = true;
        try { occupied = !!JSON.parse(l.state)?.items?.length; } catch { /* keep unreadable state */ }
        if (occupied) { skipped.push({ id, label, why: "empty the live storage first" }); continue; }
      }
      if (!d) { if (placed.drop(live, id)) removed++; }
      else { placed.put(live, { ...d, state: l ? l.state : d.state }); put++; }
      if (live.scriptRevs && (d || b)?.cat === "script") {   // scripts.js edit conflicts: what others hold is out of date now
        const r = live.scriptRevs.get(id);
        if (d) live.scriptRevs.set(id, { rev: (r?.rev || 0) + 1, by: c.user }); else live.scriptRevs.delete(id);
      }
    }
    // Start again from the live world as it is now; skipped changes stay in the draft.
    const keep = new Map(skipped.map((s) => [s.id, e.draft.placed.get(s.id) || null]));
    e.base = copyMap(lm);
    e.draft.placed = copyMap(lm);
    for (const [id, r] of keep) { if (r) e.draft.placed.set(id, { ...r }); else e.draft.placed.delete(id); }
    for (const s of skipped) { const b = lm.get(s.id); if (b) e.base.set(s.id, { ...b }); }
    send(c.ws, { t: "draft_published", put, removed, skipped });
    send(c.ws, { t: "draft_state", on: true, changes: diff(e).length });
    if (put || removed) {
      console.log(`${c.name} published ${put + removed} private edits to ${live.name}`);
      for (const p of live.players.values()) if (p !== c && !p.draft) send(p.ws, { t: "world_reload", by: c.name || "" });
    }
    send(c.ws, { t: "world_reload" });
  }

  function handle(c, m) {
    switch (m.t) {
      case "draft_on": on(c).catch((err) => console.error(`draft_on: ${err.message}`)); return true;
      case "draft_off": off(c, m.discard === true); return true;
      case "draft_publish": publish(c); return true;
    }
    return false;
  }

  // The live world a player's draft came from was closed: drafts of it go too.
  function closed(live) {
    for (const [key, e] of [...kept]) if (e.live === live) { clearTimeout(e.timer); kept.delete(key); }
  }

  return { handle, refuse, run, view, quiet, worldOf, detach, closed, diff: (c) => { const e = c.draft && kept.get(c.draftKey); return e ? diff(e) : []; },
           size: () => kept.size };
}
