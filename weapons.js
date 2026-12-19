// Weapons from the weapon slots (the game's Assets/Studio/Weapons): blades and
// bars, the recurve bow and the firearms. The server decides every point of
// damage; the game only says what it drew, when it fired and what it reached.
//
//   arm   {w, aim}          the weapon in hand (ODHash id, "" = none). Checked
//                           against the table below, remembered on the player
//                           and relayed ({t:"arm", id, w, aim}). Joining
//                           players get everyone's ({t:"arms", list}).
//   shot  {w, x,y,z, dx,dy,dz}  one trigger pull (or a loosed arrow). Must be
//                           the drawn ranged weapon and respect its fire rate;
//                           relayed to the server so others see and hear it.
//   hit   {id, k, w, n}     k 10 = melee weapon, 11 = shot; n = pellets. Checked
//                           in play.js (PvP, respawn protection) and here:
//                           the weapon must be drawn, melee keeps its swing
//                           time, shots need a shot moments before with
//                           pellets left, and the target must be in range.
//
// Anti-cheat (anticheat.js): firing faster than the weapon allows counts as
// "rate", hitting from beyond its range as "reach", and hits with a weapon that
// isn't drawn, without a shot, or with more pellets than the shot had as
// "weapon". Keep the numbers in step with Assets/Studio/Weapons/StudioWeapons.cs.
import * as odhash from "./odhash.js";

export const K_MELEE = 10, K_SHOT = 11;

// By ODHash name. interval in ms; range in metres; damage per hit (per pellet).
const TABLE = [
  { name: "weapon/machete",         kind: "melee",   damage: 30, range: 1.1,  interval: 860 },
  { name: "weapon/crowbar",         kind: "melee",   damage: 24, range: 1.05, interval: 860 },
  { name: "weapon/ash_bat",         kind: "melee",   damage: 18, range: 1.15, interval: 860 },
  { name: "weapon/recurve_bow",     kind: "bow",     damage: 34, range: 70,   interval: 900 },
  { name: "weapon/wren_pistol",     kind: "pistol",  damage: 16, range: 60,   interval: 200 },
  { name: "weapon/harrow_carbine",  kind: "rifle",   damage: 14, range: 120,  interval: 110 },
  { name: "weapon/breaker_shotgun", kind: "shotgun", damage: 7,  range: 32,   interval: 850, pellets: 8 },
];

const BY_ID = new Map(TABLE.map((w) => [odhash.generate(w.name), { pellets: 1, ...w, id: odhash.generate(w.name) }]));

const RATE_SLACK = 0.7;      // a shot may come this fraction of the interval early (network jitter)
const BURST_MS = 2000;       // and over this window no more than the interval allows, plus BURST_EXTRA
const BURST_EXTRA = 2;
const SHOT_MS = 2500;        // a hit must follow its shot within this time (arrows fly)
const RANGE_SLACK = 3;       // metres on top of a weapon's range (movement between reports)
const MELEE_SLACK = 1.5;     // metres on top of a blade's reach (the server's positions lag)
const MAX_DAMAGE = 60;       // the most one hit message can deal

/** The weapon for an ODHash id, or null. */
export function weapon(hex) {
  return typeof hex === "string" ? BY_ID.get(hex) || BY_ID.get(odhash.resolve(hex)?.id) || null : null;
}

/** Shotgun pellets lose force with distance: full to 8 m, 40% at full range (StudioWeapons.Falloff). */
export function falloff(w, metres) {
  if (w.kind !== "shotgun") return 1;
  const t = Math.min(1, Math.max(0, (metres - 8) / Math.max(1, w.range - 8)));
  return 1 + (0.4 - 1) * t;
}

