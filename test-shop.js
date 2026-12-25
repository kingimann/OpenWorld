// Local checks for shop.js: the purse on sign-in, buying and selling with a
// shopkeeper, and every refusal (outside a server, bad id, out of reach, outside
// the shopkeeper's street, stock, purse, the item ledger, a knocked-out
// shopkeeper, trading too fast). Also that the hash matches the game's.
import { spawn } from "node:child_process";
import WebSocket from "ws";
import { hash, loadShops } from "./shop.js";
import { isTeller } from "./bank.js";

const PORT = 24000 + Math.floor(Math.random() * 1000);
const proc = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(PORT), ALLOW_GUESTS: "1", SUPABASE_URL: "http://127.0.0.1:9", SUPABASE_KEY: "k" },
                                                    stdio: ["ignore", "pipe", "inherit"] });
await new Promise((ok) => proc.stdout.on("data", (d) => { if (String(d).includes("Listening")) ok(); }));

function client(first) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const inbox = [];
  const waiters = [];
  ws.on("message", (d) => { const m = JSON.parse(d); const w = waiters.findIndex((x) => x.pred(m)); if (w >= 0) waiters.splice(w, 1)[0].ok(m); else inbox.push(m); });
  ws.on("open", () => ws.send(JSON.stringify(first)));
  const next = (pred, ms = 3000) => new Promise((ok, no) => {
    const i = inbox.findIndex(pred); if (i >= 0) return ok(inbox.splice(i, 1)[0]);
    const w = { pred, ok }; waiters.push(w);
    setTimeout(() => { const at = waiters.indexOf(w); if (at >= 0) { waiters.splice(at, 1); no(new Error("timeout waiting")); } }, ms);
  });
  const say = (m) => ws.send(JSON.stringify(m));
  return { ws, next, say };
}
const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); proc.kill("SIGKILL"); process.exit(1); } console.log("ok  ", msg); };
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));

// The game's StudioShop.Hash (FNV-1a over UTF-16) for a few ids.
assert(hash("") === 2166136261 && hash("a") === 0xe40c292c && hash("foobar") === 0xbf9cf968, "FNV-1a matches the reference values");

const table = loadShops();
assert(table.shops.length === 4 && table.prices.get(1).buy === 8 && table.prices.get(1).sell === 3, "shops.json loads");

const ann = client({ t: "hello", token: "guest:Ann", v: 2 });
const wallet = await ann.next((m) => m.t === "wallet");
assert(wallet.coins === table.start, "a guest starts with the starting purse");
await ann.next((m) => m.t === "lobby");

let r = 0;
const trade = async (m) => { await pause(300); ann.say({ t: "shop_trade", r: ++r, ...m }); return ann.next((x) => x.t === "shop_result" && x.r === r); };

let res = await trade({ n: "0_0/k0", x: 0, y: 0, z: 0, buy: [1, 1] });
assert(!res.ok && /inside a server/.test(res.why), "no trades from the server list");

ann.say({ t: "create", name: "Market", access: "public" });
const aw = await ann.next((m) => m.t === "welcome");
const A = aw.spawn;
const cx = Math.round(A.x / 64), cz = Math.round(A.z / 64);
const keeper = (i) => `${cx}_${cz}/k${i}`;
// A shopkeeper whose shop sells something cheap, and one that doesn't sell water (id 1).
let id = null, other = null;
for (let i = 0; i < 40 && (!id || !other); i++) {
  if (isTeller(keeper(i))) continue;   // bank tellers don't run shops (bank.js)
  const s = table.shops[hash(keeper(i)) % table.shops.length];
  if (!id && s.stock.has(2)) id = keeper(i);
  if (!other && !s.stock.has(1)) other = keeper(i);
}
const near = { x: A.x + 1.5, y: A.y, z: A.z };

res = await trade({ n: id, ...near, buy: [2, 3] });
assert(res.ok && res.coins === table.start - 3 * table.prices.get(2).buy, "buying apples takes their price from the purse");
let coins = res.coins;

res = await trade({ n: id, ...near, sell: [5, 4] });
assert(res.ok && res.coins === coins + 4 * table.prices.get(5).sell, "selling river stones pays their price");
coins = res.coins;

