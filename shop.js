// Shops and the cash purse (Unity: Assets/Studio/Dialogue, Money), wired in through play.js.
//
// - Cash: money is a physical item (id 45, bank notes, weapon-table.js CASH)
//   that lies in the pack, drops on the ground, goes into chests and bags and
//   can be handed over. The purse below is the one balance behind it: the
//   anti-cheat ledger for item 45 IS the purse (anticheat.js useCash, set up in
//   play.js), so every drop, pickup, chest move, quest reward, script gift,
//   trade and bank move changes it, and the game keeps its cash items equal to
//   it (Money/StudioCash.cs). On the wire it is still called coins.
// - The purse: every account has coins. They arrive with the saved progress
//   (save.coins, SHOP_START for a new account or a guest), the server keeps
//   the number and writes it into every save the game sends, whatever the game
//   put there. The game hears it as {t:"wallet", coins}.
// - Trades: {t:"shop_trade", r, n, x, y, z, buy:[id, amount, ...], sell:[...]}
//   to the shopkeeper NPC `n` standing at x, y, z. Checked:
//     * the player is in a server, up, and not trading too fast;
//     * `n` is a shopkeeper id ("<cx>_<cz>/k<i>"), the position lies in that
//       city cell, the player stands within reach of it, and the server's NPC
//       record (npc.js) doesn't have them knocked out or somewhere else;
//     * the shop kind comes from the id (FNV-1a, like the game), every bought
//       item is in its stock, prices come from shops.json;
//     * the purse covers the trade, and every sold item passes the anti-cheat
//       ledger (the player really got it). Bought items go into the ledger.
//   Answer: {t:"shop_result", r, ok, why, coins}. The game changes the pack
//   only on ok, then saves.
// - charge(client, coins): other modules take coins from the purse (or pay back
//   with a negative amount), e.g. flat rent and furniture (apartments.js).
// shops.json is a copy of the game's Resources/StudioShops.json: keep the two
// in step.

import { readFileSync } from "node:fs";
import { SPARES, isItem, needsGearSupport, FIRST_SHOE, FIRST_HAT, APPAREL_END } from "./weapon-table.js";
import { isTeller } from "./bank.js";   // bank tellers never run a shop

const CELL = 64;                     // StudioCityGen.Cs
const REACH = 4.5;                   // metres from the shopkeeper
const SEEN_MS = 5000;                // an NPC position reported this recently wins over the game's
const MAX_COINS = 999_999;
const MAX_LINES = 12;
const MOST_OF_ONE = 20;
const TRADES_PER_MINUTE = 30;
const GAP_MS = 250;
// Items 1-44 can be traded (ammo 17-20, weapons 21-27, food and drink 28-33, fish 34-39, rod 40, bait 41, meat and hide 42-44 too); the hatchet (16) never (weapon-table.js isItem).
const KEEPER = /^(-?\d{1,6})_(-?\d{1,6})\/k(\d{1,2})$/;

export function loadShops(path = new URL("./shops.json", import.meta.url)) {
  const out = { start: 25, prices: new Map(), shops: [] };
  try {
    const file = JSON.parse(readFileSync(path, "utf8"));
    out.start = clampInt(file?.start, 0, MAX_COINS, 25);
    for (const p of Array.isArray(file?.items) ? file.items : []) {
      const id = Number(p?.id);
      if (!isItem(id)) continue;
      out.prices.set(id, { buy: clampInt(p.buy, 0, 100_000, 0), sell: clampInt(p.sell, 0, 100_000, 0) });
    }
    for (let i=FIRST_SHOE; i<APPAREL_END; i++)
      out.prices.set(i, i<FIRST_HAT ? {buy:15,sell:5} : {buy:30,sell:10});
    for(const [i,buy] of [24,110,18,14].entries())out.prices.set(706+i,{buy,sell:0});
    for (const id of SPARES) out.prices.set(id,{buy:8,sell:0});
    for (const s of Array.isArray(file?.shops) ? file.shops : []) {
      const stock = (Array.isArray(s?.stock) ? s.stock : []).map(Number).filter((id) => out.prices.get(id)?.buy > 0);
      if (s?.key === "hardware") stock.push(706,707,...SPARES);
      if (s?.key === "outfitter") {
        stock.push(708,709);
        stock.push(FIRST_SHOE,FIRST_SHOE+1,FIRST_SHOE+2);
        for (let i=FIRST_HAT; i<APPAREL_END; i++) stock.push(i);
      }
      out.shops.push({ key: String(s?.key ?? ""), name: String(s?.name ?? ""), stock: new Set(stock) });
    }
  } catch (e) {
    console.log(`[shop] shops.json not loaded: ${e.message}`);
  }
  return out;
}