export function createWeapons({ send, broadcast, ac, here, touch }) {
  const num = (v, limit) => (Number.isFinite(v) ? Math.max(-limit, Math.min(limit, v)) : 0);
  const round = (v) => Math.round(v * 1000) / 1000;

  function arm(client, m) {
    const [world] = here(client);
    if (!world) return;
    const w = m.w ? weapon(String(m.w)) : null;
    if (m.w && !w) return ac.malformed(client, "unknown weapon drawn");
    const aim = !!w && m.aim === true;
    const before = client.arm;
    client.arm = w ? { id: w.id, aim, at: Date.now() } : null;
    if (before?.id !== client.arm?.id) client.shot = null;
    if (before?.id === client.arm?.id && before?.aim === client.arm?.aim) return;
    broadcast(world, { t: "arm", id: client.id, w: w ? w.id : "", aim }, client);
  }

  // Fire rate: never sooner than RATE_SLACK of the interval after the last
  // shot, and no more than the interval allows over a short window.
  function shot(client, m) {
    const [world] = here(client);
    if (!world || (client.hp ?? 100) <= 0) return;
    const w = weapon(String(m.w || ""));
    if (!w || w.kind === "melee") return ac.malformed(client, "a shot from something that can't shoot");
    if (client.arm?.id !== w.id) return ac.flag(client, "weapon", `fired a ${w.name} that isn't drawn`, { once: 2000 });
    const now = Date.now();
    const f = client.fire || (client.fire = { at: 0, times: [] });
    if (now - f.at < w.interval * RATE_SLACK) return ac.rate(client, `firing a ${w.name} faster than it can`);
    f.times = f.times.filter((t) => now - t < BURST_MS);
    if (f.times.length >= Math.ceil(BURST_MS / w.interval) + BURST_EXTRA) return ac.rate(client, `firing a ${w.name} faster than it can`);
    f.at = now;
    f.times.push(now);
    client.shot = { id: w.id, at: now, left: w.pellets };
    touch(client);
    const o = { x: round(num(m.x, 100000)), y: round(num(m.y, 100000)), z: round(num(m.z, 100000)) };
    let dx = num(m.dx, 1), dy = num(m.dy, 1), dz = num(m.dz, 1);
    const len = Math.hypot(dx, dy, dz) || 1;
    dx /= len; dy /= len; dz /= len;
    broadcast(world, { t: "shot", id: client.id, w: w.id, ...o, dx: round(dx), dy: round(dy), dz: round(dz) }, client);
  }

  /**
   * A weapon hit on another player (play.js has checked PvP, both alive and
   * respawn protection). Returns { dmg, k, w } to apply, or null when refused.
   */
  function blow(client, target, m, metres) {
    const k = m.k === K_SHOT ? K_SHOT : K_MELEE;
    const w = weapon(String(m.w || ""));
    if (!w) { ac.malformed(client, "a hit with an unknown weapon"); return null; }
    if (client.arm?.id !== w.id) { ac.flag(client, "weapon", `hit with a ${w.name} that isn't drawn`, { once: 2000 }); return null; }
    const now = Date.now();
    if (k === K_MELEE) {
      if (w.kind !== "melee") { ac.flag(client, "weapon", `swung a ${w.name}`, { once: 2000 }); return null; }
      if (now - (client.hitAt || 0) < w.interval * RATE_SLACK) { ac.rate(client, `swinging a ${w.name} faster than it can`); return null; }
      if (!ac.reach(client, `hitting a player with a ${w.name}`, metres, w.range + MELEE_SLACK)) return null;
      client.hitAt = now;
      return { dmg: Math.min(MAX_DAMAGE, w.damage), k, w: w.id };
    }
    if (w.kind === "melee") { ac.flag(client, "weapon", `shot with a ${w.name}`, { once: 2000 }); return null; }
    const s = client.shot;
    const n = Number.isInteger(m.n) && m.n >= 1 ? m.n : 1;
    if (!s || s.id !== w.id || now - s.at > SHOT_MS) { ac.flag(client, "weapon", `a ${w.name} hit with no shot`, { once: 2000 }); return null; }
    if (n > s.left) { ac.flag(client, "weapon", `${n} pellets from a ${w.name} shot with ${s.left} left`, { once: 2000 }); return null; }
    if (!ac.reach(client, `shooting a player with a ${w.name}`, metres, w.range + RANGE_SLACK)) return null;
    s.left -= n;
    return { dmg: Math.min(MAX_DAMAGE, Math.round(w.damage * n * falloff(w, metres))), k, w: w.id };
  }

  // Everyone's drawn weapon for a player who just arrived.
  function entered(client, world) {
    const list = [...world.players.values()].filter((c) => c !== client && c.arm).map((c) => ({ id: c.id, w: c.arm.id, aim: c.arm.aim }));
    if (list.length) send(client.ws, { t: "arms", list });
  }

  function left(client) {
    client.arm = null;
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

  return { handle, blow, entered, left };
}
