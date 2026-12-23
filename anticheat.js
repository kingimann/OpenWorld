// Anti-cheat. The server is the referee: it checks every report from the game
// against what a real player could do, refuses what is impossible, and keeps a
// violation score per player that decays over time.
//
//   score >= AC_WARN  -> the player is warned
//   score >= AC_KICK  -> sent back to the server list
//   score >= AC_BAN, or AC_KICKS_TO_BAN kicks in ten minutes
//                     -> disconnected and banned for AC_BAN_MINUTES
//                        (in memory, and in Supabase when SUPABASE_SECRET is set)
//
// Checks:
//   movement   speed, teleports and flying (staying high in the air)
//   reach      grabbing items, using chests and hitting from too far away
//   rate       hitting faster than the swing allows, firing faster than the
//              weapon allows (weapons.js), message floods, bad messages
//   weapon     hits with a weapon that isn't drawn, with no shot before them
//              or with more pellets than the shot had (weapons.js)
//   items      a ledger per player: items dropped, stored, fired (ammo,
//              weapons.js) or eaten (needs.js) must have been picked up, bought, taken from a chest
//              or part of the starting kit or saved pack. Cash (item 45) is the
//              exception: its ledger is the purse itself (shop.js), so every
//              drop, pickup, chest move, trade and bank move changes the one
//              balance the server keeps, with no starting allowance
//   integrity  light reports from the game itself (time scale, debugger)
//
// Online staff get an alert for each action and can read the recent log
// ({t:"ac_log"}). Everything is also printed to the server log.

import { isItem, isKit, isTracked } from "./weapon-table.js";

const env = (name, fallback) => (process.env[name] === undefined || process.env[name] === "" ? fallback : Number(process.env[name]));
const ENABLED = process.env.AC_ENABLED !== "0";
const SPEED = env("AC_SPEED", 9);                  // m/s across the ground (running is about 3.8)
const CLIMB = env("AC_CLIMB", 7);                  // m/s upwards
const VEHICLE_SPEED = env("AC_VEHICLE_SPEED", 48); // m/s while seated in a vehicle (vehicles.js) and 4 s after
const FLY_HEIGHT = env("AC_FLY_HEIGHT", 6);        // metres above the lowest point of the last ten seconds
const FLY_SECONDS = env("AC_FLY_SECONDS", 2.5);
const WARN = env("AC_WARN", 10);
const KICK = env("AC_KICK", 25);
const BAN = env("AC_BAN", 50);
const BAN_MINUTES = env("AC_BAN_MINUTES", 60);
const KICKS_TO_BAN = env("AC_KICKS_TO_BAN", 3);   // this many anti-cheat kicks in ten minutes is a ban
const DECAY = env("AC_DECAY_SECONDS", 10);         // one point forgiven every this many seconds
const EXEMPT_RANK = env("AC_EXEMPT_RANK", 2);      // admins and owners are not scored (0 scores everyone)
const LOG_KEEP = 500;
const STARTER = env("AC_STARTER_ALLOWANCE", 12);   // of each item, covers the starting pack

// Points per kind of violation.
const WEIGHT = { speed: 1, teleport: 4, fly: 2, reach: 2, rate: 1, flood: 1, malformed: 1, items: 5, integrity: 2, weapon: 3 };

