// Local checks for hub.js (community creations): payload checks, sign-in and
// rank rules, rate limits and every route, against an in-memory stand-in for
// the Supabase functions in Supabase/community.sql. Ends with one run of
// server.js to see the routes are wired (without Supabase they answer 503).
import http from "node:http";
import { spawn } from "node:child_process";
import { createHub, checkPayload, cleanTags, HUB_LIMITS } from "./hub.js";

const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); process.exit(1); } console.log("ok  ", msg); };

// A model made in the game (same fixture as test-models.js would accept).
const MODEL = "m1" + Buffer.from([1, 1, 0x41, 1, 200, 200, 200, 60, 0, 0, 1, 0, 0, 3, 0, 1, 0,
  0, 0, 0, 0, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 8, 3, 0, 0, 1, 0, 2, 0, 0]).toString("base64");
const doc = (kind, data, name = "Thing") => JSON.stringify({ v: 1, kind, name, data });
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";

// ---------------- Payload checks ----------------
assert(!checkPayload("model", doc("model", MODEL)).error, "a game model passes");
assert(checkPayload("model", doc("model", "hello")).error, "a broken model is refused");
assert(checkPayload("model", doc("ui", MODEL)).error, "the kind inside must match");
assert(checkPayload("ufo", doc("ufo", "x")).error, "unknown kinds are refused");
assert(/512 KB/.test(checkPayload("prefab", doc("prefab", "x".repeat(HUB_LIMITS.payload))).error), "oversized creations are refused");
assert(!checkPayload("prefab", doc("prefab", { parts: [] })).error, "prefabs from the Project window pass as they are");
assert(!checkPayload("ui", doc("ui", JSON.stringify({ elements: [{ kind: "Text" }] }))).error, "a UI screen passes");
const item = (x) => ({ cat: "script", kind: "Block", label: "", data: "{}", x, y: 0, z: 0, rx: 0, ry: 0, rz: 0, sx: 1, sy: 1, sz: 1 });
assert(!checkPayload("area", doc("area", { items: [item(3)] })).error, "a small area passes");
assert(!checkPayload("area", doc("area", { items: [{ ...item(3), sy: 1000 }] })).error, "large objects survive area sharing");
assert(checkPayload("area", doc("area", { items: [{ ...item(3), sy: 1001 }] })).error, "area object scales above 1000 are refused");
assert(/within 256/.test(checkPayload("area", doc("area", { items: [item(900)] })).error), "area objects far from the centre are refused");
assert(/objects/.test(checkPayload("area", doc("area", { items: Array(401).fill(item(0)) })).error), "areas with too many objects are refused");
assert(checkPayload("area", doc("area", { items: [{ ...item(0), cat: "npc" }] })).error, "unknown object kinds are refused");
assert(!checkPayload("area", doc("area", { items: [{ cat: "build", kind: "Wall", label: "Wall", data: "", x: 3, y: 0, z: 0, ry: 90 }] })).error, "base pieces travel in areas");
const t = checkPayload("template", doc("template", { items: [item(900)], max: 500, pvp: true, mode: "Race" }));
assert(!t.error && t.meta.max === 64 && t.meta.pvp && t.meta.mode === "Race", "templates keep their settings, clamped");
assert(JSON.stringify(cleanTags(["Castle", "castle", "x", "Big Map!", "a1", "b2", "c3", "d4", "e5"])) === '["castle","bigmap","a1","b2","c3","d4"]', "tags are cleaned");

// ---------------- In-memory Supabase ----------------
const db = { creations: new Map(), likes: new Set(), downloads: new Set(), reports: [] };
const ranks = { owner: 3, admin: 2, moderator: 1 };
const users = { tokA: { id: "u-a", name: "Ava", role: "player" }, tokB: { id: "u-b", name: "Ben", role: "player" },
                tokM: { id: "u-m", name: "Mo", role: "moderator" }, tokD: { id: "u-d", name: "Dee", role: "admin" },
                tokG: { id: "guest-1", name: "Guest1", role: "player", guest: true } };
