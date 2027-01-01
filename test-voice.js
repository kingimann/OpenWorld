// Local checks for voice.js: binary voice frames reach players in range in the
// same server (with the speaker's netId), not players out of range, not
// staff-muted speakers, and not faster than real time.
import { spawn } from "node:child_process";
import http from "node:http";
import WebSocket from "ws";

// ---- Stand-in Supabase: a moderator and three players carrying radios ----
const mock = http.createServer(async (req, res) => {
  const reply = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  for await (const _ of req);
  const auth = (req.headers.authorization || "").replace("Bearer ", "");
  if (["radio-Ann","radio-Ben","radio-Cal"].includes(auth)) {
    const name=auth.slice(6);
    const id="00000000-0000-4000-8000-00000000000"+(name==="Ann"?1:name==="Ben"?2:3);
    if(req.url==="/auth/v1/user")return reply(200,{id,email:name+"@test.invalid",user_metadata:{username:name}});
    if(req.url.startsWith("/rest/v1/profiles"))return reply(200,[{username:name,display_name:name,role:"player"}]);
    if(req.url==="/rest/v1/rpc/load_player_state")return reply(200,{ids:[651],amounts:[1]});
    return reply(200,[]);
  }
  if (auth !== "tok-mo") return reply(401, { msg: "bad token" });
  if (req.url === "/auth/v1/user") return reply(200, { id: "00000000-0000-0000-0000-0000000000b2", email: "mo@x.com", user_metadata: { username: "mo" } });
  if (req.url.startsWith("/rest/v1/profiles")) return reply(200, [{ username: "mo", display_name: "Mo", role: "moderator" }]);
  if (req.url === "/rest/v1/rpc/my_ban" || req.url === "/rest/v1/rpc/friend_ids" || req.url === "/rest/v1/rpc/blocked_ids") return reply(200, []);
  if (req.url === "/rest/v1/rpc/load_player_state") return reply(200, null);
  reply(200, null);
});
await new Promise((ok) => mock.listen(0, "127.0.0.1", ok));
const SUPA = `http://127.0.0.1:${mock.address().port}`;

const RANGE = 20;
const PORT = 23000 + Math.floor(Math.random() * 1000);
const proc = spawn(process.execPath, ["server.js"], {
  env: { ...process.env, PORT: String(PORT), ALLOW_GUESTS: "1", SUPABASE_URL: SUPA, SUPABASE_KEY: "k",
         VOICE_RANGE: String(RANGE), SPAWN_POINTS: "0,0,0,0;100,0,0,0", OFFICIAL_SERVERS: "Courtyard" },
  stdio: ["ignore", "pipe", "inherit"] });
await new Promise((ok) => proc.stdout.on("data", (d) => { if (String(d).includes("Listening")) ok(); }));

const assert = (c, msg) => { if (!c) { console.error("FAIL", msg); proc.kill("SIGKILL"); process.exit(1); } console.log("ok  ", msg); };
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));

function client(token) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const inbox = [], voice = [];
  ws.on("message", (d, binary) => { if (binary) voice.push(Buffer.from(d)); else inbox.push(JSON.parse(d)); });
  ws.on("open", () => ws.send(JSON.stringify({ t: "hello", token, v: 2 })));
  const next = async (pred, ms = 3000) => {
    for (const end = Date.now() + ms; Date.now() < end; await pause(20)) {
      const i = inbox.findIndex(pred);
      if (i >= 0) return inbox.splice(i, 1)[0];
    }
    throw new Error("timeout waiting");
  };
  return { ws, inbox, voice, next, say: (m) => ws.send(JSON.stringify(m)) };
}

// One 40 ms frame: [1][seq u16][flags][ADPCM header 3 bytes + 320 bytes].
function frame(seq, flags = 0, fill = 7) {
  const b = Buffer.alloc(4 + 323, fill);
  b[0] = 1; b.writeUInt16LE(seq, 1); b[3] = flags;
  return b;
}

const ann = client("radio-Ann"), ben = client("radio-Ben"), cal = client("radio-Cal");
const people = [ann, ben, cal];
for (const p of people) {
  p.lobby = await p.next((m) => m.t === "lobby");
  p.say({ t: "join", server: "courtyard" });
  p.welcome = await p.next((m) => m.t === "welcome");
  await pause(50);
}
assert(ann.lobby.voice === true && ann.lobby.voiceRange === RANGE, "the lobby says voice is on and how far it carries");

const at = (p) => p.welcome.spawn;
const near = (a, b) => Math.hypot(at(a).x - at(b).x, at(a).z - at(b).z) <= RANGE;
let nearPairs = 0, farPairs = 0;
for (const speaker of people) {
  for (const p of people) p.voice.length = 0;
  speaker.ws.send(frame(42, 1));
  await pause(250);
  for (const listener of people) {
    if (listener === speaker) { assert(listener.voice.length === 0, "a speaker doesn't hear themselves"); continue; }
    if (near(speaker, listener)) {
      nearPairs++;
      const got = listener.voice[0];
      assert(listener.voice.length === 1 && got[0] === 2 && got.readUInt32LE(1) === speaker.welcome.yourNetId
             && got.readUInt16LE(5) === 42 && got[7] === 1 && got.length === 4 + 327 && got[8] === 7,
             "a player in range gets the frame with the speaker's netId, sequence, flags and audio");
    } else {
      farPairs++;
      assert(listener.voice.length === 0, "a player out of range gets nothing");
    }
  }
}
assert(nearPairs > 0 && farPairs > 0, "the test covered players both in and out of range");

