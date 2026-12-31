// Weapons from the weapon slots (the game's Assets/Studio/Weapons): blades and
// bars, the recurve bow and the firearms. The server decides every point of
// damage; the game only says what it drew, when it fired and what it reached.
//
//   arm   {w, aim, mods, pose?}          the weapon in hand (ODHash id, "" = none). Checked
//                           against the table below, remembered on the player
//                           and relayed ({t:"arm", id, w, aim}). Joining
//                           players get everyone's ({t:"arms", list}).
//   shot  {w, x,y,z, dx,dy,dz}  one trigger pull (or a loosed arrow). Must be
//                           the drawn ranged weapon, respect its fire rate and
//                           spend one round (or arrow, or shell) from the
//                           anti-cheat item ledger: rounds the server never saw
//                           the player get can't be fired. Relayed so others
//                           see and hear it.
//   hit   {id, k, w, n}     k 10 = melee weapon, 11 = shot; n = pellets. Checked
//                           in play.js (PvP, respawn protection) and here
//                           (check(): also used for NPCs and base pieces):
//                           the weapon must be drawn, melee keeps its swing
//                           time, shots need a shot moments before with
//                           pellets left, and the target must be in range.
//
// Anti-cheat (anticheat.js): firing faster than the weapon allows counts as
// "rate", hitting from beyond its range as "reach", and hits with a weapon that
// isn't drawn, without a shot, or with more pellets than the shot had as
// "weapon", and firing rounds the ledger doesn't have as "items". The numbers
// live in weapon-table.js (same as Assets/Studio/Weapons/StudioWeapons.cs).
import * as odhash from "./odhash.js";
import { GUN_PARTS, WEAPONS, K_MELEE, K_SHOT, weaponById, falloff } from "./weapon-table.js";

export { K_MELEE, K_SHOT, falloff };

const RATE_SLACK = 0.7;      // a shot may come this fraction of the interval early (network jitter)
const BURST_MS = 2000;       // and over this window no more than the interval allows, plus BURST_EXTRA
const BURST_EXTRA = 2;
const SHOT_MS = 2500;        // a hit must follow its shot within this time (arrows fly)
const RANGE_SLACK = 3;       // metres on top of a weapon's range (movement between reports)
const MELEE_SLACK = 1.5;     // metres on top of a blade's reach (the server's positions lag)
const MAX_DAMAGE = 60;       // the most one hit message can deal

/** The weapon for an ODHash id (or an alias of one), or null. */
export function weapon(hex) {
  return typeof hex === "string" ? weaponById(hex) || weaponById(odhash.resolve(hex)?.id) : null;
}

// Cosmetic only. Rebuild a small fixed payload rather than reflecting client
// data. Phases match StudioArsenal: ready, draw, stow, reload, unjam, swing.
function motion(w, p) {
  if (!w || !p || typeof p !== "object" || Array.isArray(p)) return;
  const { phase, ms, duration, pitch, pull, arrow } = p;
  if (![phase, ms, duration, pitch, pull].every(Number.isInteger) ||
      phase < 1 || phase > 6 || Math.abs(pitch) > 85 || pull < 0 || pull > 100 ||
      typeof arrow !== "boolean" || ms < 0 || ms > duration ||
      (phase === 1 ? duration !== 0 : duration < 50 || duration > (phase === 4 && (w.kind === "pistol" || w.kind === "rifle") ? 14000 : 4000))) return;
  if ((phase === 4 && w.kind === "melee") ||
      (phase === 5 && (w.kind === "melee" || w.kind === "bow")) ||
      (phase === 6 && w.kind !== "melee") ||
      (w.kind !== "bow" && (pull || arrow)) ||
      (pull && (!arrow || phase !== 1))) return;
  const pose = { phase, ms, duration, pitch, pull, arrow };
  if (p.left === true && phase === 1 && ["pistol", "rifle", "shotgun"].includes(w.kind)) pose.left = true;
  return pose;
}

