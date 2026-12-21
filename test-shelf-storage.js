// Two clients, the actual FX/build/placed handlers, and an in-memory save sink.
// Run directly or as part of test-fx.js. Does not contact a running server.
import assert from "node:assert/strict";
import { createBuild } from "./build.js";
import { createFX } from "./fx.js";
import { createPlaced } from "./placed.js";
import { wireOf } from "./odhash.js";

const disk = new Map();
async function secretCall(op, args) {
  if (op === "load_placed") return [...disk.values()].map((r) => structuredClone(r));
  if (op === "save_placed") for (const r of args.p_items) disk.set(r.id, structuredClone(r));
  if (op === "remove_placed") for (const id of args.p_ids) disk.delete(id);
}
function client(id, balances=[]) {
  return { id, user:id, name:id, room:"town", state:{x:0,y:0,z:0}, ws:[], stock:new Map(balances) };
}
const a=client("ann",[[2,40],[14,1],[18,20],[53,1]]), b=client("sam");
const send=(ws,m)=>ws.push(m);
const broadcast=(w,m,except)=>{ for (const c of w.players.values()) if (c!==except) send(c.ws,m); };
const ac={
  spend(c,id,n) {
    if ((c.stock.get(id)||0)<n) return false;
    c.stock.set(id,c.stock.get(id)-n);
    return true;
  },
  gained(c,id,n) { c.stock.set(id,(c.stock.get(id)||0)+n); }
};
async function start() {
  const w={id:"town",name:"Town",owner:a.user,players:new Map([[a.id,a],[b.id,b]])};
  const placed=createPlaced({secretCall,send,broadcast,gameState:["fx","script"]});
  const ctx={servers:new Map([[w.id,w]]),placed,send,broadcast,rank:()=>0,ac};
  const build=createBuild(ctx), fx=createFX(ctx);
  await placed.ready(w);
  return {w,placed,build,fx};
}
let {w,placed,build,fx}=await start();
const shelf="f00000123", lamp="f00000124";
const apple=(x,y=0,a=1)=>({id:2,x,y,a});
const read=()=>placed.get(w,shelf);
function transfer(c,rev,items,refused=false) {
  const other=c===a?b:a;
  c.ws.length=other.ws.length=0;
  const before=read().state;
  const ledger=[...c.stock];
  build.handle(c,{t:"build_box",id:shelf,rev,items});
  const m=c.ws.at(-1);
  assert.equal(m?.t,"build_state");
  assert.equal(m.id,shelf);
  assert.equal(!!m.refused,refused);
  if (refused) {
    assert.equal(read().state,before);
    assert.deepEqual([...c.stock],ledger);
    assert.equal(other.ws.length,0);
  } else {
    assert.deepEqual(m,other.ws.at(-1));
    assert.equal(JSON.parse(m.state).rev,rev+1);
    assert.equal(m.state,read().state);
  }
  return JSON.parse(m.state);
}
build.handle(b,{t:"build_hello"});
assert.equal(b.ws.at(-1).shelfStorage,true);
build.handle(a,{t:"build_free",free:true});
assert.equal(b.ws.at(-1).shelfStorage,true);
fx.handle(a,{t:"fx_place",items:[
  {id:shelf,kind:"Shelving",data:'{"variant":0,"stocked":true}',state:'{"items":[{"id":2}]}'},
  {id:lamp,kind:"Light",data:"{}"}
]});
assert.equal(read().state,"");
const spoof=JSON.stringify({shelfStorage:true,rev:77,items:[apple(0)]});
placed.handle(a,w,{t:"placed_state",id:shelf,state:spoof});
assert.equal(read().state,"");
placed.handle(a,w,{t:"placed_state",id:lamp,state:'{"on":1}'});
assert.equal(placed.get(w,lamp).state,'{"on":1}');
build.handle(a,{t:"build_box",id:lamp,rev:0,items:[]});
assert.equal(placed.get(w,lamp).state,'{"on":1}');
placed.put(w,{id:"claim",cat:"build",kind:"Claim post",owner:a.user,data:"{}"});
transfer(b,0,[],true);
placed.drop(w,"claim");
b.state.x=20;
transfer(b,0,[],true);
b.state.x=0;
placed.handle(a,w,{t:"placed_lock",id:shelf,on:true});
transfer(b,0,[],true);
placed.handle(a,w,{t:"placed_lock",id:shelf,on:false});
for (const invalid of [
  [apple(0),apple(0)], [apple(8)], [apple(0,4)], [apple(0,0,5)], [{id:16,a:1,x:0,y:0}],
  [{id:26,a:1,x:0,y:1,r:true}], [apple(0),{id:3,x:2,y:0,a:1}],
  [{...apple(1),inner:[apple(0)]}], [{id:14,x:0,y:0,a:1,inner:[apple(5)]}],
  [{id:14,x:0,y:0,a:1,inner:[{...apple(0),inner:[apple(1)]}]}],
  Array.from({length:33},(_,i)=>apple(i%8,i>>3))
]) transfer(a,0,invalid,true);
const initial=[
  apple(0,0,2),{id:14,a:1,x:1,y:0,inner:[{id:18,a:9,x:0,y:0}]},
  {id:53,x:7,y:1,r:true,a:1,wear:9002}
];
let state=transfer(a,0,initial);
assert.equal(state.items[1].inner[0].a,9);
assert.equal(state.items[2].wear,9002);
if (wireOf(53)) assert.equal(state.items[2].h,wireOf(53));
assert.equal(a.stock.get(2),38);
assert.equal(a.stock.get(18),11);
transfer(b,0,[],true);
const saved=read().state;
placed.handle(a,w,{t:"placed_state",id:shelf,state:spoof});
fx.handle(a,{t:"fx_update",items:[{id:shelf,x:1,data:'{"variant":9,"finish":3}',state:""}]});
assert.equal(JSON.parse(read().data).variant,9);
assert.equal(read().x,1);
assert.equal(read().state,saved);
assert.equal(b.ws.at(-1).items[0].state,saved);
fx.handle(a,{t:"fx_remove",ids:[shelf]});
assert.equal(a.ws.at(-1).t,"fx_error");
assert.equal(read().state,saved);
await placed.flushAll();
({w,placed,build,fx}=await start());
placed.snapshot(b,w);
assert.equal(b.ws.at(-1).items.find(r=>r.id===shelf).state,saved);
state=transfer(b,1,[]);
assert.equal(b.stock.get(2),2);
assert.equal(b.stock.get(14),1);
assert.equal(b.stock.get(18),9);
assert.equal(b.stock.get(53),1);
assert.deepEqual(state.items,[]);
transfer(a,2,Array.from({length:32},(_,i)=>apple(i%8,i>>3)));
transfer(a,3,[]);
assert.equal(a.stock.get(2),38);
fx.handle(a,{t:"fx_remove",ids:[shelf]});
assert.equal(read(),null);
await placed.flushAll();
assert.equal(disk.has(shelf),false);
console.log("Shelf storage checks passed");
