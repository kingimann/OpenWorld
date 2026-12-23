// Survival needs: server-checked hunger and thirst (Unity: Assets/Studio/Survival),
// wired in through play.js.
//
// The game runs its own hunger and thirst bars (0-100) and drains them faster
// or slower with sprinting, cold, perks and an open pack. The server can't see
// all of that, so it keeps a ceiling per player instead: the most the player
// can legitimately have. The ceiling drains at NEEDS_SLACK x the base rate,
// food raises it, and the game's bars may never sit above it.
//
//   - Entering a server world: {t:"needs", hu, th} tells the game this server
//     runs needs (the game then stops applying its own hunger/thirst damage).
//   - The game reports {t:"needs", hu, th} every few seconds. The lower of the
//     report and the ceiling becomes the ceiling; a report more than 1 point
//     above it is answered with {t:"needs_fix", hu, th}.
//   - Eating {t:"eat", id, h}: food from food-table.js, at most one every
//     400 ms and 30 a minute, and the item must pass the anti-cheat ledger.
//     Answer {t:"ate", id, hu, th}, or needs_fix when refused.
//   - Starving (ceiling hunger 0) or parched (ceiling thirst 0) players lose
//     health every second through play.js serverDamage, which sends the
//     player {t:"needs", hu, th, hp, why}.
//   - Saved progress carries hunger and thirst; the server keeps them at or
//     below the ceiling. A respawn after a knockout and a staff heal refill both.
//
// NEEDS=off turns all of it off: no messages, no damage.

import * as odhash from "./odhash.js";
import { foodOf } from "./food-table.js";

const env = (name, fallback) => {
  const v = Number(process.env[name]);
  return process.env[name] === undefined || process.env[name] === "" || !Number.isFinite(v) ? fallback : v;
};

const MAX = 100;
const FIX_MARGIN = 1;             // a report this far above the ceiling is corrected
const REPORT_GAP_MS = 500;        // reports closer than this are dropped
const EAT_GAP_MS = 400;
const EATS_PER_MINUTE = 30;
const TICK_MS = 1000;

const clamp = (v) => Math.max(0, Math.min(MAX, v));
const r1 = (v) => Math.round(v * 10) / 10;