function clampInt(v, lo, hi, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n))) : fallback;
}

// FNV-1a over UTF-16 code units, as StudioShop.Hash in the game.
export function hash(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}

export function createShop({ send, ac, here, touch, table = loadShops() }) {
  const shopOf = (id) => (table.shops.length ? table.shops[hash(id) % table.shops.length] : null);

  // Saved progress arrived (or a guest signed in): the purse starts from it.
  function signedIn(client, saved) {
    const coins = saved && Number.isFinite(Number(saved.coins)) ? clampInt(saved.coins, 0, MAX_COINS, table.start) : table.start;
    client.coins = coins;
    send(client.ws, { t: "wallet", coins });
  }

  // Every save carries the server's purse.
  function stamp(client, data) {
    if (data && typeof data === "object") {
      if (client.phoneNumber) data.phoneNumber = client.phoneNumber;
      else delete data.phoneNumber;
    }
    if (data && typeof data === "object" && Number.isInteger(client.coins)) data.coins = client.coins;
  }

  // Id/amount pairs, merged by id. null when anything is off.
  function pairs(list) {
    if (list === undefined || list === null) return new Map();
    if (!Array.isArray(list) || list.length % 2 !== 0 || list.length > MAX_LINES * 2) return null;
    const out = new Map();
    for (let i = 0; i < list.length; i += 2) {
      const id = list[i], n = list[i + 1];
      if (!isItem(id) || !Number.isInteger(n) || n < 1 || n > 999) return null;
      out.set(id, (out.get(id) || 0) + n);
    }
    return out;
  }

  function trade(client, m) {
    const r = Number.isInteger(m.r) && m.r >= 0 && m.r < 1e9 ? m.r : 0;
    const answer = (ok, why) => send(client.ws, { t: "shop_result", r, ok, why: why || undefined, coins: client.coins ?? 0 });
    const [world] = here(client);
    if (!world) return answer(false, "Shops trade inside a server.");
    if(client.replaced || (world.players instanceof Map && world.players.get(client.id)!==client) || client.blueprintBusy)
      return answer(false,"Wait for your inventory to sync.");
    if (!Number.isInteger(client.coins)) return answer(false, "Your purse hasn't loaded yet.");
    if ((client.hp ?? 100) <= 0) return answer(false, "You can't trade while knocked out.");

    const now = Date.now();
    if (now - (client.shopAt || 0) < GAP_MS) return answer(false, "Slow down a little.");
    client.shopTimes = (client.shopTimes || []).filter((t) => now - t < 60_000);
    if (client.shopTimes.length >= TRADES_PER_MINUTE) { ac.rate(client, "shop trades"); return answer(false, "Too many trades. Try again in a minute."); }

    const id = typeof m.n === "string" ? m.n : "";
    const k = KEEPER.exec(id);
    if (!k) { ac.malformed(client, "shop trade with a bad shopkeeper id"); return answer(false, "That isn't a shopkeeper."); }
    if (isTeller(id)) return answer(false, "This is a bank, not a shop.");
    const shop = shopOf(id);
    if (!shop) return answer(false, "This server has no shops.");

    // Where the shopkeeper is: the NPC record when it is fresh, else what the game says,
    // which must at least be inside the shopkeeper's own city cell.
    const rec = world.npcs?.get(id);
    if (rec?.down) return answer(false, "Nobody is minding the shop.");
    let at = { x: Number(m.x), y: Number(m.y), z: Number(m.z) };
    if (![at.x, at.y, at.z].every(Number.isFinite)) { ac.malformed(client, "shop trade without a position"); return answer(false, "That isn't a shopkeeper."); }
    if (rec && now - rec.seenAt < SEEN_MS) at = { x: rec.x, y: rec.y, z: rec.z };
    const cx = Number(k[1]) * CELL, cz = Number(k[2]) * CELL;
    if (Math.abs(at.x - cx) > CELL / 2 + 1 || Math.abs(at.z - cz) > CELL / 2 + 1) { ac.flag(client, "reach", "shop trade with a shopkeeper outside their street", { once: 2000 }); return answer(false, "That shopkeeper isn't here."); }
    const me = client.state;
    if (!me || !ac.reach(client, "trading with a shop", Math.hypot(me.x - at.x, me.y - at.y, me.z - at.z), REACH)) return answer(false, "Walk up to the counter first.");

    const buy = pairs(m.buy), sell = pairs(m.sell);
    // A reply may be lost. A retry of a committed basket never pays twice.
    const receipts=client.shopReceipts;
    const request=r && buy && sell ? JSON.stringify([client.room,id,[...buy],[...sell]]) : "";
    if(r && receipts?.has(r)) return receipts.get(r)===request ? answer(true) : answer(false,"Trade request changed.");
    if (!buy || !sell) { ac.malformed(client, "bad shop trade lists"); return answer(false, "The shop couldn't read that."); }
    if (buy.size + sell.size === 0) return answer(false, "Nothing to trade.");
    let pay = 0, get = 0;
    for (const [item, n] of buy) {
      if (client.fieldGear===false && needsGearSupport(item)) return answer(false,"Update the game to buy this item.");
      if (!shop.stock.has(item)) return answer(false, "The shop doesn't sell that.");
      if (n > MOST_OF_ONE) return answer(false, "The shop doesn't have that many.");
      pay += table.prices.get(item).buy * n;
    }
    for (const [item, n] of sell) {
      const price = table.prices.get(item)?.sell ?? 0;
      if (price <= 0) return answer(false, "The shop doesn't buy that.");
      get += price * n;
    }
    const after = client.coins - pay + get;
    if (after < 0) return answer(false, "You can't afford that.");
    if (after > MAX_COINS) return answer(false, "Your purse can't hold that much.");

    // The ledger: sold items must be ones the server saw the player get.
    if(ac.exchangeItems) {
      if (!ac.exchangeItems(client,sell,buy)) return answer(false,"Check your stock and pack limits.");
    } else {
    const spent = [];
    for (const [item, n] of sell) {
      if (!ac.spend(client, item, n, "selling to a shop")) {
        for (const [back, m2] of spent) ac.gained(client, back, m2);
        return answer(false, "You don't have that to sell.");
      }
      spent.push([item, n]);
    }
    for (const [item, n] of buy) ac.gained(client, item, n);
    }

    client.shopAt = now;
    client.shopTimes.push(now);
    if(request){
      const saved=client.shopReceipts??=new Map();
      if(saved.size>=128)saved.delete(saved.keys().next().value);
      saved.set(r,request);
    }
    client.coins = after;
    if (client.save && typeof client.save === "object") { client.save.coins = after; client.saveDirty = true; }
    touch?.(client);
    answer(true);
  }

  // Takes coins from the purse (negative: pays back). False when the purse
  // hasn't loaded or can't cover it. Saved with progress, the game hears a wallet.
  function charge(client, coins) {
    if (!Number.isInteger(client.coins) || !Number.isInteger(coins)) return false;
    const after = client.coins - coins;
    if (after < 0) return false;
    client.coins = Math.min(MAX_COINS, after);
    if (client.save && typeof client.save === "object") { client.save.coins = client.coins; client.saveDirty = true; }
    send(client.ws, { t: "wallet", coins: client.coins });
    return true;
  }

  // Cash in or out of the purse through the item ledger (anticheat.js useCash):
  // pickups, drops, chests, rewards. Clamped to the purse's limits.
  function addCash(client, n) {
    if (!Number.isInteger(n) || n === 0) return;
    if (!Number.isInteger(client.coins)) client.coins = 0;
    client.coins = Math.max(0, Math.min(MAX_COINS, client.coins + n));
    if (client.save && typeof client.save === "object") { client.save.coins = client.coins; client.saveDirty = true; }
    send(client.ws, { t: "wallet", coins: client.coins });
  }

  // Returns true when the message was a shop message.
  function handle(client, m) {
    if (m.t !== "shop_trade") return false;
    trade(client, m);
    return true;
  }

  return { handle, signedIn, stamp, shopOf, charge, addCash, table };
}
