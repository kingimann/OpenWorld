import {cleanTrial,trialPass,trialMove} from "./monthly-trial.js";
// Player progression (Unity: Assets/Studio/Progress). Everything here is
// decided on the server; the game only shows it.
//
// - XP and levels. XP comes from what the server itself accepted, so nothing
//   in the game can claim it. progress.js watches the messages the server sends
//   (server.js calls sent() from send() and seen() from broadcast()):
//     quest_reward ok       a quest paid out (quests.js)       quest
//     hurt / downed         PvP blows and knockouts (play.js)  combat
//     npc_hp / npc_down     blows on NPCs, NPC knockouts       combat
//     took, chest, bag      ground items, chests, death bags   looting
//     veh                   metres driven as the driver        driving
//     build_piece           pieces placed (build.js)           building
//   Each source has an hourly XP budget, so leaving a game running or two
//   friends trading items back and forth can't farm levels.
// - Skills: XP per source. Perks: one point per level, spent on ranks
//   ({t:"perk_buy", id}); {t:"perk_reset"} refunds them (once an hour). The
//   XP perks are applied here; the others (needs, falls) by the game.
// - Lifetime stats and achievements (unlocked here, XP bonus, toast in game).
// - Saved to Supabase (player_progress, Supabase/progression.sql) with the
//   secret key: on sign-in, every few minutes, on leaving and before a restart.
//   Guests keep progress for the session only. Without SUPABASE_SECRET
//   progress lasts until the player disconnects.
//
// To the game: progress_defs (once), progress (the whole record, on sign-in,
// on progress_get and after a change to perks or achievements), xp (each gain),
// level_up, achievement. Arrays, not objects: Unity's JsonUtility reads them.

import { readFileSync } from "node:fs";

const SAVE_MS = 3 * 60_000;
const KEEP_MS = 10 * 60_000;      // a player who left keeps their record here this long (reconnects, sign-in elsewhere)
const MAX_LEVEL = 60;
const RESET_MS = 60 * 60_000;     // perk refunds: once an hour
const PVP_REPEAT_MS = 10 * 60_000;   // the same victim pays knockout XP once per 10 minutes
const NPC_REPEAT_MS = 2 * 60_000;    // the same NPC pays knockout XP once per 2 minutes
const DRIVE_STEP = 100;           // metres per driving XP
const DRIVE_JUMP = 60;            // a gap bigger than this between two reports isn't driving (respawn, seat swap)
const TRACK_LIMIT = 4000;         // ids remembered per server for dropped items, bags and pieces

// XP needed to go from `level` to the next one.
export const need = (level) => 100 + 50 * (level - 1);

export const SKILLS = [
  { id: "quest", name: "Questing" },
  { id: "combat", name: "Combat" },
  { id: "loot", name: "Looting" },
  { id: "drive", name: "Driving" },
  { id: "build", name: "Building" },
];

// Hourly XP budget per source (achievement bonuses don't count).
const BUDGET = { quest: 4000, combat: 1500, loot: 600, drive: 600, build: 800 };

// boost: the source whose XP each rank raises by 10%. effect: applied by the game.
export const PERKS = [
  { id: "scholar", name: "Scholar", desc: "Quests give 10% more XP per rank.", max: 3, level: 2, boost: "quest" },
  { id: "brawler", name: "Brawler", desc: "Fights give 10% more XP per rank.", max: 3, level: 2, boost: "combat" },
  { id: "scavenger", name: "Scavenger", desc: "Looting gives 10% more XP per rank.", max: 3, level: 2, boost: "loot" },
  { id: "roadster", name: "Roadster", desc: "Driving gives 10% more XP per rank.", max: 3, level: 2, boost: "drive" },
  { id: "architect", name: "Architect", desc: "Building gives 10% more XP per rank.", max: 3, level: 2, boost: "build" },
  { id: "forager", name: "Forager", desc: "Hunger and thirst drain 10% slower per rank.", max: 3, level: 5, effect: "needs" },
  { id: "light_feet", name: "Light feet", desc: "Hard landings hurt 20% less per rank.", max: 2, level: 8, effect: "falls" },
];
const RANK_STEP = 5;   // each rank past the first needs 5 more levels