const roleOf = (id) => Object.values(users).find((u) => u.id === id)?.role;
const fail = (msg) => { const e = new Error("rpc"); e.friendly = msg; throw e; };
let n = 0;
async function rpc(fn, b) {
  const c = db.creations.get(b.p_id);
  switch (fn) {
    case "hub_publish": {
      if (b.p_replace) { const o = db.creations.get(b.p_replace); if (!o || o.owner !== b.p_user) fail("That creation isn't yours, or it was removed."); Object.assign(o, { title: b.p_title, payload: b.p_payload, version: o.version + 1 }); return o.id; }
      const id = "c" + String(++n).padStart(12, "0");
      db.creations.set(id, { id, owner: b.p_user, owner_name: b.p_name, kind: b.p_kind, title: b.p_title, description: b.p_description, tags: b.p_tags,
                             payload: b.p_payload, thumb: b.p_thumb, meta: b.p_meta, likes: 0, downloads: 0, reports: 0, version: 1, state: "live",
                             created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
      return id;
    }
    case "hub_list": {
      let rows = [...db.creations.values()].filter((x) => b.p_scope === "mine" ? x.owner === b.p_user : b.p_scope === "hidden" ? x.state === "hidden" : x.state === "live");
      if (b.p_kind) rows = rows.filter((x) => x.kind === b.p_kind);
      if (b.p_query) rows = rows.filter((x) => x.title.toLowerCase().includes(b.p_query.toLowerCase()) || x.tags.includes(b.p_query.toLowerCase()));
      return rows.map((x) => ({ ...x, has_thumb: !!x.thumb, liked: db.likes.has(x.id + b.p_user), total: rows.length }));
    }
    case "hub_get":
      if (!c || (c.state !== "live" && c.owner !== b.p_user && !(ranks[roleOf(b.p_user)] >= 1))) return [];
      if (b.p_user && c.owner !== b.p_user && !db.downloads.has(c.id + b.p_user)) { db.downloads.add(c.id + b.p_user); c.downloads++; }
      return [c];
    case "hub_thumb": return c?.state === "live" ? c.thumb : null;
    case "hub_like":
      if (b.p_on && !db.likes.has(c.id + b.p_user)) { db.likes.add(c.id + b.p_user); c.likes++; }
      if (!b.p_on && db.likes.delete(c.id + b.p_user)) c.likes--;
      return c.likes;
    case "hub_report":
      if (c.owner === b.p_user) fail("You can't report your own creation.");
      if (db.reports.some((r) => r.id === c.id && r.by === b.p_user)) return "already";
      db.reports.push({ id: c.id, by: b.p_user, reason: b.p_reason });
      c.reports++;
      return "sent";
    case "hub_reports": return [...db.creations.values()].filter((x) => x.reports).map((x) => ({ id: x.id, title: x.title, kind: x.kind, owner_name: x.owner_name, state: x.state, open_reports: x.reports, reasons: "spam" }));
    case "hub_moderate":
      if (b.p_action === "hide") c.state = "hidden";
      if (b.p_action === "show") { c.state = "live"; c.reports = 0; }
      if (b.p_action === "remove") c.state = "removed";
      return b.p_action;
    case "hub_delete": if (c?.owner === b.p_user) { db.creations.delete(c.id); return true; } return false;
  }
  throw new Error("unknown rpc " + fn);
}

const hub = createHub({ rpc, verify: async (tok) => users[tok] || null });
const server = http.createServer((req, res) => { if (!hub.route(req, res)) { res.writeHead(404); res.end(); } });
await new Promise((ok) => server.listen(0, ok));
const base = `http://127.0.0.1:${server.address().port}`;
async function ask(path, { token, body, method } = {}) {
  const r = await fetch(base + path, { method: method || (body ? "POST" : "GET"), body: body ? JSON.stringify(body) : undefined,
                                       headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) } });
  const type = r.headers.get("content-type") || "";
  return { status: r.status, body: type.includes("json") ? await r.json() : Buffer.from(await r.arrayBuffer()) };
}

const pub = (token, extra = {}) => ask("/hub/publish", { token, body: { kind: "model", title: "Oak chair", description: "A chair.\nSits one.", tags: ["Furniture", "wood"],
                                                                        payload: doc("model", MODEL, "Oak chair"), thumb: PNG, ...extra } });
let r = await pub(null);
assert(r.status === 401, "publishing needs a sign-in");
r = await pub("tokG");
assert(r.status === 401, "guests can't publish");
r = await pub("tokA", { title: "<b>" });
assert(r.status === 400 && /title/.test(r.body.error), "titles are checked (rich text stripped)");
r = await pub("tokA", { thumb: "not a png" });
assert(r.status === 400 && /PNG/.test(r.body.error), "pictures must be PNGs");
r = await pub("tokA");
assert(r.status === 200 && /^c\d{12}$/.test(r.body.id), "a signed-in player publishes a model");
const chair = r.body.id;
assert(db.creations.get(chair).meta.faces >= 1 && JSON.stringify(db.creations.get(chair).tags) === '["furniture","wood"]', "the server stores checked metadata and tags");
r = await pub("tokA", { title: "Second" });
assert(r.status === 429, "one publish every few seconds per player");
r = await pub("tokB", { kind: "area", title: "Tiny fort", payload: doc("area", { items: [item(1), item(-1)] }) });
assert(r.status === 200, "areas publish");
const fort = r.body.id;

r = await ask("/hub/list");
assert(r.status === 200 && r.body.total === 2 && r.body.items.every((x) => !("payload" in x)), "anyone can browse; the list has no payloads");
r = await ask("/hub/list?kind=area");
assert(r.body.items.length === 1 && r.body.items[0].id === fort, "filter by kind");
r = await ask("/hub/list?q=chair");
assert(r.body.items.length === 1 && r.body.items[0].title === "Oak chair", "search by title");
r = await ask("/hub/list?scope=mine");
assert(r.status === 401, "'mine' needs a sign-in");
r = await ask("/hub/list?scope=hidden", { token: "tokA" });
assert(r.status === 403, "only staff list hidden creations");

