// Full pack + ledger exchanges using local account and placed-store adapters.
import assert from "node:assert/strict";
import { createAntiCheat } from "./anticheat.js";
import { createPlay } from "./play.js";
import { createVehicles } from "./vehicles.js";
import { createPlaced } from "./placed.js";
import { wireOf } from "./odhash.js";

const rows=new Map(), byUser=new Map();
const world={id:"room",name:"courtyard",players:new Map()};
const env={servers:new Map([[world.id,world]]),byUser,parties:new Map(),partyOf:new Map(),
  rank:()=>0,send:(ws,m)=>ws.messages.push(structuredClone(m)),broadcast(){},notice(){},
  playerRpc:async (token,fn,args)=>{
    if (fn==="load_player_state") return {data:structuredClone(rows.get(token) ?? null)};
    assert.equal(fn,"save_player_state");
    rows.set(token,structuredClone(args.state));
    return {data:null};
  }};
const ac=createAntiCheat(env);
const play=createPlay({...env,ac});
const placed=createPlaced(env);
const vehicles=createVehicles({...env,ac,placed,transferCargo:play.transferCargo});
await placed.ready(world);
async function login(id,save) {
  if (save) rows.set(id,structuredClone(save));
  const p={ws:{OPEN:1,readyState:1,messages:[]},token:id,user:id,id,room:world.id,hp:100,state:{x:0,y:0,z:-3}};
  byUser.set(id,p);
  world.players.set(id,p);
  assert.ok(await play.signedIn(p));
  return p;
}
const pack=(ids,amounts,wear=[],loaded=[],worn=[])=>({
  v:2,ids,amounts,hi:ids.map(wireOf),worn,hw:worn.map(wireOf),itemWear:[211,...wear],itemLoaded:[0,...loaded]
});
const item=(id,a=1,wear=0,loaded=0)=>({id,h:wireOf(id),a,x:0,y:0,r:false,wear,loaded});
const keep=(p,data)=>play.handle(p,{t:"save",user:p.user,data:structuredClone(data)});
const state=p=>structuredClone([p.save,p.saveDirty,p.coins,p.ac?.ledger ?? new Map(),p.ws.messages]);
function refuse(p,before,after,data) {
  const prior=state(p);
  assert.equal(play.transferCargo(p,before,after,data),false);
  assert.deepEqual(state(p),prior,"a failed exchange cannot partially debit a pack, balance, or ledger");
}

const original={...pack([4,18,25,51],[3,17,2,1],[3401,77],[11,3],[11]),
  hp:47,coins:50,_houseCommit:"real",quests:"keep"};
const a=await login("a",original);
const pistol=item(25,1,3401,11);
const saved=pack([18,25],[6,1],[77],[3]);
const goods=[pistol,item(4,3),item(11),item(51),item(45,17)];
for (const invalid of [
  null,{}, {...saved,amounts:[5,1]}, {...saved,amounts:[7,1]}, {...saved,ids:[19,25]},
  {...saved,itemWear:[211,76]}, {...saved,itemWear:[211,77,0]}, {...saved,itemWear:[0,77]},
  {...saved,itemLoaded:[0,2]}, {...saved,itemLoaded:[0,13]}, {...saved,itemWear:[211,null]},
  {...saved,hw:[wireOf(11)]}, pack([18,25,45],[6,1,17],[77],[3]),
]) refuse(a,[],goods,invalid);
refuse(a,[],[{...pistol,loaded:13},...goods.slice(1)],saved);
refuse(a,[],[...goods,item(45,100)],saved);
refuse(a,[],[{...pistol,wear:0},...goods.slice(1)],saved);
refuse(a,[],[{...pistol,loaded:0},...goods.slice(1)],saved);
refuse(a,[],[{...pistol,inner:[item(3)]},...goods.slice(1)],saved);
for (const [field,bad] of [["guest",true],["token","guest:guest"],["draft",{}],["replaced",true],
    ["playerLoad","pending"],["playerOwner","b"],["blueprintBusy",{}]]) {
  const old=a[field]; a[field]=bad; refuse(a,[],goods,saved); a[field]=old;
}
ac.gained(a,51,-1);
refuse(a,[],goods,saved);
ac.gained(a,51,1);
assert.ok(play.transferCargo(a,[],goods,{...saved,_houseCommit:"forged",hp:99,coins:777,quests:"replace"}));
assert.equal(a.coins,33);
assert.equal(a.save.coins,33);
assert.equal(a.save.hp,47);
assert.equal(a.save.quests,"keep");
assert.equal(a.save._houseCommit,"real");
assert.equal(a.ac.ledger.get(18),6);
assert.equal(a.ac.ledger.get(25),1);
assert.equal(a.ac.ledger.get(11),0);
assert.equal(a.ac.ledger.get(4),0);
assert.equal(ac.supplyCount(a,51),0);
assert.ok(a.saveDirty);
keep(a,original);
assert.deepEqual(a.save.amounts,[6,1],"a stale pre-transfer save cannot put gear back");
await play.offline(a);
const resumed=await login("a");
assert.deepEqual(resumed.save.itemLoaded,[0,3]);
assert.deepEqual(resumed.save.itemWear,[211,77]);
assert.equal(resumed.coins,33);
assert.ok(play.transferCargo(resumed,goods,[],original));
assert.equal(resumed.coins,50);
assert.equal(ac.supplyCount(resumed,51),1);
assert.equal(resumed.ac.ledger.get(18),17);
assert.equal(resumed.ac.ledger.get(11),1);
assert.deepEqual(resumed.save.itemWear,[211,3401,77]);
assert.deepEqual(resumed.save.itemLoaded,[0,11,3]);
keep(resumed,saved);
assert.equal(resumed.save.amounts[0],3,"stale saves cannot erase withdrawals");
console.log("ok   whole-exchange validation, worn apparel, duplicate weapons, cash, private fields and reconnect");

