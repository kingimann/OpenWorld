// Local checks for content.js: import permissions, the download-before-join
// gate, download tokens and the HTTP route (with Range), and the placed_world
// snapshot leaving out preloaded bytes. Ends with a real server run: a game
// that preloads joins a server with no content straight away.
import http from "node:http";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import WebSocket from "ws";
import { createContent, payloadOf, idMatches } from "./content.js";
import { createPlaced } from "./placed.js";

const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); process.exit(1); } console.log("ok  ", msg); };
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);

// ---- A world in the real placed store (memory only) ----
const said = [];
const send = (ws, m) => said.push({ to: ws.who, ...m });
const placed = createPlaced({ secretCall: null, send, broadcast: () => {} });
const ws = (who) => ({ who, readyState: 1, OPEN: 1 });
const owner = { user: "own", name: "Olive", ws: ws("own") };
const ann = { user: "ann", name: "Ann", ws: ws("ann"), cv: 1 };
const ben = { user: "ben", name: "Ben", ws: ws("ben") };
const guest = { user: "g1", name: "Guest", ws: ws("g1"), guest: true };
const mod = { user: "mod", name: "Mo", ws: ws("mod"), role: "moderator" };
const world = { id: "abc123", name: "Olive's place", owner: "own", official: false, players: new Map([["o", owner]]), placedLoaded: true };
const servers = new Map([[world.id, world]]);
const finished = [];
const content = createContent({ servers, send, rank: (c) => (c.role === "moderator" ? 1 : 0), placed, finish: (c, w, m) => finished.push({ c, w, m }) });

// ---- Permissions ----
assert(content.mayImport(owner, world, "model") && content.mayImport(mod, world, "sound"), "the owner and staff may import");
assert(!content.mayImport(ann, world, "model") && !content.mayImport(guest, world, "texture"), "other players and guests may not, by default");
assert(!content.mayImport(owner, world, "script") && !content.mayImport(owner, world, "dll"), "there is no import kind for code");
content.handle({ ...ann, room: world.id }, { t: "content_perm", user: "ben", kind: "model", on: true });
assert(!content.mayImport(ben, world, "model"), "a non-admin can't hand out import rights");
world.players.set("a", ann);
content.handle({ ...owner, room: world.id }, { t: "content_perm", user: "ann", kind: "texture", on: true });
assert(content.mayImport(ann, world, "texture") && !content.mayImport(ann, world, "model"), "the admin allows one player one kind");
assert(said.filter((m) => m.t === "content_perms").length >= 2, "everyone in the server hears the new rights");
const ownView = said.filter((m) => m.t === "content_perms" && m.to === "own").at(-1);
const annView = said.filter((m) => m.t === "content_perms" && m.to === "ann").at(-1);
assert(ownView.admin && ownView.users.some((u) => u.user === "ann" && u.texture && u.name === "Ann"), "the admin sees who has which right");
assert(!annView.admin && annView.users.length === 0 && annView.mine.texture, "players see only their own rights");
content.handle({ ...owner, room: world.id }, { t: "content_everyone", kind: "sound", on: true });
assert(content.mayImport(ben, world, "sound") && !content.mayImport(guest, world, "sound"), "Everyone can import sounds (but never guests)");
content.handle({ ...owner, room: world.id }, { t: "content_perm", user: "ann", kind: "texture", on: false });
assert(!content.mayImport(ann, world, "texture") && !content.permsOf(world).users.ann, "taking the right away removes them");
const maker = { user: "maker", name: "Maker", ws: ws("maker") };
const made = { id: "zz", name: "Maker's", owner: "someone-else", official: false, players: new Map() };
assert(content.isAdmin(maker, Object.assign(made, { placedKey: "p:maker:maker's" })), "the player who made a server stays its admin after ownership moves");
const official = { id: "courtyard", name: "Courtyard", official: true, players: new Map() };
assert(!content.isAdmin(owner, official) && content.isAdmin(mod, official) && content.refusal(official, "model").includes("staff"), "official servers: staff only");

// ---- Manifest ----
const modelText = "m1" + Buffer.from("not really a model").toString("base64");
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), crypto.randomBytes(300)]);
const snd = crypto.randomBytes(500);
placed.put(world, { id: "d" + sha(Buffer.from(modelText, "ascii")), cat: "mdef", label: "Chair", data: modelText });
placed.put(world, { id: "i" + sha(png), cat: "tdef", label: "Brick", data: png.toString("base64") });
placed.put(world, { id: "s" + sha(snd), cat: "sdef", label: "Creak", data: snd.toString("base64") });
placed.put(world, { id: "t0000000a", cat: "script", label: "Door", data: "{}" });
const man = content.manifest(world);
assert(man.items.length === 3 && man.items.every((i) => ["model", "texture", "sound"].includes(i.kind)), "the manifest lists models, pictures and sounds, nothing else");
assert(man.bytes === modelText.length + png.length + snd.length, "it counts the real download size");
for (const cat of ["mdef", "tdef", "sdef"]) {
  const r = placed.list(world, cat)[0];
  assert(idMatches(r, payloadOf(r)), `a ${cat} id is the SHA-256 of its bytes`);
}

