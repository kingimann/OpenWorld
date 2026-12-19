// Quests (Unity: Assets/Studio/Quests). The game runs quest progress itself;
// the server does the parts that need a referee:
//
// - Rewards: {t:"quest_claim", q} pays a finished quest's reward once. The
//   quest must be in quests.json (a copy of the game's
//   Resources/StudioQuests.json: keep the two in step), not yet claimed by this
//   player (repeatable quests: not within their cooldown), and the player must
//   be in a server. The items go into the anti-cheat ledger before the game
//   adds them, so the next save is accepted. Answer: {t:"quest_reward", q, ok, why}.
// - Claims are remembered: the ids come from the player's saved progress when
//   they sign in (save.quests.done) and every save is stamped with them, so a
//   save edited to forget a quest can't claim it again.
// - Party quests: {t:"quest_progress", q, o, n} and {t:"quest_share", q} go to
//   party members in the same server (blocked players are skipped).

import { readFileSync } from "node:fs";

const CLAIMS_PER_MINUTE = 6;
const ITEM_MAX = 15;   // the hatchet (16) is never a reward
const CASH = 45;       // cash rewards go straight into the purse (anticheat.js useCash)

export function loadQuests(path = new URL("./quests.json", import.meta.url)) {
  const table = new Map();
  try {
    const file = JSON.parse(readFileSync(path, "utf8"));
    for (const q of Array.isArray(file?.quests) ? file.quests : []) {
      if (typeof q?.id !== "string" || !q.id) continue;
      const rewards = (Array.isArray(q.rewards) ? q.rewards : [])
        .map((r) => ({ item: Number(r?.item), amount: Math.min(20, Math.max(1, Number(r?.amount ?? 1) | 0)) }))
        .filter((r) => Number.isInteger(r.item) && ((r.item >= 1 && r.item <= ITEM_MAX) || r.item === CASH));
      const objectives = Array.isArray(q.objectives) ? q.objectives.length : 0;
      table.set(q.id, { id: q.id, rewards, objectives, party: q.party === true, repeatable: q.repeatable === true,
                        cooldownMs: Math.max(0, Number(q.cooldownMinutes ?? 10)) * 60_000 });
    }
  } catch (e) {
    console.log(`[quests] quests.json not loaded: ${e.message}`);
  }
  return table;
}

const id = (v) => (typeof v === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(v) ? v : null);
const blocks = (a, b) => !!(a?.blocked?.has(b?.user) || b?.blocked?.has(a?.user));

// The ids a saved quest blob says are done ({ done: [...] } as JSON text).
function doneIn(blob) {
  if (typeof blob !== "string" || blob.length > 10_000) return [];
  try {
    const parsed = JSON.parse(blob);
    return Array.isArray(parsed?.done) ? parsed.done.map(id).filter(Boolean).slice(0, 500) : [];
  } catch { return []; }
}

export function createQuests({ byUser, parties, partyOf, send, ac, table = loadQuests() }) {
  const claimedBy = new Map();   // user -> Map(quest id -> last claim time)

  function claims(c) {
    let m = claimedBy.get(c.user);
    if (!m) claimedBy.set(c.user, (m = new Map()));
    return m;
  }

  // Saved progress arrived (play.js signedIn): remember what was already claimed.
  function loaded(c, saved) {
    const m = claims(c);
    for (const q of doneIn(saved?.quests)) if (!m.has(q)) m.set(q, 0);
  }

  function claim(c, msg) {
    const q = id(msg.q);
    const def = q && table.get(q);
    const answer = (ok, why) => send(c.ws, { t: "quest_reward", q: q ?? "", ok, why: why || undefined });
    if (!def) return answer(false, "The server doesn't know this quest.");
    if (!c.room) return answer(false, "Rewards are paid inside a server.");
    const now = Date.now();
    c.questClaims = (c.questClaims || []).filter((t) => now - t < 60_000);
    if (c.questClaims.length >= CLAIMS_PER_MINUTE) { ac?.rate?.(c, "quest claims"); return answer(false, "Too many rewards at once. Try again in a minute."); }
    const m = claims(c);
    if (m.has(q)) {
      if (!def.repeatable) return answer(false, "This reward was already paid.");
      if (now - m.get(q) < def.cooldownMs) return answer(false, "This job pays again a little later.");
    }
    c.questClaims.push(now);
    m.set(q, now);
    for (const r of def.rewards) ac?.gained?.(c, r.item, r.amount);
    answer(true);
  }

  // Every save carries the claimed ids, whatever the game sent.
  function stamp(c, msg) {
    if (!msg.data || typeof msg.data !== "object") return;
    const m = claimedBy.get(c.user);
    if (!m || m.size === 0) return;
    let blob = {};
    if (typeof msg.data.quests === "string" && msg.data.quests.length <= 10_000) {
      try { const p = JSON.parse(msg.data.quests); if (p && typeof p === "object") blob = p; } catch { blob = {}; }
    }
    const done = new Set(Array.isArray(blob.done) ? blob.done.map(id).filter(Boolean) : []);
    for (const q of m.keys()) done.add(q);
    blob.done = [...done].slice(0, 500);
    msg.data.quests = JSON.stringify(blob);
  }

  function party(c, out) {
    const p = parties.get(partyOf.get(c.user));
    if (!p || !c.room) return;
    for (const user of p.members.keys()) {
      const other = byUser.get(user);
      if (other?.authed && other !== c && other.room === c.room && !blocks(c, other)) send(other.ws, out);
    }
  }

  function tokens(c) {
    const now = Date.now();
    c.questTokens = Math.min(10, (c.questTokens ?? 10) + (now - (c.questAt || now)) / 500);
    c.questAt = now;
    if (c.questTokens < 1) return false;
    c.questTokens -= 1;
    return true;
  }

  function progress(c, msg) {
    const q = id(msg.q);
    const def = q && table.get(q);
    if (!def || !def.party || !tokens(c)) return;
    const o = Number.isInteger(msg.o) && msg.o >= 0 && msg.o < def.objectives ? msg.o : -1;
    const n = Number.isInteger(msg.n) && msg.n >= 1 && msg.n <= 500 ? msg.n : 0;
    if (o < 0 || !n) return;
    party(c, { t: "quest_progress", from: c.user, name: c.name, q, o, n });
  }

  function share(c, msg) {
    const q = id(msg.q);
    if (!q || !table.has(q) || !tokens(c)) return;
    party(c, { t: "quest_share", from: c.user, name: c.name, q });
  }

  // Returns true when the message was a quest message. "save" passes through
  // (play.js keeps it) after it is stamped.
  function handle(c, msg) {
    switch (msg.t) {
      case "quest_claim": claim(c, msg); return true;
      case "quest_progress": progress(c, msg); return true;
      case "quest_share": share(c, msg); return true;
      case "save": stamp(c, msg); return false;
    }
    return false;
  }

  return { handle, loaded, table };
}