{
  const p=await login("legacy",{ids:[4],amounts:[3],coins:999999});
  refuse(p,[item(45)],[],{ids:[4],amounts:[3]});
  assert.ok(play.transferCargo(p,[],[item(4,2)],{hi:[wireOf(4)],amounts:[1]}));
  assert.equal(p.save.ids,undefined);
  assert.ok(play.transferCargo(p,[item(4,2)],[],{ids:[4],amounts:[3]}));
  assert.equal(p.save.hi,undefined);
  assert.deepEqual(p.save.ids,[4]);
  const old=await login("not-current",{ids:[4],amounts:[1]});
  byUser.set(old.user,{});
  refuse(old,[],[item(4)],{ids:[],amounts:[]});
}
for (const [id,ammo,capacity] of [
  [24,17,1],[25,18,12],[26,19,30],[27,20,6],[53,18,10],[54,18,15],[55,18,14],[56,18,20],
  [57,19,32],[58,19,10],[59,19,30],[60,19,8],[61,19,24],[62,20,5],[63,20,7],[64,20,8]
]) {
  const p=await login("weapon-"+id,pack([],[]));
  const take=n=>pack([ammo,id],[n,1],[1500],[n]);
  refuse(p,[item(id,1,1500,capacity+1)],[],take(capacity+1));
  refuse(p,[item(id,1,1500,capacity)],[],pack([id],[1],[1500],[capacity]));
  assert.ok(play.transferCargo(p,[item(id,1,1500,capacity)],[],take(capacity)));
  assert.equal(p.ac.ledger.get(ammo),capacity);
  assert.equal(p.ac.ledger.get(id),1);
}
console.log("ok   hash-only and integer packs, purse cap, all magazine capacities and included ammunition");

{
  const owner=await login("owner",pack([18,25],[11,1],[3401],[11]));
  const other=await login("other",pack([],[]));
  const request=(p,op,body={})=>{
    const msg={t:"veh_storage",id:"street",k:0,part:0,x:0,y:0,z:0,ry:0,req:1,op,...body};
    vehicles.handle(p,msg);
    return p.ws.messages.at(-1);
  };
  assert.ok(request(owner,"open").ok && request(other,"open").ok);
  const deposit={req:2,rev:0,items:[pistol],data:pack([],[])};
  assert.ok(request(owner,"set",deposit).ok);
  assert.ok(request(owner,"set",deposit).ok);
  assert.equal(owner.ac.ledger.get(18),0);
  assert.equal(other.ws.messages.at(-1).op,"sync");
  const take={req:3,rev:1,items:[],data:pack([18,25],[11,1],[3401],[11])};
  assert.equal(request(other,"set",{...take,rev:0}).ok,false);
  assert.ok(request(other,"set",take).ok);
  assert.equal(other.ac.ledger.get(18),11);
  assert.equal(request(owner,"set",deposit).ok,false);
  await play.saveAll();
  assert.deepEqual(rows.get("owner").ids,[]);
  assert.deepEqual(rows.get("other").itemLoaded,[0,11]);
  assert.deepEqual(rows.get("other").itemWear,[211,3401]);
}
console.log("ok   two restored packs share one loaded pistol through the real vehicle and player handlers");

// New accounts may put away the actual starting kit on their first visit.
const fresh=await login("fresh");
play.handle(fresh,{t:"save",user:"fresh",data:pack([2],[3])});
assert.ok(play.transferCargo(fresh,[],[item(2,3)],pack([],[])));
assert.equal(play.transferCargo(fresh,[],[item(2,3)],pack([],[])),false);
console.log("ok   fresh account can deposit its starter apples exactly once");

// The largest vehicle uses the existing ordered WebSocket framing path.
const {readEdit,PART}=await import("./transfer.js");
const full={t:"veh_storage",op:"set",k:17,part:0,rev:0,req:3,id:"moving",
  items:Array.from({length:128},(_,i)=>({...item(3),x:i%8,y:i>>3,n:"",inner:[],px:0,py:0,pz:0,ry:0})),
  data:{...pack([],[]),quests:"q".repeat(2600)}};
function frames(msg) {
  const bytes=Buffer.from(JSON.stringify(msg)), peer={bulk:true,authed:true,room:"c"};
  assert.ok(bytes.length>16384);
  let decoded=null;
  for(let pos=0;pos<bytes.length;pos+=PART) {
    assert.equal(decoded,null);
    decoded=readEdit(peer,Buffer.from("~1:"+pos+":"+bytes.length+":"+bytes.toString("base64",pos,Math.min(pos+PART,bytes.length))),0);
  }
  return decoded;
}
assert.deepEqual(frames(full),full);
assert.throws(()=>frames({...full,op:"open"}));
assert.throws(()=>frames({...full,pad:"x".repeat(65536)}));
console.log("ok   full 128-slot save crosses frames, other operations and oversized cargo refused");
process.exit(0); // createPlay runs recurring world timers.
