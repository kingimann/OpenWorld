// Fishing (Unity: Assets/Studio/Fishing, Network/StudioFishNet.cs), wired in
// through play.js. The server rolls every fish and decides whether a catch counts.
//
//   - {t:"fish_cast", n, x, y, z, bait}: the float landed at x, y, z. Checked:
//     the player is in a server and up, carries a rod (item ledger), the float
//     is within CAST_REACH of where the server last saw them, casts aren't too
//     fast, and bait (if any) passes the ledger and is used up. The fish is
//     rolled from the world's time of day and weather (sky.js, fish-table.js).
//     Answer {t:"fish_bite", n, s, f}: the bite comes in s seconds, f = how
//     hard it pulls (the game doesn't learn the species until it's landed).
//   - {t:"fish_reel", n, ok, s}: the game's reel result. A catch counts only
//     when ok, the hook was set after the bite came, the reel took at least the
//     fish's minimum time and finished before the line would have gone slack,
//     and the player is still near the float. Then the fish joins the item
//     ledger: {t:"fish_caught", n, id, h, kg}. Anything else: {t:"fish_lost", n, why}.
//   - {t:"fish_cancel", n}: reeled in early, nothing happens.
//   - At most FISH_PER_10_MIN catches per player per ten minutes.
//
// FISHING=off turns it all off (casts get no answer; the float just sits).

import * as odhash from "./odhash.js";
import { gameTime } from "./sky.js";
import { ROD, BAIT, fishOf, roll, biteSeconds } from "./fish-table.js";

const env = (name, fallback) => {
  const v = Number(process.env[name]);
  return process.env[name] === undefined || process.env[name] === "" || !Number.isFinite(v) ? fallback : v;
};

const CAST_REACH = 22;          // metres from the player to the float (max cast 18 + slack)
const STAY_REACH = 7;           // the player may move this far from where they cast
const CAST_GAP_MS = 1200;
const HOOK_MS = 1600;           // the game's hook window (1.3 s) + latency
const REEL_MIN_MS = 1500;       // plus fight x REEL_FIGHT_MS
const REEL_FIGHT_MS = 3000;
const REEL_MAX_MS = 90_000;
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const num = (v, lim) => (typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= lim ? v : NaN);

export function createFishing({ send, ac, here, skyOf }) {
  const ENABLED = String(process.env.FISHING ?? "").toLowerCase() !== "off";
  const PER_10_MIN = Math.max(1, env("FISH_PER_10_MIN", 40));

  function lost(client, n, why) {
    send(client.ws, { t: "fish_lost", n, why });
  }

  function cast(client, m, now) {
    const [world] = here(client);
    const n = Number.isInteger(m.n) ? m.n : 0;
    if (!world || n <= 0 || (client.hp ?? 100) <= 0) return;
    if (now - (client.fishCastAt || 0) < CAST_GAP_MS) return lost(client, n, "Slow down");
    client.fishCastAt = now;
    const at = { x: num(m.x, 1e5), y: num(m.y, 1e4), z: num(m.z, 1e5) };
    if (Number.isNaN(at.x) || Number.isNaN(at.y) || Number.isNaN(at.z)) return lost(client, n, "");
    if (!ac.holds(client, ROD, 1)) return lost(client, n, "The server never saw you get a rod   /   buy one at a hardware store or outfitter");
    if (client.state && !ac.reach(client, "casting a line", dist(at, client.state), CAST_REACH)) return lost(client, n, "Too far");
    const bait = m.bait === true && ac.consume(client, BAIT, 1, "baiting a hook", "bait");
    const sky = skyOf ? skyOf(world) : null;
    const hours = sky ? gameTime(sky, now) / 3600 : 12;
    const weather = sky?.weather || "clear";
    const id = roll(hours, weather, bait);
    const fish = fishOf(id);
    const wait = biteSeconds(hours, weather, bait);
    client.fishing = { n, id, at, from: client.state ? { ...client.state } : null, biteAt: now + wait * 1000, fight: fish.fight };
    send(client.ws, { t: "fish_bite", n, s: Math.round(wait * 100) / 100, f: fish.fight });
  }

  function reel(client, m, now) {
    const f = client.fishing;
    const n = Number.isInteger(m.n) ? m.n : 0;
    if (!f || f.n !== n) return lost(client, n, "");
    client.fishing = null;
    if (m.ok !== true) return;   // the game already told the player what went wrong
    const [world] = here(client);
    if (!world || (client.hp ?? 100) <= 0) return lost(client, n, "");
    const since = now - f.biteAt;
    const need = REEL_MIN_MS + f.fight * REEL_FIGHT_MS;
    if (since < need) {
      ac.flag?.(client, "fishing", `landed a fish ${Math.round(since)} ms after the bite (needs ${Math.round(need)})`, { once: 30_000, weight: 2 });
      return lost(client, n, "It got away");
    }
    if (since > REEL_MAX_MS + HOOK_MS) return lost(client, n, "It got away");
    if (client.state && f.from && dist(client.state, f.from) > STAY_REACH) return lost(client, n, "The line went slack");
    client.fishTimes = (client.fishTimes || []).filter((t) => now - t < 600_000);
    if (client.fishTimes.length >= PER_10_MIN) return lost(client, n, "The fish have stopped biting here for now");
    client.fishTimes.push(now);
    const fish = fishOf(f.id);
    const kg = Math.round((fish.kg[0] + Math.random() * (fish.kg[1] - fish.kg[0])) * 10) / 10;
    ac.gained(client, f.id, 1);
    const h = odhash.wireOf(f.id);
    send(client.ws, { t: "fish_caught", n, id: f.id, ...(h ? { h } : {}), kg });
  }

  function left(client) {
    client.fishing = null;
  }

  // Returns true when the message was a fishing message.
  function handle(client, m) {
    if (m.t !== "fish_cast" && m.t !== "fish_reel" && m.t !== "fish_cancel") return false;
    if (!ENABLED) return true;
    const now = Date.now();
    if (m.t === "fish_cast") cast(client, m, now);
    else if (m.t === "fish_reel") reel(client, m, now);
    else if (client.fishing && client.fishing.n === m.n) client.fishing = null;
    return true;
  }

  return { handle, left, enabled: ENABLED };
}