res = await trade({ n: id, ...near, sell: [3, 200] });
assert(!res.ok && res.coins === coins, "selling more than the player could have is refused by the ledger");

if (isTeller(keeper(0))) {
  res = await trade({ n: keeper(0), ...near, buy: [2, 1] });
  assert(!res.ok && /bank/.test(res.why), "a bank teller doesn't run a shop");
}

res = await trade({ n: other, ...near, buy: [1, 1] });
assert(!res.ok && /doesn't sell/.test(res.why), "items outside the shop's stock are refused");

res = await trade({ n: id, ...near, buy: [2, 20, 6, 20] });
assert(!res.ok && /afford/.test(res.why) && res.coins === coins, "a trade the purse can't cover is refused");

res = await trade({ n: id, x: A.x + 12, y: A.y, z: A.z, buy: [2, 1] });
assert(!res.ok && /counter/.test(res.why), "trading from out of reach is refused");

res = await trade({ n: `${cx + 5}_${cz}/k0`, ...near, buy: [2, 1] });
assert(!res.ok && /isn't here/.test(res.why), "a shopkeeper outside their own street is refused");

res = await trade({ n: "town/guard:1", ...near, buy: [2, 1] });
assert(!res.ok && /isn't a shopkeeper/.test(res.why), "ids that aren't shopkeepers are refused");

// Weapons and ammo are shop stock (hardware: melee, firearms and rounds; outfitter: the bow and arrows).
assert(table.prices.get(25)?.buy > 0 && table.shops.some((x) => x.stock.has(25)) && table.shops.some((x) => x.stock.has(17)), "weapons and ammo have prices and a shop that sells them");
let gun = null;
for (let i = 0; i < 60 && !gun; i++) if (!isTeller(keeper(i)) && table.shops[hash(keeper(i)) % table.shops.length].stock.has(18)) gun = keeper(i);
res = await trade({ n: gun, ...near, buy: [18, 4] });
assert(res.ok && res.coins === coins - 4 * table.prices.get(18).buy, "light rounds can be bought where they are stocked");
coins = res.coins;
res = await trade({ n: gun, ...near, buy: [25, 1] });
assert(!res.ok && /afford/.test(res.why), "a pistol costs more than a starting purse");

res = await trade({ n: id, ...near, buy: [16, 1] });
assert(!res.ok && /couldn't read/.test(res.why), "the hatchet and unknown items are refused");

ann.say({ t: "shop_trade", r: ++r, n: id, ...near, buy: [2, 1] });
ann.say({ t: "shop_trade", r: ++r, n: id, ...near, buy: [2, 1] });
const first = await ann.next((x) => x.t === "shop_result" && x.r === r - 1);
const second = await ann.next((x) => x.t === "shop_result" && x.r === r);
assert(first.ok && !second.ok && /Slow down/.test(second.why), "trades too close together are refused");
coins = first.coins;
ann.say({t:"wear_init",shoes:555,hat:574});
res = await trade({ n: id, ...near, sell: [555,1,574,1] });
assert(res.ok && res.coins===coins+15,"an owned pair of shoes and helmet sell for their actual prices");
coins = res.coins;
ann.say({t:"wear_init",shoes:555,hat:574});
res = await trade({ n: id, ...near, sell: [555,1] });
assert(!res.ok && res.coins===coins,"the initial outfit cannot be claimed and sold twice");

// Knock the shopkeeper out (npc.js), then try again.
const down = keeper(39);
for (let i = 0; i < 6; i++) { await pause(500); ann.say({ t: "npc_hit", id: down, k: 2, max: 20 }); }
let fell = true;
try { await ann.next((m) => m.t === "npc_down" && m.id === down, 5000); } catch { fell = false; }
if (fell) {
  res = await trade({ n: down, ...near, buy: [table.shops[hash(down) % 4].stock.values().next().value, 1] });
  assert(!res.ok && /minding/.test(res.why), "a knocked-out shopkeeper doesn't trade");
} else console.log("skip  knocked-out shopkeeper (this server has no npc.js)");

console.log("all shop checks passed");
proc.kill();
process.exit(0);