export const STATS = [
  { id: "level", name: "Level" },
  { id: "xp", name: "Total XP" },
  { id: "quests", name: "Quests finished" },
  { id: "pvpHits", name: "Blows on players" },
  { id: "pvpDowns", name: "Players knocked out" },
  { id: "npcHits", name: "Blows on NPCs" },
  { id: "npcDowns", name: "NPCs knocked out" },
  { id: "damage", name: "Damage dealt" },
  { id: "taken", name: "Damage taken" },
  { id: "downed", name: "Times knocked out" },
  { id: "items", name: "Items picked up" },
  { id: "chests", name: "Chests looted" },
  { id: "bags", name: "Bags looted" },
  { id: "driven", name: "Metres driven", unit: "m" },
  { id: "built", name: "Pieces built" },
  { id: "minutes", name: "Minutes played", unit: "min" },
  { id: "achievements", name: "Achievements" },
];
const STAT_IDS = new Set(STATS.map((s) => s.id));

export const ACHIEVEMENTS = [
  { id: "level_5", name: "Finding your feet", desc: "Reach level 5.", stat: "level", goal: 5, xp: 100 },
  { id: "level_10", name: "Seasoned", desc: "Reach level 10.", stat: "level", goal: 10, xp: 250 },
  { id: "level_25", name: "Veteran", desc: "Reach level 25.", stat: "level", goal: 25, xp: 600 },
  { id: "quests_1", name: "First job", desc: "Finish a quest.", stat: "quests", goal: 1, xp: 50 },
  { id: "quests_10", name: "Reliable", desc: "Finish 10 quests.", stat: "quests", goal: 10, xp: 200 },
  { id: "quests_50", name: "Local legend", desc: "Finish 50 quests.", stat: "quests", goal: 50, xp: 500 },
  { id: "npc_1", name: "Scrapper", desc: "Knock out an NPC.", stat: "npcDowns", goal: 1, xp: 50 },
  { id: "npc_25", name: "Brawler of the streets", desc: "Knock out 25 NPCs.", stat: "npcDowns", goal: 25, xp: 250 },
  { id: "pvp_1", name: "First blood", desc: "Knock out another player.", stat: "pvpDowns", goal: 1, xp: 75 },
  { id: "pvp_10", name: "Feared", desc: "Knock out 10 players.", stat: "pvpDowns", goal: 10, xp: 300 },
  { id: "downed_10", name: "Back on your feet", desc: "Get knocked out 10 times.", stat: "downed", goal: 10, xp: 50 },
  { id: "chests_10", name: "Treasure hunter", desc: "Loot 10 chests.", stat: "chests", goal: 10, xp: 100 },
  { id: "items_100", name: "Magpie", desc: "Pick up 100 items.", stat: "items", goal: 100, xp: 150 },
  { id: "bags_5", name: "Finders keepers", desc: "Loot 5 bags left by others.", stat: "bags", goal: 5, xp: 100 },
  { id: "drive_1k", name: "Road trip", desc: "Drive 1 km.", stat: "driven", goal: 1000, xp: 75 },
  { id: "drive_25k", name: "Long haul", desc: "Drive 25 km.", stat: "driven", goal: 25000, xp: 400 },
  { id: "build_10", name: "Homesteader", desc: "Place 10 building pieces.", stat: "built", goal: 10, xp: 75 },
  { id: "build_250", name: "Master builder", desc: "Place 250 building pieces.", stat: "built", goal: 250, xp: 500 },
  { id: "play_60", name: "Regular", desc: "Play for an hour.", stat: "minutes", goal: 60, xp: 100 },
  { id: "play_600", name: "Resident", desc: "Play for ten hours.", stat: "minutes", goal: 600, xp: 400 },
  { id: "perk_1", name: "Specialist", desc: "Choose your first perk.", stat: "perks", goal: 1, xp: 50 },
];