// Advance a one-shot action for a late joiner. Never replay a finished stow.
function snapshot(c, now) {
  const { id: w = "", aim = false, mods, pose } = c.arm || {};
  const note = { id: c.id, w, aim, mods: mods || 0 };
  if (c.carry) note.carry = c.carry;
  if (pose) {
    const ms = pose.ms + Math.max(0, now - c.arm.at);
    if (pose.phase === 1) note.pose = pose;
    else if (ms < pose.duration) note.pose = { ...pose, ms };
    else if (pose.phase === 3) return c.carry ? {id:c.id, w:"", aim:false, mods:0, carry:{...c.carry,hand:0}} : null;
    else note.pose = { ...pose, phase: 1, ms: 0, duration: 0 };
  }
  return note;
}

import {rewind,crossesWall} from "./motion-stream.js";
export function createWeapons({ send, broadcast, ac, here, touch, walls }) {
  const num = (v, limit) => (Number.isFinite(v) ? Math.max(-limit, Math.min(limit, v)) : 0);
  const round = (v) => Math.round(v * 1000) / 1000;

  function checkedMods(client, w, bits) {
    // Five two-bit visual selections. Neither these nor the replay
    // pattern below enter damage, cadence or ammo accounting.
    let mods = w && ["pistol", "rifle", "shotgun"].includes(w.kind) &&
      Number.isInteger(bits) && bits >= 0 && bits <= (client.itemCamo ? 262143 : client.gunParts ? 1023 : 255) ? bits : 0;
    // Legacy clients have cosmetic presets. Inventory clients must own each selection.
    if (client.gunParts && mods) {
      for (let slot = 0; slot < 5; slot++) {
        if (slot === 3 && client.itemCamo) continue; // intrinsic receiver paint
        const choice = (mods >> (2 * slot)) & 3;
        if (choice && !(ac.supplyCount(client, GUN_PARTS[slot * 3 + choice - 1]) > 0)) mods &= ~(3 << (2 * slot));
        if (client.itemCamo && ((mods >> (2 * slot)) & 3) === 0)
          mods &= ~(3 << (10 + (slot === 4 ? 6 : 2 * slot)));
      }
    }
    return mods;
  }

  // Only two cosmetic slots. Never grant items or allow firing from this data.
  function equipment(client, world, c, active) {
    if (!c || typeof c !== "object") return null;
    const slot = id => id === 16 || (id === 89 && world.creative && client.vectorTool)
      ? {legacy:id} : WEAPONS.find(x => x.legacy === id);
    const a = slot(c.primary), b = slot(c.secondary);
    if (!a && !b) return null;
    const selected = active?.id === "vector" ? 89 : active?.legacy || 16;
    const hand = c.hand === 1 && a?.legacy === selected ? 1 : c.hand === 2 && b?.legacy === selected ? 2 : 0;
    return {primary:a?.legacy || 0, secondary:b?.legacy || 0, hand,
      primaryMods:checkedMods(client,a,c.primaryMods), secondaryMods:checkedMods(client,b,c.secondaryMods)};
  }

  function sameCarry(a,b) {
    return a?.primary === b?.primary && a?.secondary === b?.secondary && a?.hand === b?.hand &&
      a?.primaryMods === b?.primaryMods && a?.secondaryMods === b?.secondaryMods;
  }

  function arm(client, m) {
    const [world] = here(client);
    if (!world) return;
    const w = m.w === "vector" && world.creative && client.vectorTool
      ? {id:"vector",kind:"tool"} : m.w ? weapon(String(m.w)) : null;
    if (m.w && !w) return ac.malformed(client, "unknown weapon drawn");
    const aim = !!w && m.aim === true;
    const mods = checkedMods(client, w, m.mods);
    const carry = equipment(client, world, m.carry, w);
    const changed = !sameCarry(client.carry, carry);
    const before = client.arm;
    const at = Date.now();
    const pose = motion(w, m.pose);
    if (!changed && before?.id === w?.id && (!w || (before.aim === aim && before.mods === mods))) {
      if (!pose) return;
      const prev = before.pose;
      if (prev && !!prev.left === !!pose.left && Object.keys(pose).every(k => pose[k] === prev[k])) return;
      // The Unity owner samples at 8 Hz. Permit short bursts from jitter,
      // and never hold back a real change of weapon, sights or attachments.
      if (at >= (client.nextPoseWindow || 0)) {
        client.nextPoseWindow = at + 1000;
        client.poseCount = 0;
      }
      if (++client.poseCount > 12) return;
    }
    client.carry = carry;
    client.arm = w ? { id: w.id, aim, mods, at, pose } : null;
    if (before?.id !== client.arm?.id) client.shot = null;
    const note = { t: "arm", id: client.id, w: w ? w.id : "", aim, mods };
    if (carry) note.carry = carry;
    if (pose) note.pose = pose;
    broadcast(world, note, client);
  }

  // Fire rate: never sooner than RATE_SLACK of the interval after the last
  // shot, and no more than the interval allows over a short window.
  function shot(client, m) {
    const [world] = here(client);
    if (!world || (client.hp ?? 100) <= 0) return;
    const w = weapon(String(m.w || ""));
    if (!w || w.kind === "melee") return ac.malformed(client, "a shot from something that can't shoot");
    if (client.arm?.id !== w.id) return ac.flag(client, "weapon", `fired a ${w.name} that isn't drawn`, { once: 2000 });
    const at = client.state;
    if (!at || ![m.x,m.y,m.z,m.dx,m.dy,m.dz].every(Number.isFinite) ||
        Math.max(Math.abs(m.dx),Math.abs(m.dy),Math.abs(m.dz)) > 1.01)
      return ac.malformed(client,"invalid shot geometry");
    if (Math.hypot(m.x-at.x,m.y-at.y,m.z-at.z) > (client.vehicle ? 12 : 5)) return;
    const o = { x: round(num(m.x, 100000)), y: round(num(m.y, 100000)), z: round(num(m.z, 100000)) };
    let dx = num(m.dx, 1), dy = num(m.dy, 1), dz = num(m.dz, 1);
    const len = Math.hypot(dx, dy, dz);
    if (len < 0.8 || len > 1.2) return ac.malformed(client,"invalid aim");
    dx /= len; dy /= len; dz /= len;
    const now = Date.now();
    const f = client.fire || (client.fire = { at: 0, times: [] });
    if (now - f.at < w.interval * RATE_SLACK) return ac.rate(client, `firing a ${w.name} faster than it can`);
    f.times = f.times.filter((t) => now - t < BURST_MS);
    if (f.times.length >= Math.ceil(BURST_MS / w.interval) + BURST_EXTRA) return ac.rate(client, `firing a ${w.name} faster than it can`);
    if (w.ammo && !ac.consume(client, w.ammo, 1, `firing a ${w.name}`)) { client.shot = null; return; }   // no rounds left in the ledger: nothing comes out
    f.at = now;
    f.times.push(now);
    client.shot = { id: w.id, at: now, left: w.pellets, o, dx, dy, dz,
      chest:client.vehicle ? null : {x:at.x,y:at.y+((at.f&2)?0.85:1.35),z:at.z} };
    touch(client);
    const seed = Number.isInteger(m.seed) && m.seed > 0 && m.seed < 2147483647 ? m.seed : 0;
    const cone = seed ? Math.max(0, num(m.cone, 24)) : 0;
    const unit = v => Math.round(v * 1e6) / 1e6;
    broadcast(world, { t: "shot", id: client.id, w: w.id, ...o, dx: unit(dx), dy: unit(dy), dz: unit(dz), seed, cone }, client);
  }

  /**
   * A weapon hit on another player, an NPC (npc.js) or a base piece (build.js):
   * the caller has checked who may be hit. `what` names the target for the
   * anti-cheat log. Returns { dmg, k, w } to apply, or null when refused.
   */
  function check(client, m, metres, what = "a player", target) {
    if ((client.hp ?? 100) <= 0 || !Number.isFinite(metres) || metres < 0) return null;
    const k = m.k === K_SHOT ? K_SHOT : K_MELEE;
    const w = weapon(String(m.w || ""));
    if (!w) { ac.malformed(client, "a hit with an unknown weapon"); return null; }
    if (client.arm?.id !== w.id) { ac.flag(client, "weapon", `hit with a ${w.name} that isn't drawn`, { once: 2000 }); return null; }
    const now = Date.now();
    if (k === K_MELEE) {
      if (w.kind !== "melee") { ac.flag(client, "weapon", `swung a ${w.name}`, { once: 2000 }); return null; }
      if (now - (client.hitAt || 0) < w.interval * RATE_SLACK) { ac.rate(client, `swinging a ${w.name} faster than it can`); return null; }
      if (!ac.reach(client, `hitting ${what} with a ${w.name}`, metres, w.range + MELEE_SLACK)) return null;
      client.hitAt = now;
      return { dmg: Math.min(MAX_DAMAGE, w.damage), k, w: w.id, weapon: w };
    }
    if (w.kind === "melee") { ac.flag(client, "weapon", `shot with a ${w.name}`, { once: 2000 }); return null; }
    const s = client.shot;
    const n = m.n === undefined ? 1 : m.n;
    if (!Number.isSafeInteger(n) || n < 1) return null;
    if (!s || s.id !== w.id || now - s.at > SHOT_MS) { ac.flag(client, "weapon", `a ${w.name} hit with no shot`, { once: 2000 }); return null; }
    if (n > s.left) { ac.flag(client, "weapon", `${n} pellets from a ${w.name} shot with ${s.left} left`, { once: 2000 }); return null; }
    if (!ac.reach(client, `shooting ${what} with a ${w.name}`, metres, w.range + RANGE_SLACK)) return null;
    // Broad plausibility check against the accepted shot, never the client's
    // cosmetic spread. Allow for body height, replication delay and movement.
    // Arrows follow a ballistic path and use the normal range/time checks.
    if (target && w.kind !== "bow") {
      const p = rewind(target,s.at-Math.min(200,50+Math.floor((client.rtt||0)/2)));
      if (!p || ![p.x,p.y,p.z].every(Number.isFinite)) return null;
      const x = p.x-s.o.x, y = p.y+0.9-s.o.y, z = p.z-s.o.z;
      const along = Math.max(0,x*s.dx + y*s.dy + z*s.dz);
      if(walls && along>0){
        const [room]=here(client);
        if(room){
          const panels=walls(room);
          if(s.chest && crossesWall(panels,s.chest,s.o))return null;
          if(crossesWall(panels,s.o,{x:p.x,y:s.o.y+along*s.dy,z:p.z}))return null;
        }
      }
      const slack = (target.vehicle ? 9 : 4) + along * (w.kind === "shotgun" ? 0.28 : 0.16);
      if (Math.hypot(x-along*s.dx,y-along*s.dy,z-along*s.dz) > slack) return null;
    }
    s.left -= n;
    return { dmg: Math.min(MAX_DAMAGE, Math.round(w.damage * n * falloff(w, metres))), k, w: w.id, weapon: w };
  }

  // A hit on another player (play.js).
  const blow = (client, target, m, metres) => check(client, m, metres, "a player", target);

  // Everyone's drawn weapon for a player who just arrived.
  function entered(client, world) {
    const now = Date.now();
    const list = [...world.players.values()].filter(c => c !== client && (c.arm || c.carry)).map(c => snapshot(c, now)).filter(Boolean);
    if (list.length) send(client.ws, { t: "arms", list });
  }

  function left(client) {
    client.arm = null;
    client.carry = null;
    client.nextPoseWindow = client.poseCount = 0;
    client.shot = null;
    client.fire = null;
  }

  function handle(client, m) {
    switch (m.t) {
      case "arm": arm(client, m); return true;
      case "shot": shot(client, m); return true;
    }
    return false;
  }

  return { handle, blow, check, entered, left };
}
