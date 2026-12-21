// Banks (Unity: Assets/Studio/Money/StudioBank*.cs). Players open an account
// at a bank teller or an ATM, deposit cash from their pack, withdraw it again
// and send money to other players, online or not.
//
// Where banks are: in about one city cell in BANK_EVERY, the first shopkeeper
// ("<cx>_<cz>/k0") is a bank teller instead (isTeller, the same FNV-1a rule
// as the game's StudioBank.IsTeller), with an ATM beside the counter
// ("<cx>_<cz>/k0/atm"). Tellers never run a shop (shop.js asks isTeller).
// A teller who is knocked out can't serve; the ATM still works.
//
// Accounts are one per player account (not per server), kept with the secret
// key in Supabase (supabase/bank.sql: bank_accounts, bank_log and the bank_*
// functions, service_role only) or, without it, in DATA_DIR/bank.json on a
// player-hosted server and in memory otherwise. Guests can't open accounts.
//
// Money only moves through the cash purse (anti-cheat ledger for item 45,
// anticheat.js useCash): a deposit spends cash from the purse first and puts
// it back if the bank can't be written; a withdrawal only pays out what the
// bank took off the account. Every move is written to the bank log.
//
// Messages (game -> server):
//   bank_hello                         -> bank_state
//   bank_open     {r, b, x, y, z}
//   bank_deposit  {r, b, x, y, z, a}
//   bank_withdraw {r, b, x, y, z, a}
//   bank_transfer {r, b, x, y, z, a, to}   to: username or display name
// (server -> game):
//   bank_state  {open, balance}
//   bank_result {r, ok, why, open, balance, coins}
// A player who receives a transfer gets bank_state and a notice.

import fs from "node:fs";
import path from "node:path";

const CELL = 64;                      // StudioCityGen.Cs
export const BANK_EVERY = 4;          // about one cell in four with a shopkeeper has a bank
const REACH = 4.5;                    // metres from the teller or the ATM
const SEEN_MS = 5000;                 // a fresh NPC position wins over the game's
const MAX_BALANCE = 99_999_999;
const MAX_MOVE = 999_999;
const OPS_PER_MINUTE = 20;
const KEEPER = /^(-?\d{1,6})_(-?\d{1,6})\/k0$/;
const ATM_OFFSET = 1.6;               // the ATM stands this far beside the teller (StudioBank.AtmOffset)
const int = (v, lo, hi, fallback) => (Number.isInteger(v) && v >= lo && v <= hi ? v : fallback);

// FNV-1a over UTF-16 code units, as StudioShop.Hash in the game.
function fnv(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}

/** Whether this shopkeeper id is a bank teller (StudioBank.IsTeller). */
export const isTeller = (id) => typeof id === "string" && KEEPER.test(id) && fnv("bank:" + id) % BANK_EVERY === 0;

// ---------------- Stores ----------------

// Supabase through the secret key (supabase/bank.sql).
export function supabaseStore(secretCall) {
  return {
    kind: "supabase",
    async get(user) { const r = await secretCall("bank_get", { target: user }); return { open: !!r?.open, balance: Number(r?.balance) || 0 }; },
    async open(user) { const r = await secretCall("bank_open", { target: user }); return { open: !!r?.open, balance: Number(r?.balance) || 0 }; },
    // delta > 0 deposits, < 0 withdraws. Returns the new balance or null (closed account, too little money, too much).
    async move(user, delta, why) { const r = await secretCall("bank_move", { target: user, delta, why }); return r?.ok ? Number(r.balance) || 0 : null; },
    async transfer(user, to, amount) {
      const r = await secretCall("bank_transfer", { source: user, recipient: to, amount });
      return { ok: !!r?.ok, why: r?.why || "", balance: Number(r?.balance) || 0, to: r?.to || "", toName: r?.to_name || "" };
    },
  };
}