// A public radio channel works beyond proximity. Even a close bystander
// gets no frame when tuned elsewhere or when the sender forges a channel.
const sender=people.find(a=>people.some(b=>b!==a && !near(a,b)));
const receiver=people.find(b=>b!==sender && !near(sender,b));
const other=people.find(b=>b!==sender && b!==receiver);
async function tune(p,channel) {
  p.say({t:"radio_tune",channel});
  await p.next(m=>m.t==="radio_tune" && m.channel===channel);
}
for (const p of people) {
  p.voice.length=0;
  assert(p.welcome.radioChannels===16,"walkie capability");
  await tune(p,p===other?7:16);
}
sender.ws.send(frame(43,33,12));
sender.ws.send(frame(44,15,13));
await pause(220);
assert(receiver.voice.length===1 && receiver.voice[0][7]===33 && receiver.voice[0][8]===12 &&
       !other.voice.length && !sender.voice.length,"long range radio, matching channel only, no echo");
await tune(receiver,0);
sender.ws.send(frame(45,32));
await pause(180);
assert(receiver.voice.length===1,"switching off stops radio immediately");
// Removing a tuned radio immediately blocks both directions, even if
// an old client never clears its channel. A nearby player cannot overhear.
async function dropRadio(p){
  const {x,y,z}=at(p);
  p.say({t:"drop",id:651,a:1,x,y,z,ry:0});
  return (await p.next(m=>m.t==="item" && m.item.id===651 && Math.abs(m.item.x-x)<3)).item;
}
async function recover(p,drop){
  p.say({t:"take",n:drop.n});
  await p.next(m=>m.t==="took");
}
await tune(receiver,16);
const aDrop=await dropRadio(sender);
sender.ws.send(frame(46,32));
await pause(150);
assert(receiver.voice.length===1,"dropped walkie cannot transmit");
sender.say({t:"radio_tune",channel:16});
await sender.next(m=>m.t==="radio_tune" && m.channel===0);
await recover(sender,aDrop);
await tune(sender,16);
const bDrop=await dropRadio(receiver);
sender.ws.send(frame(47,32));
await pause(150);
assert(receiver.voice.length===1,"dropped walkie cannot listen");
await recover(receiver,bDrop);
await tune(receiver,16);
sender.ws.send(frame(48,32));await pause(150);
assert(receiver.voice.length===2,"picking up a radio restores access");
for(const p of people) await tune(p,0);

// Faster than real time: a burst of 200 frames is cut to the bucket.
const [speaker, listener] = near(ann, ben) ? [ann, ben] : near(ann, cal) ? [ann, cal] : [ben, cal];
listener.voice.length = 0;
for (let i = 0; i < 200; i++) speaker.ws.send(frame(i));
await pause(400);
assert(listener.voice.length > 0 && listener.voice.length < 80, `a flood of voice frames is capped (${listener.voice.length} of 200 relayed)`);

// Rubbish binary messages are dropped.
listener.voice.length = 0;
speaker.ws.send(Buffer.from([9, 9, 9, 9, 9]));
speaker.ws.send(Buffer.alloc(2000, 1));
await pause(300);
assert(listener.voice.length === 0, "unknown or oversized binary messages are not relayed");

// Staff mutes silence voice too, and tell the speaker.
await pause(1600);   // let the bucket refill
const mo = client("tok-mo");
await mo.next((m) => m.t === "lobby");
mo.say({ t: "mute", to: speaker.lobby.user, minutes: 5 });
await speaker.next((m) => m.t === "notice" && /muted you/.test(m.msg));
listener.voice.length = 0;
await tune(speaker,2);
await tune(listener,2);
speaker.ws.send(frame(1,5));
speaker.ws.send(frame(2));
const told = await speaker.next((m) => m.t === "notice" && /voice/.test(m.msg));
await pause(250);
assert(listener.voice.length === 0 && told, "a muted player's voice is not relayed and they are told why");
mo.say({ t: "mute", to: speaker.lobby.user, minutes: 0 });
await speaker.next((m) => m.t === "notice" && /chat again/.test(m.msg));
speaker.ws.send(frame(2));
await pause(250);
assert(listener.voice.length === 1, "voice comes back after the mute is lifted");

// Leaving the server stops voice.
speaker.say({ t: "leave_server" });
await pause(200);
listener.voice.length = 0;
speaker.ws.send(frame(3));
await pause(250);
assert(listener.voice.length === 0, "a player on the server list can't be heard in a server");

console.log("All voice checks passed.");
proc.kill();
mock.close();
process.exit(0);