const ACH_STATS = [...new Set(ACHIEVEMENTS.map((a) => a.stat))];

// The messages progress.js reads. server.js only calls in for these.
export const TAPPED = new Set(["quest_reward", "hurt", "took", "downed", "npc_hp", "npc_down", "item", "chest", "bag", "veh", "build_piece"]);

const int = (v, lo, hi) => (Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.floor(v))) : lo);

// Total XP at the start of a level, and the level for a total.
export function levelOf(xp) {
  let level = 1, floor = 0;
  while (level < MAX_LEVEL && xp >= floor + need(level)) { floor += need(level); level++; }
  return { level, into: xp - floor, need: level < MAX_LEVEL ? need(level) : 0 };
}

// Quest XP: quests.json (when the quests module is on this server) says how
// many objectives a quest has and whether it repeats.
function loadQuestTable(path = new URL("./quests.json", import.meta.url)) {
  const table = new Map();
  try {
    const file = JSON.parse(readFileSync(path, "utf8"));
    for (const q of Array.isArray(file?.quests) ? file.quests : [])
      if (typeof q?.id === "string") table.set(q.id, { objectives: Array.isArray(q.objectives) ? q.objectives.length : 1, repeatable: q.repeatable === true });
  } catch { /* no quests on this server */ }
  return table;
}

export function questXp(def) {
  if (!def) return 100;
  return def.repeatable ? 40 : 75 + 25 * Math.min(8, Math.max(1, def.objectives));
}

function fresh() {
  return { xp: 0, skills: {}, perks: {}, stats: {}, ach: {}, resetAt: 0 };
}

// A saved record from Supabase, checked field by field.
export function clean(raw, at=Date.now()) {
  const p = fresh();
  if (!raw || typeof raw !== "object") return p;
  const data = raw.data && typeof raw.data === "object" ? raw.data : raw;
  p.xp = int(Number(raw.xp ?? data.xp), 0, 1e9);
  for (const s of SKILLS) p.skills[s.id] = int(Number(data.skills?.[s.id]), 0, 1e9);
  for (const k of PERKS) { const r = int(Number(data.perks?.[k.id]), 0, k.max); if (r) p.perks[k.id] = r; }
  for (const id of STAT_IDS) { const v = int(Number(data.stats?.[id]), 0, 1e12); if (v) p.stats[id] = v; }
  for (const a of ACHIEVEMENTS) { const at = int(Number(data.ach?.[a.id]), 0, 1e10); if (at) p.ach[a.id] = at; }
  p.monthlyTrial=cleanTrial(data.monthlyTrial,at);
  p.resetAt = int(Number(data.resetAt), 0, 1e13);
  // Perks can't add up to more points than the level gives.
  const points = levelOf(p.xp).level - 1;
  let spent = 0;
  for (const k of PERKS) {
    const allowed = Math.max(0, Math.min(p.perks[k.id] || 0, points - spent));
    if (allowed) { p.perks[k.id] = allowed; spent += allowed; } else delete p.perks[k.id];
  }
  return p;
}

// Session progress made before the saved record arrived goes on top of it.
function merge(saved, session) {
  const p = saved;
  p.xp += session.xp;
  for (const s of SKILLS) p.skills[s.id] = (p.skills[s.id] || 0) + (session.skills[s.id] || 0);
  for (const [id, v] of Object.entries(session.stats)) if (id !== "level" && id !== "xp" && id !== "achievements") p.stats[id] = (p.stats[id] || 0) + v;
  for (const [id, at] of Object.entries(session.ach)) if (!p.ach[id]) p.ach[id] = at;
  for (const [id, r] of Object.entries(session.perks)) p.perks[id] = Math.max(p.perks[id] || 0, r);
  return p;
}

