// Local checks for faces: a player's saved look is cleaned, relayed to the
// world, sent to whoever enters later, and junk is refused.
import { spawn } from "node:child_process";
import WebSocket from "ws";

const PORT = 23000 + Math.floor(Math.random() * 1000);
const proc = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: String(PORT), ALLOW_GUESTS: "1", SUPABASE_URL: "http://127.0.0.1:9", SUPABASE_KEY: "k" }, stdio: ["ignore", "pipe", "inherit"] });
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
  const none = async (pred, ms = 400) => { try { await next(pred, ms); return false; } catch { return true; } };
  const say = (m) => ws.send(JSON.stringify(m));
  return { ws, next, none, say };
}
const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); proc.kill("SIGKILL"); process.exit(1); } console.log("ok  ", msg); };
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
const guest = async (name) => { const c = client({ t: "hello", token: "guest:" + name, v: 2 }); c.lobby = await c.next((m) => m.t === "lobby"); return c; };


const look = (extra = {}) => JSON.stringify({ version: 1, faceWidth: 0.4, noseWidth: -2, lidLeft: 0.25, evil: "x".repeat(10),
                                              expression: { autoBlink: true, smile: 0.5, anger: 9 }, ...extra });

const ann = await guest("Ann");
const ben = await guest("Ben");
ann.say({ t: "create", name: "Faces", access: "public" });
const aw = await ann.next((m) => m.t === "welcome");
ann.say({ t: "face", look: look() });
await pause(100);
ben.say({ t: "join", server: aw.server.id });
await ben.next((m) => m.t === "welcome");
const got = await ben.next((m) => m.t === "face");
const seen = JSON.parse(got.look);
assert(got.id === aw.id && got.netId === aw.yourNetId, "a newcomer gets the faces of the players already there");
assert(seen.faceWidth === 0.4 && seen.noseWidth === -1 && seen.expression.anger === 1 && seen.expression.smile === 0.5, "values are clamped to -1..1");
assert(!("evil" in seen) && seen.version === 1 && seen.expression.autoBlink === true, "only known fields are relayed");

await pause(600);
ann.say({ t: "face", look: look({ faceWidth: -0.3 }) });
const changed = await ben.next((m) => m.t === "face");
assert(JSON.parse(changed.look).faceWidth === -0.3, "a changed look is relayed to the world");
assert(await ann.none((m) => m.t === "face"), "the sender does not get their own face back");

await pause(600);
ann.say({ t: "face", look: "{not json" });
ann.say({ t: "face", look: JSON.stringify({ version: 2, expression: {} }) });
ann.say({ t: "face", look: "x".repeat(9000) });
assert(await ben.none((m) => m.t === "face"), "junk, wrong versions and oversize looks are refused");

ann.say({ t: "face", look: look({ faceWidth: 0.1 }) });
ann.say({ t: "face", look: look({ faceWidth: 0.2 }) });
const first = await ben.next((m) => m.t === "face");
assert(JSON.parse(first.look).faceWidth === 0.1 && await ben.none((m) => m.t === "face"), "a burst of looks is limited to two a second");

console.log("all face checks passed");
proc.kill();
process.exit(0);
