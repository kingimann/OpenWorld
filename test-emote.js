// Local checks for emotes: an emote is relayed to the world, a looping one
// is sent to whoever enters later, and junk and bursts are refused.
import { spawn } from "node:child_process";
import WebSocket from "ws";

const PORT = 24000 + Math.floor(Math.random() * 1000);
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


const ann = await guest("Ann");
const ben = await guest("Ben");
ann.say({ t: "create", name: "Emotes", access: "public" });
const aw = await ann.next((m) => m.t === "welcome");
ben.say({ t: "join", server: aw.server.id });
await ben.next((m) => m.t === "welcome");

ann.say({ t: "emote", e: "cheer" });
const cheer = await ben.next((m) => m.t === "emote");
assert(cheer.e === "cheer" && cheer.id === aw.id && cheer.netId === aw.yourNetId, "an emote is relayed to the world");
assert(await ann.none((m) => m.t === "emote"), "the sender does not get their own emote back");

await pause(250);
ann.say({ t: "emote", e: "Dance!" });
ann.say({ t: "emote", e: "x".repeat(40) });
ann.say({ t: "emote", e: 7 });
assert(await ben.none((m) => m.t === "emote"), "ids that are not short lowercase words are refused");

await pause(250);
ann.say({ t: "emote", e: "dance", l: true });
assert((await ben.next((m) => m.t === "emote")).e === "dance", "a looping emote is relayed");
ann.say({ t: "emote", e: "sit", l: true });
assert(await ben.none((m) => m.t === "emote", 150), "a burst is limited to one every 200 ms");

const cal = await guest("Cal");
cal.say({ t: "join", server: aw.server.id });
await cal.next((m) => m.t === "welcome");
const late = await cal.next((m) => m.t === "emote");
assert(late.e === "dance" && late.id === aw.id, "a newcomer sees a looping emote already playing");

await pause(250);
ann.say({ t: "emote", e: "" });
assert((await ben.next((m) => m.t === "emote")).e === "", "stopping is relayed");
const dan = await guest("Dan");
dan.say({ t: "join", server: aw.server.id });
await dan.next((m) => m.t === "welcome");
assert(await dan.none((m) => m.t === "emote"), "a stopped emote is not sent to newcomers");

await pause(250);
ann.say({ t: "emote", e: "clap", l: false });
await ben.next((m) => m.t === "emote");
const eve = await guest("Eve");
eve.say({ t: "join", server: aw.server.id });
await eve.next((m) => m.t === "welcome");
assert(await eve.none((m) => m.t === "emote"), "one-shot emotes are not kept");

const lobbyOnly = await guest("Fay");
lobbyOnly.say({ t: "emote", e: "wave" });
assert(await ben.none((m) => m.t === "emote"), "players in the lobby can't emote into a world");

console.log("all emote checks passed");
proc.kill();
process.exit(0);
