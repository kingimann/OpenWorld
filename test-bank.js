// Local checks for cash and banks: the anti-cheat ledger for cash is the purse
// (anticheat.js useCash + shop.js addCash), bank tellers (the game's
// StudioBank.IsTeller rule), the memory store, and every bank message: open,
// deposit, withdraw, transfer and their refusals. Also the cash script nodes.
import { createAntiCheat } from "./anticheat.js";
import { createShop } from "./shop.js";
import { createBank, isTeller, memoryStore, BANK_EVERY } from "./bank.js";
import { checkMoreNode, MORE_NODES, CASH_NODE_MAX } from "./script-nodes.js";
import { CASH, CASH_STACK, isItem } from "./weapon-table.js";

let failed = false;
const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); failed = true; process.exitCode = 1; } else console.log("ok  ", msg); };

// ---------------- Cash is item 45 ----------------
assert(CASH === 45 && isItem(45) && CASH_STACK === 10_000, "cash is item 45, an ordinary item with stacks of $10,000");

// ---------------- The ledger for cash is the purse ----------------
const sent = [];
const send = (ws, m) => sent.push({ ws, m });
const ac = createAntiCheat({ byUser: new Map(), send, notice: () => {}, rank: (c) => c.rank || 0, leaveServer: () => {}, kickOut: () => {}, secretRpc: async () => null });
const shop = createShop({ send, ac, here: () => [null], touch: () => {} });
ac.useCash({ get: (c) => (Number.isInteger(c.coins) ? c.coins : null), add: (c, n) => shop.addCash(c, n) });

const ann = { id: "a", user: "u-ann", username: "ann", name: "Ann", ws: "ann", coins: 50, state: { x: 0, y: 0, z: 0 } };
assert(!ac.spend(ann, CASH, 60, "drop"), "can't drop more cash than the purse holds (no starting allowance)");
assert(ann.coins === 50, "a refused drop leaves the purse alone");
assert(ac.spend(ann, CASH, 20, "drop") && ann.coins === 30, "dropping cash takes it out of the purse");
assert(sent.at(-1).m.t === "wallet" && sent.at(-1).m.coins === 30, "the game hears the new purse");
ac.gained(ann, CASH, 15);
assert(ann.coins === 45, "picking cash up puts it into the purse");
assert(ac.holds(ann, CASH, 45) && !ac.holds(ann, CASH, 46), "holds() reads the purse for cash");
const boss = { id: "b", user: "u-boss", ws: "boss", coins: 5, rank: 3 };
assert(!ac.spend(boss, CASH, 6, "drop"), "even exempt staff can't put out cash they don't have");
ac.loadedPack(ann, { 45: 500 });
assert(ann.coins === 45, "a saved pack's cash doesn't raise the purse (save.coins does)");
assert(ac.allowsPack(ann, { 45: 900 }), "saves aren't refused for their cash (the server stamps the purse)");
assert(ac.consume(ann, CASH, 5, "x") && ann.coins === 40, "consume on cash is a strict spend");

// ---------------- Tellers ----------------
let tellers = 0;
for (let x = -40; x < 40; x++) for (let z = -40; z < 40; z++) if (isTeller(`${x}_${z}/k0`)) tellers++;
const share = tellers / 6400;
assert(share > 0.8 / BANK_EVERY && share < 1.2 / BANK_EVERY, `about one cell in ${BANK_EVERY} has a teller (${(share * 100).toFixed(1)}%)`);
assert(!isTeller("0_0/k1") && !isTeller("0_0/k2") && !isTeller("garbage"), "only a cell's first shopkeeper can be a teller");

// ---------------- The bank ----------------
let teller = null;
for (let x = 0; x < 50 && !teller; x++) if (isTeller(`${x}_0/k0`)) teller = { id: `${x}_0/k0`, x: x * 64 + 3, y: 0, z: 2 };
let notTeller = null;
for (let x = 0; x < 50 && !notTeller; x++) if (!isTeller(`${x}_0/k0`)) notTeller = `${x}_0/k0`;
const world = { id: "w1", npcs: new Map() };
const servers = new Map([["w1", world]]);
const store = memoryStore();
const notices = [];
const bob = { id: "b2", user: "u-bob", username: "bob", name: "Bob Builder", ws: "bob", coins: 0, room: "w1", state: { x: 0, y: 0, z: 40 } };
const byUser = new Map([["u-ann", ann], ["u-bob", bob]]);
const bank = createBank({ servers, byUser, send, notice: (u, msg) => notices.push({ u, msg }), ac, store });
ann.room = "w1";
ann.state = { x: teller.x + 1, y: 0, z: teller.z };
ann.coins = 100;

let r = 0;
const ask = async (c, m) => {
  const mine = ++r;
  bank.handle(c, { r: mine, b: teller.id, x: teller.x, y: teller.y, z: teller.z, ...m });
  for (let i = 0; i < 50; i++) {
    const hit = sent.find((s) => s.ws === c.ws && s.m.t === "bank_result" && s.m.r === mine);
    if (hit) return hit.m;
    await new Promise((ok) => setTimeout(ok, 5));
  }
  return null;
};