// In memory, optionally kept in a JSON file. Accounts remember the owner's
// username and display name so transfers can find them.
export function memoryStore(file = null) {
  const accounts = new Map();   // user -> { balance, username, name, opened }
  const log = [];
  if (file) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const a of raw.accounts || []) if (a?.user) accounts.set(a.user, { balance: int(a.balance, 0, MAX_BALANCE, 0), username: String(a.username || ""), name: String(a.name || ""), opened: String(a.opened || "") });
    } catch (e) { if (e.code !== "ENOENT") console.log(`[bank] ${file} not read: ${e.message}`); }
  }
  let timer = null;
  const save = () => {
    if (!file || timer) return;
    timer = setTimeout(() => {
      timer = null;
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = file + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify({ saved: new Date().toISOString(), accounts: [...accounts].map(([user, a]) => ({ user, ...a })) }));
        fs.renameSync(tmp, file);
      } catch (e) { console.log(`[bank] ${file} not written: ${e.message}`); }
    }, 500);
    timer.unref?.();
  };
  const note = (user, kind, amount, other, balance) => { log.push({ at: Date.now(), user, kind, amount, other, balance }); if (log.length > 1000) log.shift(); };
  return {
    kind: file ? "file" : "memory",
    log,
    names(user, username, name) { const a = accounts.get(user); if (a && (a.username !== username || a.name !== name)) { a.username = username || a.username; a.name = name || a.name; save(); } },
    async get(user) { const a = accounts.get(user); return { open: !!a, balance: a?.balance || 0 }; },
    async open(user, username = "", name = "") {
      if (!accounts.has(user)) { accounts.set(user, { balance: 0, username, name, opened: new Date().toISOString() }); note(user, "open", 0, null, 0); save(); }
      return { open: true, balance: accounts.get(user).balance };
    },
    async move(user, delta, why) {
      const a = accounts.get(user);
      if (!a || !Number.isInteger(delta)) return null;
      const after = a.balance + delta;
      if (after < 0 || after > MAX_BALANCE) return null;
      a.balance = after; note(user, why || (delta > 0 ? "deposit" : "withdraw"), delta, null, after); save();
      return after;
    },
    async transfer(user, to, amount) {
      const from = accounts.get(user);
      if (!from) return { ok: false, why: "Open an account first." };
      const want = String(to || "").trim().toLowerCase();
      let target = null, targetUser = "";
      for (const [u, a] of accounts) if (a.username.toLowerCase() === want) { target = a; targetUser = u; break; }
      if (!target) for (const [u, a] of accounts) if (a.name.toLowerCase() === want) { target = a; targetUser = u; break; }
      if (!target) return { ok: false, why: "Nobody by that name has a bank account." };
      if (targetUser === user) return { ok: false, why: "You can't send money to yourself." };
      if (from.balance < amount) return { ok: false, why: "Your account doesn't hold that much." };
      if (target.balance + amount > MAX_BALANCE) return { ok: false, why: "Their account can't hold that much." };
      from.balance -= amount; target.balance += amount;
      note(user, "send", -amount, targetUser, from.balance); note(targetUser, "receive", amount, user, target.balance); save();
      return { ok: true, balance: from.balance, to: targetUser, toName: target.name || target.username };
    },
  };
}

// ---------------- The bank ----------------

