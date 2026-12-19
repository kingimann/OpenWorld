// Checks for odhash.js: the same hashes as the game (vectors shared with
// Assets/ODHash/Tests/Editor/ODHashTests.cs), normalization, the registry, the
// hello content check and item validation, then a real server with a fixture
// registry: unknown and forbidden ids are refused, aliases resolve, outgoing
// items carry the canonical hash, too-old content is sent to the updater.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import * as od from "./odhash.js";

const procs = [];
const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); for (const p of procs) p.kill("SIGKILL"); process.exit(1); } console.log("ok  ", msg); };

// ---- Hashing: identical to ODHash.cs ----
const vectors = [
  ["", "ef46db3751d8e999"],
  ["a", "d24ec4f1a98c6e5b"],
  ["abc", "44bc2cf5ad770999"],
  ["item/water_flask", "b232824e0dcf672b"],
  ["0123456789abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ!", "59958a6b5f12dbc1"],
  ["caf\u00e9/\u00fcber", "7a2dabeb9352617d"],
];
assert(vectors.every(([t, h]) => od.xxh64(Buffer.from(t, "utf8")).toString(16).padStart(16, "0") === h), "xxHash64 matches the reference vectors (same as the game)");
const norm = [
  ["Item/Water Flask", "item/water_flask"], ["  ITEM\\\\water   flask/ ", "item/water_flask"], ["/item//water_flask/", "item/water_flask"],
  ["a / b", "a/b"], ["tab\there", "tab_here"], ["ctrl\u0001char", "ctrlchar"], ["Caf\u00c9", "caf\u00c9"], ["   ", ""],
];
assert(norm.every(([i, o]) => od.normalize(i) === o), "names normalize like ODHash.Normalize");
assert(od.generate("Item/Water Flask") === "b232824e0dcf672b" && od.generate("") === "", "generate gives the game's ids");

// ---- A fixture registry like the one Unity writes (Server/odregistry.json) ----
const F = od.FLAGS;
const items = ["item/water_flask", "item/apple", "item/herb_sprig", "item/firewood", "item/river_stone", "item/bandage", "item/brass_lantern", "item/compass",
  "item/twine", "item/wooden_torch", "clothing/work_shirt", "clothing/cargo_trousers", "clothing/field_vest", "accessory/canvas_satchel", "accessory/hiking_pack"];
const fixture = {
  format: 1, contentVersion: 5, minCompatible: 3, hash: "00000000000000aa",
  entries: [
    ...items.map((name, i) => ({ id: od.generate(name), name, category: "Item", flags: F.Networked | F.ClientPlaceable | F.Spawnable | F.Code, legacy: i + 1 })),
    { id: od.generate("weapon/field_hatchet"), name: "weapon/field_hatchet", category: "Weapon", flags: F.Networked | F.Code, legacy: 16 },
  ],
  aliases: [
    { id: od.generate("item/red_apple"), name: "item/red_apple", target: od.generate("item/apple") },
    ...items.map((name, i) => ({ id: od.generate("legacy:item:" + (i + 1)), name: "legacy:item:" + (i + 1), target: od.generate(name) })),
  ],
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "odhash-"));
const file = path.join(dir, "odregistry.json");
fs.writeFileSync(file, JSON.stringify(fixture));
const reg = od.loadRegistry(file);
od.useRegistry(reg);
assert(reg.entries.size === 16 && reg.aliases.size === 16, "the registry loads entries and aliases");
assert(od.resolve(od.generate("item/red_apple")).name === "item/apple", "an alias (old name) resolves to the current entry");
assert(od.resolve(od.generate("legacy:item:3")).legacy === 3, "old integer ids resolve through their legacy alias");
assert(od.resolve("nothex") === null && od.resolve(od.generate("vehicle/nope")) === null, "malformed and unknown ids resolve to nothing");

// ---- Hello content check ----
assert(od.checkHello({ reg: "00000000000000aa", rc: 1 }).compat === "same", "same registry hash: same");
assert(od.checkHello({ reg: "1111111111111111", rc: 4 }).compat === "compatible", "other registry at or above the minimum: allowed");
assert(od.checkHello({ reg: "1111111111111111", rc: 2 }).outdated, "below the minimum content version: must update");
assert(od.checkHello({}).outdated, "a game without ODHash is outdated once the server needs content");
od.useRegistry(null);
assert(!od.checkHello({}).outdated && od.itemId({ id: 4 }) === 4, "with no registry the server behaves as before");
assert(od.itemId({ id: 4, h: "00000000000000ff" }) === 4, "with no registry a hash is ignored and the old id decides");
od.useRegistry(reg);