let res = await ask(ann, { t: "bank_deposit", a: 10 });
assert(res && !res.ok && /Open an account/.test(res.why), "no deposits before an account is open");
res = await ask(ann, { t: "bank_open" });
assert(res.ok && res.open && res.balance === 0, "opening an account at a teller");
res = await ask(ann, { t: "bank_deposit", a: 40 });
assert(res.ok && res.balance === 40 && ann.coins === 60 && res.coins === 60, "depositing $40 moves it from the purse to the account");
ann.blueprintBusy = true;
for (const t of ["bank_withdraw","bank_deposit"]) {
  res = await ask(ann, { t, a: 1 });
  assert(!res.ok && /house purchase/.test(res.why) && res.balance === 40 && res.coins === 60, t + " waits for the house receipt");
}
delete ann.blueprintBusy;
res = await ask(ann, { t: "bank_deposit", a: 1000 });
assert(!res.ok && ann.coins === 60 && res.balance === 40, "can't deposit more cash than you carry");
res = await ask(ann, { t: "bank_withdraw", a: 15 });
assert(res.ok && res.balance === 25 && ann.coins === 75, "withdrawing $15 puts it back into the purse");
res = await ask(ann, { t: "bank_withdraw", a: 26 });
assert(!res.ok && ann.coins === 75 && res.balance === 25, "can't withdraw more than the account holds");
res = await ask(ann, { t: "bank_withdraw", a: 0 });
assert(!res.ok, "amounts start at $1");

res = await ask(ann, { t: "bank_transfer", a: 5, to: "bob" });
assert(!res.ok && /Nobody/.test(res.why), "transfers need a recipient with an account");
await ask(bob, { t: "bank_open" });   // Bob stands far away
assert(!(await store.get("u-bob")).open, "opening refused away from the counter");
bob.state = { x: teller.x - 1, y: 0, z: teller.z };
res = await ask(bob, { t: "bank_open" });
assert(res.ok, "Bob opens an account");
res = await ask(ann, { t: "bank_transfer", a: 5, to: "BOB" });
assert(res.ok && res.balance === 20 && (await store.get("u-bob")).balance === 5, "sending $5 to Bob by username");
assert(notices.some((n) => n.u === "u-bob" && /\$5/.test(n.msg)) && sent.some((s) => s.ws === "bob" && s.m.t === "bank_state" && s.m.balance === 5), "Bob hears about it");
res = await ask(ann, { t: "bank_transfer", a: 3, to: "Bob Builder" });
assert(res.ok && res.balance === 17, "sending by display name");
res = await ask(ann, { t: "bank_transfer", a: 3, to: "ann" });
assert(!res.ok && /yourself/.test(res.why), "no transfers to yourself");
res = await ask(ann, { t: "bank_transfer", a: 999, to: "bob" });
assert(!res.ok && res.balance === 17, "no transfers past the balance");

// The ATM beside the teller works too, even with the teller knocked out.
world.npcs.set(teller.id, { down: true, x: teller.x, y: 0, z: teller.z, seenAt: Date.now() });
res = await ask(ann, { t: "bank_withdraw", a: 1 });
assert(!res.ok && /ATM/.test(res.why), "a knocked-out teller can't serve");
const atm = { b: teller.id + "/atm", x: teller.x + 1.6, y: 0, z: teller.z };
bank.handle(ann, { t: "bank_withdraw", r: 777, a: 2, ...atm });
await new Promise((ok) => setTimeout(ok, 30));
res = sent.find((s) => s.m.r === 777)?.m;
assert(res?.ok && res.balance === 15 && ann.coins === 77, "the ATM still pays out");
world.npcs.delete(teller.id);

bank.handle(ann, { t: "bank_open", r: 778, b: notTeller, x: 0, y: 0, z: 0 });
await new Promise((ok) => setTimeout(ok, 20));
assert(sent.find((s) => s.m.r === 778)?.m.ok === false, "a shopkeeper who isn't a teller isn't a bank");
const guest = { id: "g", user: "", guest: true, ws: "g", coins: 10, room: "w1", state: ann.state };
bank.handle(guest, { t: "bank_open", r: 779, b: teller.id, x: teller.x, y: 0, z: teller.z });
await new Promise((ok) => setTimeout(ok, 20));
assert(sent.find((s) => s.m.r === 779)?.m.ok === false, "guests can't open accounts");

// ---------------- Script nodes ----------------
assert(MORE_NODES.GiveCash && MORE_NODES.TakeCash && MORE_NODES.HasCash, "Give cash, Take cash and Has cash nodes are known");
assert(checkMoreNode("GiveCash", ["", "10"], { giveItems: [], propKinds: [] }) === null, "Give cash $10 is fine");
assert(checkMoreNode("TakeCash", ["", String(CASH_NODE_MAX + 1)], { giveItems: [], propKinds: [] }) !== null, "cash nodes have a limit");
assert(checkMoreNode("TakeCash", ["", "2.5"], { giveItems: [], propKinds: [] }) !== null, "whole dollars only");

if (!failed) console.log("bank: all checks passed");