export function createBank({ servers, byUser, send, notice, ac, store, now = () => Date.now() }) {
  const pending = new Set();   // users with a bank call in flight (one at a time)

  const guest = (c) => c.guest || !c.user || String(c.token || "").startsWith("guest:");
  const here = (c) => (c.room ? servers.get(c.room) : null);

  // The bank point the player stands at: a teller id or its ATM. Returns a
  // refusal text or null.
  function where(c, m) {
    const world = here(c);
    if (!world) return "Banks are inside a server.";
    const b = typeof m.b === "string" ? m.b : "";
    const atm = b.endsWith("/atm");
    const id = atm ? b.slice(0, -4) : b;
    const k = KEEPER.exec(id);
    if (!k || !isTeller(id)) { ac?.malformed?.(c, "bank use at something that isn't a bank"); return "That isn't a bank."; }
    const rec = world.npcs?.get(id);
    if (!atm && rec?.down) return "The teller can't serve you right now. Use the ATM.";
    let at = { x: Number(m.x), y: Number(m.y), z: Number(m.z) };
    if (![at.x, at.y, at.z].every(Number.isFinite)) { ac?.malformed?.(c, "bank use without a position"); return "That isn't a bank."; }
    if (!atm && rec && now() - rec.seenAt < SEEN_MS) at = { x: rec.x, y: rec.y, z: rec.z };
    const cx = Number(k[1]) * CELL, cz = Number(k[2]) * CELL;
    if (Math.abs(at.x - cx) > CELL / 2 + 1 + ATM_OFFSET || Math.abs(at.z - cz) > CELL / 2 + 1 + ATM_OFFSET) { ac?.flag?.(c, "reach", "bank use outside the bank's street", { once: 2000 }); return "That bank isn't here."; }
    const me = c.state;
    if (!me) return "Walk up to the counter first.";
    const metres = Math.hypot(me.x - at.x, me.y - at.y, me.z - at.z);
    if (!(ac?.reach ? ac.reach(c, "using a bank", metres, REACH) : metres <= REACH)) return "Walk up to the counter first.";
    return null;
  }

  function rate(c) {
    const t = now();
    c.bankTimes = (c.bankTimes || []).filter((x) => t - x < 60_000);
    if (c.bankTimes.length >= OPS_PER_MINUTE) { ac?.rate?.(c, "bank use"); return false; }
    c.bankTimes.push(t);
    return true;
  }

  async function state(c) {
    if (guest(c)) return send(c.ws, { t: "bank_state", open: false, balance: 0, guest: true });
    try {
      store.names?.(c.user, c.username || "", c.name || "");
      const s = await store.get(c.user);
      send(c.ws, { t: "bank_state", open: s.open, balance: s.balance });
    } catch (e) { console.log(`[bank] state for ${c.user}: ${e.message}`); }
  }

  async function act(c, m) {
    const r = int(m.r, 0, 1e9, 0);
    const answer = async (ok, why, s) => {
      if (!s) { try { s = await store.get(c.user); } catch { s = { open: false, balance: 0 }; } }
      send(c.ws, { t: "bank_result", r, ok, why: why || undefined, open: !!s.open, balance: s.balance || 0, coins: Number.isInteger(c.coins) ? c.coins : 0 });
    };
    if (guest(c)) return answer(false, "Create an account to use the bank.", { open: false, balance: 0 });
    if (c.blueprintBusy && (m.t === "bank_deposit" || m.t === "bank_withdraw"))
      return answer(false, "Wait for your house purchase to finish.");
    const refused = where(c, m);
    if (refused) return answer(false, refused);
    if ((c.hp ?? 100) <= 0) return answer(false, "You can't do that while knocked out.");
    if (!rate(c)) return answer(false, "Too many bank visits. Try again in a minute.");
    if (pending.has(c.user)) return answer(false, "Still working on the last one.");
    pending.add(c.user);
    try {
      store.names?.(c.user, c.username || "", c.name || "");
      if (m.t === "bank_open") {
        const s = await store.open(c.user, c.username || "", c.name || "");
        return answer(true, null, s);
      }
      const a = int(m.a, 1, MAX_MOVE, 0);
      if (!a) return answer(false, "Enter an amount from $1 to $" + MAX_MOVE.toLocaleString("en-US") + ".");
      const s = await store.get(c.user);
      if (!s.open) return answer(false, "Open an account first.", s);
      if (m.t === "bank_deposit") {
        if (!Number.isInteger(c.coins) || c.coins < a) return answer(false, "You aren't carrying that much cash.", s);
        if (!ac.spend(c, 45, a, "bank deposit")) return answer(false, "You aren't carrying that much cash.", s);
        let after = null;
        try { after = await store.move(c.user, a, "deposit"); } catch (e) { console.log(`[bank] deposit for ${c.user}: ${e.message}`); }
        if (after === null) { ac.gained(c, 45, a); return answer(false, "The bank couldn't take that right now. Your cash is back in your pack."); }
        return answer(true, null, { open: true, balance: after });
      }
      if (m.t === "bank_withdraw") {
        if (Number.isInteger(c.coins) && c.coins + a > 999_999) return answer(false, "You can't carry that much cash.", s);
        let after = null;
        try { after = await store.move(c.user, -a, "withdraw"); } catch (e) { console.log(`[bank] withdraw for ${c.user}: ${e.message}`); }
        if (after === null) return answer(false, "Your account doesn't hold that much.");
        ac.gained(c, 45, a);   // into the purse; the game turns it into bank notes
        return answer(true, null, { open: true, balance: after });
      }
      if (m.t === "bank_transfer") {
        const to = String(m.to ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, 32);
        if (!to) return answer(false, "Who should get the money?", s);
        const lower = to.toLowerCase();
        if (lower === String(c.username || "").toLowerCase() || lower === String(c.name || "").toLowerCase()) return answer(false, "You can't send money to yourself.", s);
        let res;
        try { res = await store.transfer(c.user, to, a); } catch (e) { console.log(`[bank] transfer for ${c.user}: ${e.message}`); res = { ok: false, why: "The bank couldn't send that right now." }; }
        if (!res.ok) return answer(false, res.why || "The bank couldn't send that.");
        const other = res.to ? byUser.get(res.to) : null;
        if (other) {
          state(other);
          notice?.(res.to, `${c.name || "Someone"} sent $${a.toLocaleString("en-US")} to your bank account.`);
        }
        console.log(`[bank] ${c.name} sent $${a} to ${res.toName || res.to}`);
        return answer(true, `Sent $${a.toLocaleString("en-US")} to ${res.toName || to}.`, { open: true, balance: res.balance });
      }
      return answer(false, "The bank doesn't know that.");
    } catch (e) {
      console.log(`[bank] ${m.t} for ${c.user}: ${e.message}`);
      return answer(false, "The bank is closed right now. Try again later.");
    } finally {
      pending.delete(c.user);
    }
  }

  // True when the message was a bank message.
  function handle(c, m) {
    switch (m.t) {
      case "bank_hello": state(c); return true;
      case "bank_open": case "bank_deposit": case "bank_withdraw": case "bank_transfer": act(c, m); return true;
    }
    return false;
  }

  return { handle, state, isTeller, store };
}
