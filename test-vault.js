// WebSocket movement tests (vaults and cover) and disposable relay for Unity VaultQA.
// Run with 'node test-vault.js' or pass --relay and one spawn point.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import WebSocket from "ws";
import { standingState } from "./movement.js";

const relay = process.argv[2] === "--relay";
const env = { ALLOW_GUESTS:"1", SPAWN_POINTS: relay ? process.argv[3] || "0,0,0,0" : "0,0,0,0",
  OFFICIAL_SERVERS:"", SUPABASE_URL:"http://127.0.0.1:9", SUPABASE_KEY:"local", NODE_ENV:"test" };
for (const key of ["SystemRoot","TEMP","TMP","PATH"]) if (process.env[key]) env[key] = process.env[key];
const child = fork(fileURLToPath(new URL("./server.js", import.meta.url)), ["--local-room"], {
  cwd:fileURLToPath(new URL(".", import.meta.url)), execArgv:[], env, windowsHide:true,
  stdio:["ignore","ignore","inherit","ipc"] });
const clients = [];
let stopped = false;
function stop() {
  if (stopped) return;
  stopped = true;
  for (const socket of clients) socket.terminate();
  if (child.connected) child.disconnect();
}
process.once("exit",stop);
const timeout = setTimeout(() => { stop(); process.exit(1); }, relay ? 180000 : 22000);
child.once("exit", () => { if (!stopped) process.exit(1); });
const [message] = await once(child, "message");
assert.equal(message.t, "listening");
const url = "ws://127.0.0.1:" + message.port + "/ws";
if (relay) {
  console.log(url);
  process.stdin.resume();
  await Promise.race([once(process.stdin,"data"), once(process.stdin,"end")]);
  process.stdin.pause();
} else {
  try { await verify(); } finally { stop(); clearTimeout(timeout); }
}
stop();
clearTimeout(timeout);

async function player(name) {
  const ws = new WebSocket(url);
  clients.push(ws);
  const inbox = [];
  ws.on("message", raw => inbox.push(JSON.parse(raw)));
  await once(ws, "open");
  function send(m) { ws.send(JSON.stringify(m)); }
  async function read(type) {
    const end = Date.now() + 4000;
    while (Date.now() < end) {
      const i = inbox.findIndex(m => m.t === type);
      if (i >= 0) return inbox.splice(i, 1)[0];
      await new Promise(ok => setTimeout(ok, 6));
    }
    throw Error(name+" did not receive "+type);
  }
  send({ t:"hello",token:"guest:"+name,v:2 });
  await read("lobby");
  return { ws,send,read };
}

async function verify() {
  const a = await player("Alex"), b = await player("Sam");
  a.send({ t:"create", name:"Athletics", access:"public" });
  const aw = await a.read("welcome");
  b.send({ t:"join",server:aw.server.id });
  const bw = await b.read("welcome");
  assert.notEqual(aw.id, bw.id);
  async function sample(from, to, owner, state) {
    from.send({ t:"s", f:0, r:-1, ...state });
    const seen = await to.read("s");
    assert.equal(seen.id, owner.id);
    assert.equal(seen.netId, owner.yourNetId);
    return seen;
  }
  for (const [from,to,owner,style] of [[a,b,aw,0],[b,a,bw,1]]) {
    for (const phase of [30,350,520,890]) {
      const va=[phase,style,950,style ? 313 : 0,phase===520 ? -90 : 100,820-phase*2];
      const seen=await sample(from,to,owner,{ x:0, y:phase===520 ? 1.04 : .1, z:phase/500, f:phase===30 ? 4 : 0, va });
      assert.deepEqual(seen.va, va);
      assert.equal(seen.f,phase===30 ? 4 : 0);
      assert.equal(standingState(seen).va,undefined);
    }
    const end=await sample(from,to,owner,{ z:1.85 });
    assert.equal(end.va,undefined);
    assert.equal(end.z,1.85);
  }
  const valid=[400,1,1000,20,100,50];
  for (const va of [[], valid.slice(1), [...valid, "extra"], {...valid}, ["4", ...valid.slice(1)],
      [1100,0,900,0,140,430], [100,4,940,0,0,0], [100,1,1200,0,0,3400]]) {
    assert.equal((await sample(a,b,aw,{va})).va,undefined);
  }
  assert.equal((await sample(a,b,aw,{va:valid,f:2})).va,undefined);
  assert.equal((await sample(a,b,aw,{f:4})).f,4);
  const left = [-100,0,100], right = [100,0,100], over = [0,100,100];
  for (const [from,to,owner,cover,f] of [[a,b,aw,left,0],[b,a,bw,right,0],[a,b,aw,over,2],[b,a,bw,[18,0,43],2]]) {
    const seen = await sample(from,to,owner,{ x:0, y:0, z:0, cover, f });
    assert.deepEqual(seen.cover,cover);
    assert.equal(seen.f,f);
    assert.deepEqual([seen.x,seen.y,seen.z],[0,0,0]);
    assert.equal((await sample(from,to,owner,{})).cover,undefined);
  }
  for (const cover of [[],[22,0],{...right},[...right,20],["10",20,30],[-101,0,40],
      [101,0,20],[0,-1,100],[0,101,100],[0,0,101],[40,0,0],[33.5,0,20]]) {
    assert.equal((await sample(a,b,aw,{cover})).cover,undefined);
  }
  assert.equal((await sample(a,b,aw,{cover:left,f:2,r:9})).cover,undefined);
  assert.equal((await sample(a,b,aw,{cover:left,f:4})).cover,undefined);
  a.send({ t:"veh_enter", id:"bike", k:5, seat:0, x:0, y:0, z:0 });
  assert.equal((await b.read("veh_enter")).pid,aw.id);
  assert.equal((await sample(a,b,aw,{cover:left})).cover,undefined);
  a.send({t:"veh_exit",id:"bike"});
  await b.read("veh_exit");
  assert.deepEqual((await sample(b,a,bw,{cover:right})).cover,right);
  const airborne = await sample(a,b,aw,{va:valid,cover:left});
  assert.deepEqual(airborne.va,valid);
  assert.equal(airborne.cover,undefined);
  a.ws.terminate();
  const gone=await b.read("away");
  assert.equal(gone.netId,aw.yourNetId);
  const back=await player("Dana");
  back.send({t:"join",server:aw.server.id});
  const { snapshot } = await back.read("welcome");
  const ghost = snapshot.find(p=>p.netId===gone.netId);
  assert.deepEqual(snapshot.find(p=>p.netId===bw.yourNetId).cover,right);
  assert.equal(ghost.away,true);
  assert.equal(ghost.va,undefined);
  b.ws.terminate();
  assert.equal((await back.read("away")).netId,bw.yourNetId);
  const next = await player("Robin");
  next.send({t:"join", server:aw.server.id});
  const dropped = (await next.read("welcome")).snapshot.find(p=>p.netId===bw.yourNetId);
  assert.equal(dropped.away,true);
  assert.equal(dropped.cover,undefined);
  console.log("PASS two WebSocket players, left/right and low cover, release, invalid poses, vehicle, vault, late join and disconnect");
  console.log("PASS two WebSocket players, opposite-direction barrier/window vaults, landing, malformed poses, ordinary jump and disconnect");
}