export function createProgress({ servers, byUser, send, secretCall, quests = loadQuestTable(), now = () => Date.now(), timers = true }) {
  const kept = new Map();   // user -> { p, until } for players who just left

  const defs = {
    t: "progress_defs", maxLevel: MAX_LEVEL,
    skills: SKILLS,
    perks: PERKS.map((k) => ({ id: k.id, name: k.name, desc: k.desc, max: k.max, level: k.level, step: RANK_STEP, effect: k.effect || "", boost: k.boost || "" })),
    stats: STATS.map((s) => ({ id: s.id, name: s.name, unit: s.unit || "" })),
    ach: ACHIEVEMENTS.map((a) => ({ id: a.id, name: a.name, desc: a.desc, stat: a.stat, goal: a.goal, xp: a.xp })),
  };

  const saves = (c) => !c.guest && !!c.user && !String(c.token || "").startsWith("guest:") && !!secretCall;

  function recordOf(c) {
    if (!c.prog) c.prog = { p: fresh(), loaded: false, dirty: false, buckets: {}, sentAt: 0, pvp: new Map(), npc: new Map(), drive: null, driveLeft: 0 };
    return c.prog;
  }

  // ---------------- Signing in and out ----------------

  async function signedIn(c) {
    const rec = recordOf(c);
    const cached = kept.get(c.user);
    kept.delete(c.user);
    if (cached?.rec.loaded) {
      rec.p = merge(cached.rec.p, rec.p);
      rec.dirty = rec.dirty || cached.rec.dirty;
      rec.loaded = true;
    } else if (saves(c)) {
      try {
        const raw = await secretCall("progress_load", { target: c.user });
        rec.p = merge(clean(raw,now()), rec.p);
        rec.loaded = true;
      } catch (e) {
        console.warn("progress_load failed:", e.message);   // for example before progression.sql ran: nothing is saved then
      }
    } else rec.loaded = true;
    if (!c.ws || c.ws.readyState !== c.ws.OPEN) return;
    send(c.ws, defs);
    settle(c);
    sendRecord(c);
  }

  function offline(c) {
    const rec = c.prog;
    if (!rec || !c.user) return;
    const guest = !saves(c);
    kept.set(c.user, { rec, until: now() + KEEP_MS, guest });
    persist(c.user, rec, guest).catch(() => {});
  }

  async function persist(user, rec, guest) {
    if (!rec?.dirty || !rec.loaded || guest || !secretCall) return;   // never overwrite a record that didn't load
    rec.dirty = false;
    const p = rec.p;
    try {
      await secretCall("progress_save", { target: user, xp: p.xp, level: levelOf(p.xp).level, data: { v: 1, skills: p.skills, perks: p.perks, stats: p.stats, ach: p.ach, monthlyTrial:p.monthlyTrial, resetAt: p.resetAt } });
    } catch (e) {
      rec.dirty = true;   // try again on the next round
      console.warn("progress_save failed:", e.message);
    }
  }

  async function saveAll() {
    const jobs = [];
    for (const c of byUser.values()) if (c.authed && c.prog) jobs.push(persist(c.user, c.prog, !saves(c)));
    for (const [user, k] of kept) if (!byUser.get(user)?.prog) jobs.push(persist(user, k.rec, k.guest));
    await Promise.all(jobs.map((j) => j.catch(() => {})));
  }

  // ---------------- Awarding ----------------

  // XP left in a source's hourly budget (refills evenly over the hour).
  function budget(rec, src, want) {
    const max = BUDGET[src] ?? 600;
    const t = now();
    const b = rec.buckets[src] || (rec.buckets[src] = { left: max / 4, at: t });
    b.left = Math.min(max / 4, b.left + ((t - b.at) / 3_600_000) * max);
    b.at = t;
    const n = Math.min(want, Math.floor(b.left));
    b.left -= n;
    return n;
  }

  function rank(p, id) { return p.perks[id] || 0; }

  function award(c, src, base, why) {
    if (!c?.authed || base <= 0) return 0;
    const rec = recordOf(c);
    const boost = PERKS.find((k) => k.boost === src);
    const n = budget(rec, src, Math.round(base * (1 + 0.1 * (boost ? rank(rec.p, boost.id) : 0))));
    if (n <= 0) return 0;
    rec.p.skills[src] = (rec.p.skills[src] || 0) + Math.min(base, n);
    gain(c, n, src, why);
    return n;
  }

  // Adds XP (already budgeted) and handles a level up.
  function gain(c, n, src, why) {
    const rec = recordOf(c);
    const before = levelOf(rec.p.xp).level;
    rec.p.xp += n;
    rec.dirty = true;
    if (!rec.loaded) return;   // added to the saved record when it arrives; the game hears then
    const lv = levelOf(rec.p.xp);
    send(c.ws, { t: "xp", n, src, why: why || "", xp: rec.p.xp, level: lv.level, into: lv.into, need: lv.need });
    if (lv.level > before) {
      send(c.ws, { t: "level_up", level: lv.level, points: points(rec.p) });
      settle(c);
      sendRecord(c);
    }
  }

  function add(c, stat, n = 1) {
    if (!c?.authed || !n) return;
    const rec = recordOf(c);
    rec.p.stats[stat] = (rec.p.stats[stat] || 0) + n;
    rec.dirty = true;
    check(c, stat);
  }

  // Keeps the derived stats right and unlocks what they reached.
  function settle(c) {
    const p = recordOf(c).p;
    p.stats.level = levelOf(p.xp).level;
    p.stats.xp = p.xp;
    p.stats.achievements = Object.keys(p.ach).length;
    for (const stat of ACH_STATS) check(c, stat);
  }

  function value(p, stat) {
    if (stat === "perks") return Object.values(p.perks).reduce((a, b) => a + b, 0);
    if (stat === "level") return levelOf(p.xp).level;
    return p.stats[stat] || 0;
  }

  function check(c, stat) {
    const rec = recordOf(c);
    if (!rec.loaded) return;   // checked again once the saved record is here
    let unlocked = false;
    for (const a of ACHIEVEMENTS) {
      if (a.stat !== stat || rec.p.ach[a.id] || value(rec.p, stat) < a.goal) continue;
      rec.p.ach[a.id] = Math.floor(now() / 1000);
      rec.p.stats.achievements = Object.keys(rec.p.ach).length;
      rec.dirty = true;
      unlocked = true;
      send(c.ws, { t: "achievement", id: a.id, name: a.name, desc: a.desc, xp: a.xp });
      gain(c, a.xp, "achievement", a.name);   // may level up and unlock more
    }
    if (unlocked) sendRecord(c);
  }

  const points = (p) => levelOf(p.xp).level - 1 - value(p, "perks");

  function snapshot(c) {
    const rec = recordOf(c);
    const p = rec.p;
    const lv = levelOf(p.xp);
    return {
      battle: trialPass(c,now()),
      t: "progress", saved: saves(c), loaded: rec.loaded,
      xp: p.xp, level: lv.level, into: lv.into, need: lv.need, points: points(p),
      resetIn: p.resetAt ? Math.max(0, Math.ceil((p.resetAt + RESET_MS - now()) / 1000)) : 0,
      skills: SKILLS.map((s) => p.skills[s.id] || 0),
      ranks: PERKS.map((k) => p.perks[k.id] || 0),
      stats: STATS.map((s) => value(p, s.id)),
      ach: ACHIEVEMENTS.filter((a) => p.ach[a.id]).map((a) => a.id),
      achAt: ACHIEVEMENTS.filter((a) => p.ach[a.id]).map((a) => p.ach[a.id]),
    };
  }

  function sendRecord(c) {
    if (c?.ws) send(c.ws, snapshot(c));
  }

  // ---------------- Perks ----------------

  function buy(c, m) {
    const rec = recordOf(c);
    const k = PERKS.find((x) => x.id === m.id);
    const fail = (why) => send(c.ws, { t: "perk_refused", id: String(m.id || "").slice(0, 32), why });
    if (!k) return fail("Unknown perk.");
    if (!rec.loaded) return fail("Your progress is still loading.");
    const r = rank(rec.p, k.id);
    if (r >= k.max) return fail("That perk is at its highest rank.");
    const lv = levelOf(rec.p.xp).level;
    const wants = k.level + r * RANK_STEP;
    if (lv < wants) return fail(r === 0 ? `Reach level ${wants} to learn ${k.name}.` : `Reach level ${wants} for the next rank of ${k.name}.`);
    if (points(rec.p) < 1) return fail("No perk points left. You get one each level.");
    rec.p.perks[k.id] = r + 1;
    rec.dirty = true;
    check(c, "perks");
    sendRecord(c);
  }

  function reset(c) {
    const rec = recordOf(c);
    if (!rec.loaded) return;
    const t = now();
    if (rec.p.resetAt && t - rec.p.resetAt < RESET_MS) return send(c.ws, { t: "perk_refused", id: "", why: `You can refund perks again in ${Math.ceil((rec.p.resetAt + RESET_MS - t) / 60_000)} minute(s).` });
    if (!Object.keys(rec.p.perks).length) return send(c.ws, { t: "perk_refused", id: "", why: "You have no perks to refund." });
    rec.p.perks = {};
    rec.p.resetAt = t;
    rec.dirty = true;
    sendRecord(c);
  }

  function handle(c, m) {
    switch (m.t) {
      case "monthly_preview": {
        const t=now();
        if(!c.authed || !saves(c) || !c.prog?.loaded || byUser.get(c.user)!==c ||
           c.replaced || (c.trialRetry||0)>t)return true;
        c.trialRetry=t+500;
        const state=trialPass(c,t);
        if(m.season===state.season && typeof m.active==="boolean" && m.active!==state.owned){
          c.prog.p.monthlyTrial.active=m.active;
          c.prog.dirty=true;
        }
        sendRecord(c);
        return true;
      }
      case "progress_get": {
        const t = now();
        if (t - recordOf(c).sentAt < 500) return true;
        recordOf(c).sentAt = t;
        sendRecord(c);
        return true;
      }
      case "perk_buy": buy(c, m); return true;
      case "perk_reset": reset(c); return true;
    }
    return false;
  }

  // ---------------- What the server accepted ----------------

  function trackOf(world) {
    if (!world.progTrack) world.progTrack = { drops: new Map(), bags: new Map(), pieces: new Set(), chests: new Set() };
    return world.progTrack;
  }

  function remember(map, key, v) {
    if (map.size >= TRACK_LIMIT) map.delete(map.keys().next().value);
    if (map instanceof Set) map.add(key); else map.set(key, v);
  }

  // A message to one client (send in server.js).
  function sent(c, m) {
    if (!c?.authed) return;
    switch (m.t) {
      case "quest_reward":
        if (!m.ok) return;
        award(c, "quest", questXp(quests.get(m.q)), "Quest");
        add(c, "quests");
        return;
      case "hurt": {   // a PvP blow landed on c
        const world = servers.get(c.room);
        const by = world?.players.get(m.by);
        add(c, "taken", int(m.dmg, 0, 1000));
        if (!by || by === c) return;
        add(by, "pvpHits");
        add(by, "damage", int(m.dmg, 0, 1000));
        award(by, "combat", 2, "Hit");
        return;
      }
      case "took": {   // c picked up a whole stack
        const world = servers.get(c.room);
        if (!world) return;
        const t = trackOf(world);
        const dropper = t.drops.get(m.n);
        t.drops.delete(m.n);
        if (dropper === c.user) return;   // your own drop
        add(c, "items");
        award(c, "loot", 1, "Pick up");
        return;
      }
    }
  }

  // A message to everyone in a server (broadcast in server.js).
  function seen(world, m) {
    if (!world) return;
    const who = (id) => (id ? world.players.get(id) : null);
    switch (m.t) {
      case "downed": {
        const victim = who(m.id), by = who(m.by);
        if (victim) add(victim, "downed");
        if (!by || by === victim) return;
        add(by, "pvpDowns");
        const rec = recordOf(by);
        const last = victim ? rec.pvp.get(victim.user) || 0 : 0;
        if (victim && now() - last < PVP_REPEAT_MS) return;
        if (victim) rec.pvp.set(victim.user, now());
        award(by, "combat", 40, "Knockout");
        return;
      }
      case "npc_hp": {
        const by = who(m.by);
        if (!by) return;
        add(by, "npcHits");
        award(by, "combat", 1, "Hit");
        return;
      }
      case "npc_down": {
        const by = who(m.by);
        if (!by) return;
        add(by, "npcDowns");
        const rec = recordOf(by);
        const key = String(m.id || "");
        if (now() - (rec.npc.get(key) || 0) < NPC_REPEAT_MS) return;
        rec.npc.set(key, now());
        if (rec.npc.size > 200) rec.npc.delete(rec.npc.keys().next().value);
        award(by, "combat", 20, "Knockout");
        return;
      }
      case "item": {   // a drop: remember whose it was
        const by = who(m.by);
        if (by && m.item?.n) remember(trackOf(world).drops, m.item.n, by.user);
        return;
      }
      case "chest": {
        const by = who(m.by);
        if (!by) return;
        const t = trackOf(world);
        const key = `${by.user}:${m.c}`;
        if (t.chests.has(key)) return;
        remember(t.chests, key);
        add(by, "chests");
        award(by, "loot", 8, "Chest");
        return;
      }
      case "bag": {
        const t = trackOf(world);
        const b = String(m.b || "");
        if (!b || m.refused) return;
        const by = who(m.by);
        if (!t.bags.has(b)) { remember(t.bags, b, { owner: by?.user ?? null, looted: new Set() }); return; }   // a new bag
        const bag = t.bags.get(b);
        if (!by || by.user === bag.owner || bag.looted.has(by.user)) return;
        bag.looted.add(by.user);
        add(by, "bags");
        award(by, "loot", 6, "Bag");
        return;
      }
      case "veh": {
        const by = who(m.pid);
        if (!by || !Number.isFinite(m.x) || !Number.isFinite(m.z)) return;
        const rec = recordOf(by);
        const last = rec.drive;
        rec.drive = { id: m.id, x: m.x, z: m.z };
        if (!last || last.id !== m.id) return;
        const d = Math.hypot(m.x - last.x, m.z - last.z);
        if (d <= 0.05 || d > DRIVE_JUMP) return;
        rec.driveLeft += d;
        const whole = Math.floor(rec.driveLeft);
        if (whole < 10) return;   // stats in whole metres, a few at a time
        rec.driveLeft -= whole;
        const before = Math.floor(value(rec.p, "driven") / DRIVE_STEP);
        add(by, "driven", whole);
        const steps = Math.floor(value(rec.p, "driven") / DRIVE_STEP) - before;
        if (steps > 0) award(by, "drive", steps, "Driving");
        return;
      }
      case "build_piece": {
        const by = who(m.by);
        const id = m.piece?.id;
        if (!id) return;
        const t = trackOf(world);
        if (t.pieces.has(id)) return;   // a change to a known piece
        remember(t.pieces, id);
        if (!by) return;
        add(by, "built");
        award(by, "build", 4, "Building");
        return;
      }
    }
  }

  // ---------------- Timers ----------------

  // A minute played for everyone in a server who isn't idle.
  function minute() {
    const t = now();
    for (const world of servers.values())
      for (const c of world.players.values())
        if (c.authed && t - (c.activeAt || 0) < 120_000) add(c, "minutes");
    for (const [user, k] of kept) if (k.until < t && (!k.rec.dirty || k.guest || !secretCall)) kept.delete(user);
  }

  if (timers) {
    setInterval(minute, 60_000).unref?.();
    setInterval(() => { saveAll().catch(() => {}); }, SAVE_MS).unref?.();
  }

  return { previewMovement:(c,next)=>trialMove(c,next,now()), signedIn, offline, saveAll, handle, sent, seen, award, add, snapshot, minute, kept };
}