export function createNeeds({ send, ac, here, serverDamage, fire }) {
  const ENABLED = String(process.env.NEEDS ?? "").toLowerCase() !== "off";
  const HUNGER_RATE = Math.max(0, env("NEEDS_HUNGER_PER_MINUTE", 12)) / 60_000;   // points per ms
  const THIRST_RATE = Math.max(0, env("NEEDS_THIRST_PER_MINUTE", 20)) / 60_000;
  const SLACK = Math.max(0, env("NEEDS_SLACK", 0.5));
  const STARVE = Math.max(0, env("NEEDS_STARVE_DAMAGE", 1.2));   // hp per second
  const THIRST_DMG = Math.max(0, env("NEEDS_THIRST_DAMAGE", 1.6));

  const active = new Set();   // players in a server world (damage tick)

  // The ceiling, drained up to now. It only drains while the player is in a world.
  function ceiling(client) {
    const now = Date.now();
    if (!client.needs) client.needs = { hu: MAX, th: MAX, at: now, dmg: 0 };
    const n = client.needs;
    if (client.room && n.at) {
      const dt = Math.max(0, now - n.at);
      n.hu = clamp(n.hu - HUNGER_RATE * SLACK * dt);
      n.th = clamp(n.th - THIRST_RATE * SLACK * dt);
    }
    n.at = client.room ? now : 0;
    return n;
  }

  const view = (n) => ({ hu: r1(n.hu), th: r1(n.th) });
  const tell = (client, t = "needs") => send(client.ws, { t, ...view(ceiling(client)) });

  // Saved progress arrived (or a guest signed in): start from it, else full.
  function signedIn(client, saved) {
    if (!ENABLED) return;
    const from = (v) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? clamp(Number(v)) : MAX);
    client.needs = { hu: from(saved?.hunger), th: from(saved?.thirst), at: client.room ? Date.now() : 0, dmg: 0 };
    if (client.room) tell(client);
  }

  function entered(client) {
    if (!ENABLED) return;
    const n = ceiling(client);
    n.at = Date.now();
    active.add(client);
    tell(client);
  }

  function left(client) {
    active.delete(client);
    if (client.needs) { ceiling(client); client.needs.at = 0; client.needs.dmg = 0; }   // client.room is already null: stops draining
    client.needsAt = 0;
    client.eatAt = 0;
    client.eatTimes = null;
  }

  // Respawn after a knockout, staff heal: both bars full again.
  function reset(client) {
    if (!ENABLED) return;
    client.needs = { hu: MAX, th: MAX, at: client.room ? Date.now() : 0, dmg: 0 };
    // Send the reset value before clock time advances and drains it again.
    if (client.room) send(client.ws, { t: "needs", ...view(client.needs) });
  }

  // Every save carries no more than the ceiling.
  function stamp(client, data) {
    if (!ENABLED || !data || typeof data !== "object" || Array.isArray(data)) return;
    const n = ceiling(client);
    const cap = (v, top) => r1(Number.isFinite(v) ? Math.min(clamp(v), top) : top);
    data.hunger = cap(data.hunger, n.hu);
    data.thirst = cap(data.thirst, n.th);
  }

  function report(client, m) {
    const [world] = here(client);
    if (!world) return;
    const now = Date.now();
    if (now - (client.needsAt || 0) < REPORT_GAP_MS) return;
    client.needsAt = now;
    const n = ceiling(client);
    let fix = false;
    for (const key of ["hu", "th"]) {
      const v = m[key];
      if (typeof v !== "number" || !Number.isFinite(v)) continue;
      if (v > n[key] + FIX_MARGIN) fix = true;
      n[key] = Math.min(n[key], clamp(v));
    }
    if (fix) tell(client, "needs_fix");
  }

  // WorkshopKit variants 117..152. No nutrition or inventory IDs supplied by the client.
  const hunger = [28,35,24,16,22,38,19,26,32,4,5,10,12,0,8,12,4,0,18,9,9,11,10,8,8,3,7,23,17,16,26,38,21,44,23,36];
  const thirst = [0,3,0,0,0,3,0,1,0,32,28,28,32,25,24,26,26,45,5,9,7,6,7,5,8,0,8,4,0,0,2,3,18,0,10,2];
  function serve(client, world, variant, take) {
    const index = variant - 117;
    if (here(client)[0] !== world || !Number.isInteger(variant) || index < 0 || index >= hunger.length ||
        (client.hp ?? 100) <= 0 || client.blueprintBusy) return false;
    const now = Date.now();
    client.eatTimes = (client.eatTimes || []).filter(t => now-t < 60000);
    if (now-(client.eatAt || 0) < EAT_GAP_MS || client.eatTimes.length >= EATS_PER_MINUTE) return false;
    const n = ceiling(client);
    if (!(hunger[index] && n.hu < 99.99 || thirst[index] && n.th < 99.99)) return false;
    if (!take()) return false;
    client.eatAt = now;
    client.eatTimes.push(now);
    n.hu = clamp(n.hu+hunger[index]);
    n.th = clamp(n.th+thirst[index]);
    if (n.hu > 0 && n.th > 0) n.dmg = 0;
    send(client.ws, {t:"ate", id:0, ...view(n)});
    return true;
  }

  function eat(client, m) {
    const [world] = here(client);
    if (!world) return;
    const now = Date.now();
    client.eatTimes = (client.eatTimes || []).filter((t) => now - t < 60_000);
    if (now - (client.eatAt || 0) < EAT_GAP_MS || client.eatTimes.length >= EATS_PER_MINUTE) return tell(client, "needs_fix");
    const id = odhash.itemId({ id: m.id, h: m.h });
    const food = foodOf(id);
    if (!food || (client.hp ?? 100) <= 0) return tell(client, "needs_fix");
    client.eatAt = now;
    client.eatTimes.push(now);
    if (!ac.consume(client, id, 1, "eating", "food")) return tell(client, "needs_fix");
    const n = ceiling(client);
    n.hu = clamp(n.hu + food.hu);
    n.th = clamp(n.th + food.th);
    if (n.hu > 0 && n.th > 0) n.dmg = 0;
    send(client.ws, { t: "ate", id, ...view(n) });
  }

  // Starvation and thirst damage, whole points at a time.
  function tick() {
    for (const client of [...active]) {
      if (!client.room || !client.ws || client.ws.readyState !== client.ws.OPEN) { active.delete(client); continue; }
      if ((client.hp ?? 100) <= 0) continue;
      const burn = fire?.(client);
      if (burn > 0) {
        serverDamage(client, burn, "fire");
        if (client.hp <= 0) continue;
      }
      const n = ceiling(client);
      const starving = n.hu <= 0, parched = n.th <= 0;
      if (!starving && !parched) { n.dmg = 0; continue; }
      n.dmg += (starving ? STARVE : 0) * TICK_MS / 1000 + (parched ? THIRST_DMG : 0) * TICK_MS / 1000;
      const points = Math.floor(n.dmg);
      if (points < 1) continue;
      n.dmg -= points;
      serverDamage(client, points, parched ? "thirst" : "hunger");
    }
  }
  if (ENABLED) setInterval(tick, TICK_MS);

  // Current values for play.js serverDamage.
  const values = (client) => view(ceiling(client));

  // Returns true when the message was a needs message.
  function handle(client, m) {
    if (m.t !== "needs" && m.t !== "eat") return false;
    if (!ENABLED) return true;
    if (m.t === "needs") report(client, m);
    else eat(client, m);
    return true;
  }

  return { serve, handle, signedIn, entered, left, reset, stamp, values, enabled: ENABLED };
}