// ---- The gate ----
assert(content.hold({ ...ben }, world, {}) === false, "games that don't preload join as before");
said.length = 0;
assert(content.hold(ann, world, { o: 1 }) === true, "a preloading game is held at the door");
await new Promise((r) => setTimeout(r, 10));
const mf = said.find((m) => m.t === "content_manifest");
assert(mf && mf.items.length === 3 && mf.path === "/content/abc123/" && mf.token, "it gets the manifest, a path and a token");
assert(finished.length === 0, "and is not in the world yet");
content.handle(ann, { t: "content_ready", server: "other" });
assert(finished.length === 0, "ready for another server does nothing");
content.handle(ann, { t: "content_ready", server: world.id });
assert(finished.length === 1 && finished[0].m.o === 1 && ann.contentHave?.size === 3, "ready enters the world, remembering what it preloaded");
content.handle(ann, { t: "content_ready", server: world.id });
assert(finished.length === 1, "a second ready does nothing");
const empty = { id: "e1", name: "Empty", owner: "own", players: new Map(), placedLoaded: true };
servers.set(empty.id, empty);
content.hold(ann, empty, {});
await new Promise((r) => setTimeout(r, 10));
assert(finished.length === 2 && finished[1].w === empty && ann.contentHave === null, "a server with no content lets you straight in");
content.hold(ann, world, {});
content.handle(ann, { t: "content_cancel" });
content.handle(ann, { t: "content_ready", server: world.id });
assert(finished.length === 2, "a cancelled download never enters");

// ---- Snapshot leaves out preloaded bytes ----
said.length = 0;
ann.contentHave = new Set(man.items.map((i) => i.id));
placed.snapshot(ann, world);
const snap = said.find((m) => m.t === "placed_world");
assert(snap.items.filter((r) => ["mdef", "tdef", "sdef"].includes(r.cat)).every((r) => r.data === ""), "placed_world sends preloaded content without its bytes");
assert(snap.items.find((r) => r.cat === "script").data === "{}", "other objects keep their data");
assert(placed.list(world, "mdef")[0].data === modelText, "the store itself is untouched");

// ---- HTTP downloads ----
const srv = http.createServer((req, res) => { if (!content.route(req, res)) { res.writeHead(418); res.end(); } });
await new Promise((r) => srv.listen(0, r));
const port = srv.address().port;
const get = (path, headers = {}) => new Promise((resolve) => http.get({ port, path, headers }, (res) => {
  const parts = []; res.on("data", (d) => parts.push(d)); res.on("end", () => resolve({ code: res.statusCode, body: Buffer.concat(parts), headers: res.headers }));
}));
const pngId = "i" + sha(png);
let r = await get(`${mf.path}${pngId}?t=${encodeURIComponent(mf.token)}`);
assert(r.code === 200 && r.body.equals(png) && r.headers["x-content-kind"] === "texture", "a picture downloads as its raw bytes");
r = await get(`${mf.path}d${sha(Buffer.from(modelText, "ascii"))}?t=${encodeURIComponent(mf.token)}`);
assert(r.code === 200 && r.body.toString("ascii") === modelText, "a model downloads as its text");
r = await get(`${mf.path}${pngId}?t=${encodeURIComponent(mf.token)}`, { range: "bytes=100-" });
assert(r.code === 206 && r.body.equals(png.subarray(100)) && r.headers["content-range"] === `bytes 100-${png.length - 1}/${png.length}`, "Range resumes a cut download");
r = await get(`${mf.path}${pngId}`);
assert(r.code === 403, "no token, no download");
r = await get(`/content/e1/${pngId}?t=${encodeURIComponent(mf.token)}`);
assert(r.code === 403, "a token only works for its own server");
r = await get(`${mf.path}${pngId}?t=${encodeURIComponent(mf.token.replace(/.$/, (ch) => (ch === "A" ? "B" : "A")))}`);
assert(r.code === 403, "a forged token is refused");
r = await get(`${mf.path}t0000000a?t=${encodeURIComponent(mf.token)}`);
assert(r.code === 404, "only content can be downloaded, not other objects");
r = await get(`${mf.path}..%2Fserver.js?t=${encodeURIComponent(mf.token)}`);
assert(r.code === 404, "paths outside the store are not found");
srv.close();

// ---- A real server: preload with nothing to download ----
const PORT = 18000 + Math.floor(Math.random() * 1000);
const proc = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(PORT), ALLOW_GUESTS: "1", SUPABASE_URL: "", SUPABASE_KEY: "" }, stdio: "ignore" });
await new Promise((r) => setTimeout(r, 700));
function client(hello) {
  const sock = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const inbox = [];
  sock.on("open", () => sock.send(JSON.stringify(hello)));
  sock.on("message", (d) => inbox.push(JSON.parse(d.toString())));
  const wait = async (t, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { const i = inbox.findIndex((m) => m.t === t); if (i >= 0) return inbox.splice(i, 1)[0]; await new Promise((r) => setTimeout(r, 20)); } return null; };
  return { sock, inbox, wait, say: (m) => sock.send(JSON.stringify(m)) };
}
try {
  const g = client({ t: "hello", token: "guest:Preloader", cv: 1 });
  assert(await g.wait("lobby"), "a preloading game signs in");
  g.say({ t: "join", server: "courtyard" });
  const w = await g.wait("welcome");
  assert(w && w.server?.id === "courtyard", "with no content on the server it enters straight away");
  const perms = await g.wait("content_perms");
  assert(perms && perms.admin === false && perms.mine.model === false, "and is told it may not import there");
  g.sock.close();
} finally { proc.kill(); }
console.log("content.js checks passed");
process.exit(0);