r = await ask(`/hub/thumb/${chair}`);
assert(r.status === 200 && r.body[0] === 0x89, "thumbnails come back as PNG bytes");
r = await ask(`/hub/get/${chair}`, { token: "tokB" });
assert(r.status === 200 && JSON.parse(r.body.payload).kind === "model" && r.body.downloads === 1, "import counts a download");
r = await ask(`/hub/get/${chair}`, { token: "tokB" });
assert(r.body.downloads === 1, "a player's download counts once");
r = await ask(`/hub/get/${chair}`);
assert(r.status === 200, "guests can import");
r = await ask("/hub/get/../../etc");
assert(r.status === 404, "bad ids are refused");

r = await ask("/hub/like", { token: "tokB", body: { id: chair, on: true } });
assert(r.status === 200 && r.body.result === 1, "likes count");
r = await ask("/hub/list", { token: "tokB" });
assert(r.body.items.find((x) => x.id === chair).liked, "the list shows what you liked");
r = await ask("/hub/like", { token: "tokG", body: { id: chair } });
assert(r.status === 401, "guests can't like");

r = await ask("/hub/report", { token: "tokA", body: { id: chair, reason: "spam" } });
assert(r.status === 400 && /own/.test(r.body.error), "SQL's own message reaches the player");
r = await ask("/hub/report", { token: "tokB", body: { id: chair, reason: "nonsense", detail: "copied" } });
assert(r.status === 200 && db.reports[0].reason === "other", "reports are filed (unknown reasons become 'other')");

r = await ask("/hub/reports", { token: "tokB" });
assert(r.status === 403, "players can't see reports");
r = await ask("/hub/reports", { token: "tokM" });
assert(r.status === 200 && r.body.items[0].id === chair, "staff see reported creations");
r = await ask("/hub/moderate", { token: "tokB", body: { id: chair, action: "hide" } });
assert(r.status === 400 && /staff/.test(r.body.error), "players can't moderate");
r = await ask("/hub/moderate", { token: "tokM", body: { id: chair, action: "remove" } });
assert(r.status === 400 && /admins/.test(r.body.error), "moderators can't remove for good");
r = await ask("/hub/moderate", { token: "tokM", body: { id: chair, action: "hide", note: "checking" } });
assert(r.status === 200 && db.creations.get(chair).state === "hidden", "moderators hide creations");
r = await ask("/hub/list");
assert(r.body.items.every((x) => x.id !== chair), "hidden creations leave the list");
r = await ask(`/hub/get/${chair}`, { token: "tokB" });
assert(r.status === 404, "hidden creations can't be imported by others");
r = await ask(`/hub/get/${chair}`, { token: "tokA" });
assert(r.status === 200, "the owner can still open a hidden creation");
r = await ask("/hub/list?scope=hidden", { token: "tokM" });
assert(r.body.items.length === 1, "staff list hidden creations");
r = await ask("/hub/moderate", { token: "tokD", body: { id: chair, action: "show" } });
assert(r.status === 200 && db.creations.get(chair).state === "live" && db.creations.get(chair).reports === 0, "admins restore creations");

r = await ask("/hub/delete", { token: "tokA", body: { id: fort } });
assert(r.status === 200 && r.body.result === false && db.creations.has(fort), "you can't delete someone else's creation");
r = await ask("/hub/delete", { token: "tokB", body: { id: fort } });
assert(r.body.result === true && !db.creations.has(fort), "you can delete your own");

const big = await fetch(base + "/hub/publish", { method: "POST", headers: { authorization: "Bearer tokD", "content-type": "application/json" },
                                                 body: JSON.stringify({ kind: "prefab", title: "Huge", payload: "x".repeat(HUB_LIMITS.body + 10) }) }).catch(() => null);
assert(!big || big.status === 413, "oversized requests are cut off");
server.close();

// ---------------- server.js wiring ----------------
const port = 20000 + Math.floor(Math.random() * 20000);
const child = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(port), ALLOW_GUESTS: "1", SUPABASE_URL: "", SUPABASE_KEY: "", SUPABASE_SECRET: "", MASTER_URL: "" }, stdio: "pipe" });
let up = false;
for (let i = 0; i < 150 && !up; i++) {
  await new Promise((ok) => setTimeout(ok, 100));
  up = await fetch(`http://127.0.0.1:${port}/health`).then((x) => x.ok, () => false);
}
assert(up, "server.js starts");
const s = await fetch(`http://127.0.0.1:${port}/hub/list`);
assert(s.status === 503 && /set up/.test((await s.json()).error), "server.js serves /hub/ (503 without Supabase)");
child.kill();
console.log("hub: all checks passed");
process.exit(0);