// ---- Item validation ----
const apple = od.generate("item/apple");
assert(od.itemId({ h: apple }) === 2, "a known placeable hash gives its item id");
assert(od.itemId({ h: od.generate("item/red_apple") }) === 2, "an old name's hash still works");
assert(od.itemId({ h: apple, id: 2 }) === 2, "hash and matching old id agree");
assert(od.itemId({ h: apple, id: 3 }) === 0, "hash and a different old id are refused");
assert(od.itemId({ h: od.generate("weapon/field_hatchet") }) === 0, "networked but not client-placeable (the hatchet) is refused");
assert(od.itemId({ h: od.generate("vehicle/tank") }) === 0 && od.itemId({ h: "zz" }) === 0, "unknown or malformed hashes are refused");
assert(od.itemId({ id: 5 }) === 5 && od.itemId({ id: 16 }) === 0 && od.itemId({ id: 99 }) === 0, "old games' integer ids are still checked");
assert(od.wireOf(2) === apple && od.wireOf(42) === "", "outgoing items get the canonical hash");
assert(od.savedItem(od.generate("weapon/field_hatchet")) === 16 && od.savedItem("ffffffffffffffff") === 0, "saves accept any networked item, nothing unknown");

// ---- A real server with the fixture ----
const PORT = 23000 + Math.floor(Math.random() * 1000);
const proc = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(PORT), ALLOW_GUESTS: "1", ODHASH_REGISTRY: file, SUPABASE_URL: "http://127.0.0.1:9", SUPABASE_KEY: "k" },
                                                    stdio: ["ignore", "pipe", "inherit"] });
procs.push(proc);
await new Promise((ok) => proc.stdout.on("data", (d) => { if (String(d).includes("Listening")) ok(); }));

function client(first) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const inbox = [], waiters = [];
  ws.on("message", (d) => { const m = JSON.parse(d); const w = waiters.findIndex((x) => x.pred(m)); if (w >= 0) waiters.splice(w, 1)[0].ok(m); else inbox.push(m); });
  ws.on("open", () => ws.send(JSON.stringify(first)));
  const next = (pred, ms = 3000) => new Promise((ok, no) => {
    const i = inbox.findIndex(pred); if (i >= 0) return ok(inbox.splice(i, 1)[0]);
    const w = { pred, ok }; waiters.push(w);
    setTimeout(() => { const at = waiters.indexOf(w); if (at >= 0) { waiters.splice(at, 1); no(new Error("timeout")); } }, ms);
  });
  const none = async (pred, ms = 400) => { try { await next(pred, ms); return false; } catch { return true; } };
  return { ws, next, none, say: (m) => ws.send(JSON.stringify(m)) };
}

const old = client({ t: "hello", token: "guest:Olds", v: 2, rc: 1, reg: "1234567890abcdef" });
const err = await old.next((m) => m.t === "error");
assert(err.update === true && /content version/.test(err.msg), "a game with too-old content is sent to the updater");

const amy = client({ t: "hello", token: "guest:Amy", v: 2, rc: 5, reg: "00000000000000aa" });
await amy.next((m) => m.t === "lobby");
amy.say({ t: "create", name: "Hash test", access: "private", password: "" });
const den = await amy.next((m) => m.t === "welcome");
const at = den.spawn || { x: 0, y: 0, z: 0 };
const drop = (extra) => amy.say({ t: "drop", a: 1, x: at.x + 0.5, y: at.y, z: at.z, ...extra });

drop({ ref: 1, h: apple });
const got = await amy.next((m) => m.t === "item" && m.ref === 1);
assert(got.item.id === 2 && got.item.h === apple, "an item dropped by hash comes back with its hash and old id");
drop({ ref: 2, h: od.generate("item/red_apple") });
const viaAlias = await amy.next((m) => m.t === "item" && m.ref === 2);
assert(viaAlias.item.h === apple, "an alias is answered with the canonical hash");
drop({ ref: 3, id: 4 });
const legacy = await amy.next((m) => m.t === "item" && m.ref === 3);
assert(legacy.item.h === od.generate("item/firewood"), "an old game's integer drop gains the hash for newer games");
drop({ ref: 4, h: od.generate("vehicle/tank") });
assert(await amy.none((m) => m.t === "item" && m.ref === 4), "an unknown hash is refused");
drop({ ref: 5, h: od.generate("weapon/field_hatchet") });
assert(await amy.none((m) => m.t === "item" && m.ref === 5), "a hash clients may not place is refused");
drop({ ref: 6, h: apple, id: 9 });
assert(await amy.none((m) => m.t === "item" && m.ref === 6), "a hash that contradicts its old id is refused");

const health = await (await fetch(`http://127.0.0.1:${PORT}/health`)).json();
assert(health.content?.contentVersion === 5 && health.content?.minCompatible === 3, "/health reports the content version");

for (const p of procs) p.kill("SIGKILL");
fs.rmSync(dir, { recursive: true, force: true });
console.log("odhash: all checks passed");
process.exit(0);