export function createAntiCheat({ byUser, send, notice, rank, leaveServer, kickOut, secretRpc }) {
  const log = [];
  const banned = new Map();   // user -> { until, reason }

  function score(c) {
    const now = Date.now();
    const s = c.ac || (c.ac = { points: 0, at: now, last: {}, ledger: new Map(), lowY: [], warned: 0, kicks: [] });
    s.points = Math.max(0, s.points - (now - s.at) / 1000 / DECAY);
    s.at = now;
    return s;
  }

  const exempt = (c) => !ENABLED || (EXEMPT_RANK > 0 && rank(c) >= EXEMPT_RANK);

  // Records a violation. `once` limits how often the same kind can count (ms).
  function flag(c, kind, detail, { once = 0, weight = WEIGHT[kind] || 1, key = kind } = {}) {
    if (!c?.authed || exempt(c)) return;
    const s = score(c);
    const now = Date.now();
    if (once && now - (s.last[key] || 0) < once) return;
    s.last[key] = now;
    s.points += weight;
    const entry = { at: now, user: c.user, name: c.name, kind, detail: String(detail || "").slice(0, 160), points: Math.round(s.points), action: "" };
    s.kicks = s.kicks.filter((t) => now - t < 600_000);
    if (s.points >= BAN) entry.action = "ban";
    else if (s.points >= KICK && c.room) entry.action = s.kicks.length + 1 >= KICKS_TO_BAN ? "ban" : "kick";
    else if (s.points >= WARN && now - s.warned > 60_000) entry.action = "warn";
    log.push(entry);
    if (log.length > LOG_KEEP) log.shift();
    console.log(`[anticheat] ${c.name} ${kind} (${entry.points}) ${entry.detail}${entry.action ? " -> " + entry.action : ""}`);
    if (entry.action) act(c, s, entry);
  }

  function act(c, s, entry) {
    for (const staff of byUser.values()) if (staff.authed && rank(staff) >= 1 && staff !== c) send(staff.ws, { t: "ac_alert", ...entry });
    if (entry.action === "warn") {
      s.warned = Date.now();
      notice(c.user, "The game noticed something unusual with your connection or game. Keep playing fair or you will be removed.");
    } else if (entry.action === "kick") {
      s.kicks.push(Date.now());
      if (c.room) leaveServer(c, "You were removed from the server by the anti-cheat.", "kicked");
    } else if (entry.action === "ban") {
      const until = Date.now() + BAN_MINUTES * 60_000;
      const reason = `Anti-cheat: ${entry.kind}`;
      banned.set(c.user, { until, reason });
      s.points = 0;
      secretRpc?.("system_ban", { target: c.user, reason, minutes: BAN_MINUTES }).catch(() => {});
      kickOut(c, `You are banned until ${new Date(until).toUTCString().replace(" GMT", " UTC")}. Reason: ${reason}`);
    }
    secretRpc?.("log_violation", { target: c.user, kind: entry.kind, detail: entry.detail, points: entry.points, action: entry.action }).catch(() => {});
  }

  function bannedNow(user) {
    const b = banned.get(user);
    if (!b) return null;
    if (b.until < Date.now()) { banned.delete(user); return null; }
    return b;
  }

  // ---------------- Movement ----------------

  // Returns false when a move is impossible and must not be relayed. Three
  // reports in a row from the new place count as a teleport.
  function moved(c, prev, next) {
    const now = Date.now();
    const s = score(c);
    if (!prev || now < (c.freeMoveUntil || 0)) { c.stateAt = now; c.firstMove = false; s.lowY = [{ y: next.y, at: now }]; return true; }
    const dt = Math.min(1, Math.max(0.05, (now - (c.stateAt || now)) / 1000));   // waiting earns no extra distance
    const flat = Math.hypot(next.x - prev.x, next.z - prev.z);
    const up = next.y - prev.y;
    const car = !!c.vehicle || now < (c.vehicleUntil || 0);   // seated, or just got out (vehicles.js)
    // The first report after arriving may come long after the 3 s grace (content
    // download, a loading screen, a Voxel map holding the player until its ground is
    // built) and from above or below the server's spawn point (the game puts the
    // player on its own ground). Accept any height then, but only near the spawn.
    // Before, players held by a slow Voxel load were flagged and even kicked.
    if (c.firstMove) {
      c.firstMove = false;
      if (flat <= SPEED * dt + 3) { c.stateAt = now; c.suspect = null; s.lowY = [{ y: next.y, at: now }]; return true; }
    }
    if (flat <= (car ? VEHICLE_SPEED : SPEED) * dt + 1.5 && up <= (car ? Math.max(CLIMB, 12) : CLIMB) * dt + 1.5) {
      c.stateAt = now;
      c.suspect = null;
      if (c.vehicle) s.lowY = [{ y: next.y, at: now }];   // no fly check in a vehicle
      else checkFly(c, s, next, now);
      return true;
    }
    if (exempt(c)) { c.stateAt = now; return true; }
    flag(c, "speed", `${flat.toFixed(1)} m in ${dt.toFixed(2)} s`, { once: 1000 });
    const sus = c.suspect;
    if (sus && Math.hypot(next.x - sus.x, next.z - sus.z) < 3) sus.count++;
    else c.suspect = { x: next.x, z: next.z, count: 1 };
    if (c.suspect.count < 3) return false;
    c.suspect = null;
    c.stateAt = now;
    s.lowY = [{ y: next.y, at: now }];
    flag(c, "teleport", `to ${next.x.toFixed(0)}, ${next.y.toFixed(0)}, ${next.z.toFixed(0)}`);
    return c.room !== null;   // a kick inside flag() already took them out
  }

  // Flying: staying more than AC_FLY_HEIGHT above the lowest point of the last
  // ten seconds for AC_FLY_SECONDS. A jump comes down long before that.
  function checkFly(c, s, next, now) {
    s.lowY.push({ y: next.y, at: now });
    while (s.lowY.length && now - s.lowY[0].at > 10_000) s.lowY.shift();
    if (now - s.lowY[0].at < FLY_SECONDS * 1000) return;
    // Plain loops (this runs on every accepted move): no spread, map or filter arrays.
    let low = Infinity;
    for (const p of s.lowY) if (p.y < low) low = p.y;
    if (next.y - low <= FLY_HEIGHT) return;   // the newest sample is in the window, so it can't fire
    let recent = 0;
    for (const p of s.lowY) {
      if (now - p.at > FLY_SECONDS * 1000) continue;
      if (p.y - low <= FLY_HEIGHT) return;
      recent++;
    }
    if (recent >= 3)
      flag(c, "fly", `${(next.y - low).toFixed(1)} m up for ${FLY_SECONDS} s`, { once: 5000 });
  }

  function teleported(c) {
    c.freeMoveUntil = Date.now() + 3000;
    c.firstMove = true;
    c.stateAt = Date.now();
    c.suspect = null;
    if (c.ac) c.ac.lowY = [];
  }

  // ---------------- Reach and rate ----------------

  const reach = (c, what, metres, limit) => { if (metres > limit) flag(c, "reach", `${what} from ${metres.toFixed(1)} m`, { once: 500 }); return metres <= limit; };
  const rate = (c, what) => flag(c, "rate", what, { once: 1000 });
  const flood = (c) => { c.acDropped = (c.acDropped || 0) + 1; if (c.acDropped % 20 === 0) flag(c, "flood", `${c.acDropped} messages over the limit`); };
  const malformed = (c, what) => flag(c, "malformed", what, { once: 2000 });

  // ---------------- Item ledger ----------------
  // What each player may still drop or store, per item id. It starts with an
  // allowance for the starting pack (and saved progress), grows with every item
  // the server sees them take, and shrinks with every drop and store.

  // Cash: set by play.js to the purse (shop.js). get(c) is the balance or null
  // before it loaded, add(c, n) changes it (n < 0 takes) and tells the game.
  let cash = null;
  const CASH = 45;
  function useCash(hooks) { cash = hooks; }
  const cashHas = (c, n) => { const have = cash?.get(c); return Number.isInteger(have) && have >= n; };

  function ledger(c) {
    const s = score(c);
    return s.ledger;
  }
  // No starting kits, grenades or phones, even on servers with scoring disabled. Only purchases,
  // validated transfers, grants and saved holdings can fund a supply action.
  const room = (c, id) => (isTracked(id) ? 0 : STARTER) + (ledger(c).get(id) || 0);
  const supplyCount = (c, id) => isTracked(id) ? room(c, id) : 0;
  const kitCount = (c, id) => isKit(id) ? supplyCount(c, id) : 0;
  const ownsKit = (c, id) => kitCount(c, id) >= 1;
  // A regular save already in flight must not undo an accepted vehicle
  // exchange. Release the corresponding expectation on a later ledger event.
  const pendingCargo = new WeakMap();
  function gained(c, id, amount) {
    if (amount) pendingCargo.get(c)?.delete(id);
    if (id === CASH && cash) { if (Number.isInteger(amount) && amount !== 0) cash.add(c, amount); return; }
    const l = ledger(c); l.set(id, (l.get(id) || 0) + amount);
    if (isTracked(id) && c.save) c.saveDirty = true;
  }
  // Returns false (and flags) when the player tries to put out more than they could have.
  function spend(c, id, amount, what) {
    if (id === CASH && cash) {   // never exempt: money only moves when the purse has it
      if (!Number.isInteger(amount) || amount < 0) return false;
      if (!cashHas(c, amount)) { flag(c, "items", `${what}: $${amount} of cash the purse doesn't hold`, { once: 2000, key: "cash" }); return false; }
      if (amount > 0) cash.add(c, -amount);
      return true;
    }
    if (exempt(c) && !isTracked(id)) return true;
    if (room(c, id) < amount) { flag(c, "items", `${what}: ${amount} of item ${id} the server never saw them get`); return false; }
    gained(c, id, -amount);
    return true;
  }
  // Using items up (firing a round, loosing an arrow: weapons.js; eating and
  // drinking: needs.js). Like spend, but a game that lost count (a magazine
  // filled before joining) isn't scored for every use: at most one light flag
  // every ten seconds. `label` names what ran out ("food"); ammo by default.
  function consume(c, id, amount, what, label) {
    if (id === CASH && cash) return spend(c, id, amount, what);
    if (exempt(c) && !isTracked(id)) return true;
    if (room(c, id) < amount) {
      const noun = label ? `${label} (item ${id})` : id === 17 ? "arrows" : "rounds";
      flag(c, "items", `${what}: no ${noun} the server saw them get`, { once: 10_000, weight: 2, key: label || "ammo" });
      return false;
    }
    gained(c, id, -amount);
    return true;
  }
  // Whether the server saw the player get at least `amount` of an item (fishing.js:
  // the rod). Strict: the starting allowance doesn't count. Never flags.
  function holds(c, id, amount = 1) {
    if (id === CASH && cash) return cashHas(c, amount);
    if (exempt(c) && !isTracked(id)) return true;
    return (ledger(c).get(id) || 0) >= amount;
  }
  // Only confirmed inventory funds a conversion. The ordinary starting
  // tolerance and staff score exemptions must never create ingredients.
  // Server recipes only. House construction consumes ingredients but adds
  // the finished pieces to the world instead of granting a carried product.
  function craft(c, cost, product, quantity) {
    const have = ledger(c);
    const required = new Map();
    for (let i = 0; i < cost.length; i += 2)
      required.set(cost[i], (required.get(cost[i]) || 0) + cost[i + 1]);
    for (const [id, n] of required) if ((have.get(id) || 0) < n) return false;
    if (product !== null && (have.get(product) || 0) + quantity > 16384) return false;
    for (const [id, n] of required) gained(c, id, -n);
    if (product !== null) gained(c, product, quantity);
    return true;
  }

  // Positive deltas go into the pack. Validate the entire exchange before
  // granting anything, including the one authoritative purse. No starting
  // allowance or staff exemption can fund an unverified vehicle deposit.
  function transferCargo(c, delta, counts) {
    const have = ledger(c);
    for (const [id, n] of delta) {
      if (!isItem(id) || !Number.isSafeInteger(n)) return false;
      if (id === CASH) {
        const balance = cash?.get(c);
        if (!Number.isInteger(balance) || balance+n < 0 || balance+n > 999999) return false;
        continue;
      }
      const after = (have.get(id) || 0) + n;
      if (after < 0 || after > 16384 || (counts[id] || 0) > after) return false;
    }
    for (const [key, n] of Object.entries(counts)) {
      const id = Number(key);
      if (id === CASH || n > room(c,id)+(delta.get(id) || 0)) return false;
    }
    for (const id of new Set([...have.keys(), ...delta.keys()])) {
      if (isTracked(id) && (counts[id] || 0) !== supplyCount(c,id)+(delta.get(id) || 0)) return false;
    }
    const pending = pendingCargo.get(c) || new Map();
    for (const [id,n] of delta) {
      gained(c,id,n);
      if (id !== CASH) pending.set(id,counts[id] || 0);
    }
    pendingCargo.set(c,pending);
    return true;
  }

  // Saved progress raises the allowance by what the saved pack holds.
  function loadedPack(c, counts) {
    for (const [id, n] of Object.entries(counts || {})) if (+id !== CASH && Number.isInteger(+id) && Number.isInteger(n) && n > 0 && n < 1000) gained(c, +id, n);   // cash comes from save.coins (shop.js)
  }
  // A save may only hold what this player could have: otherwise a made-up
  // pack saved now would come back as real items next time.
  function allowsPack(c, counts) {
    const pending = pendingCargo.get(c);
    if (pending) for (const [id,n] of pending) if ((counts[id] || 0) !== n) return false;
    const skipOrdinary = exempt(c);
    for (const [id, n] of Object.entries(counts || {})) {
      if (+id === CASH) continue;   // the server writes the purse into every save; the game matches its cash to it
      if (skipOrdinary && !isTracked(+id)) continue;
      if (n > room(c, +id)) { flag(c, "items", `save holds ${n} of item ${id}, more than the server saw`, { once: 60_000, key: "save" }); return false; }
    }
    pendingCargo.delete(c);
    return true;
  }

  // ---------------- Integrity reports from the game ----------------

  function integrity(c, m) {
    const flags = Array.isArray(m.flags) ? m.flags.slice(0, 8).map((f) => String(f).slice(0, 24)) : [];
    for (const f of flags) flag(c, "integrity", f, { once: 60_000, key: "integrity:" + f });
  }

  // ---------------- Staff ----------------

  function sendLog(c, m) {
    if (rank(c) < 1) return;
    const who = typeof m.user === "string" ? m.user : null;
    const rows = log.filter((e) => !who || e.user === who).slice(-100);
    send(c.ws, { t: "ac_log", entries: rows, warn: WARN, kick: KICK, ban: BAN });
  }

  // Staff can clear someone's score (false alarm) or lift an anti-cheat ban.
  function pardon(c, m) {
    if (rank(c) < 1) return;
    const user = typeof m.user === "string" ? m.user : "";
    banned.delete(user);
    const target = byUser.get(user);
    if (target?.ac) target.ac.points = 0;
    notice(c.user, "Cleared the anti-cheat record for that player.");
  }

  function handle(c, m) {
    switch (m.t) {
      case "integrity": integrity(c, m); return true;
      case "ac_log": sendLog(c, m); return true;
      case "ac_pardon": pardon(c, m); return true;
    }
    return false;
  }

  // Keep enforcement history, swap just the temporary inventory.
  function swapLedger(c, next) {
    const s = score(c), prev = { ledger: s.ledger, pending: pendingCargo.get(c) };
    s.ledger = next?.ledger ?? new Map();
    if (next?.pending) pendingCargo.set(c, next.pending);
    else pendingCargo.delete(c);
    return prev;
  }
  return { swapLedger, moved, teleported, reach, rate, flood, malformed, gained, spend, consume, craft, transferCargo, ownsKit, kitCount, supplyCount, holds, loadedPack, allowsPack, useCash, flag, banned: bannedNow, handle, enabled: ENABLED,
           exempt, vehicleSpeed: VEHICLE_SPEED };
}
