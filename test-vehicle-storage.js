// Exercise the actual vehicle router and placed store. The exchange callback
// stands in for play.js so these checks can count *every* attempted debit.
import assert from "node:assert/strict";
import { createVehicles } from "./vehicles.js";
import { createPlaced } from "./placed.js";
import { wireOf } from "./odhash.js";

const db = new Map();
async function garage(map="city",seed=123,name="town") {
  const player = id => ({id,room:"game",user:id,playerOwner:id,playerLoad:"ready",token:"account",
    state:{x:0,y:0,z:-3},hp:100,ws:[]});
  const a=player("alice"), b=player("bob"), c=player("chris");
  const w={id:"game",name,map,seed,owner:a.user,players:new Map([a,b,c].map(p=>[p.id,p]))};
  const moves=[];
  const env={
    servers:new Map([[w.id,w]]),ac:{},send:(ws,m)=>ws.push(m),
    broadcast:(_,m)=>assert.notEqual(m.t,"veh_storage","contents must never be broadcast"),
    transferCargo:(p,before,after,data)=>{
      moves.push({p,before,after,data});
      return data?.verified === true;
    }
  };
  const placed=createPlaced({...env,secretCall:async (fn,m)=>{
    if (!db.has(m.p_world)) db.set(m.p_world,new Map());
    const rows=db.get(m.p_world);
    if (fn==="load_placed") return structuredClone([...rows.values()]);
    if (fn==="remove_placed") {for (const id of m.p_ids) rows.delete(id);return m.p_ids.length;}
    assert.equal(fn,"save_placed");
    for (const row of m.p_items) {
      assert.ok(row.id.length<=40);
      rows.set(row.id,structuredClone(row));
    }
    return m.p_items.length;
  }});
  await placed.ready(w);
  const vehicles=createVehicles({...env,placed});
  let req=0;
  function post(p,m) {
    assert.ok(vehicles.handle(p,m));
  }
  function ask(p,op,options={}) {
    const msg={t:"veh_storage",op,id:"street",k:0,part:0,req:++req,
      x:0,y:0,z:0,ry:0,data:{verified:true},...options};
    const length=p.ws.length;
    post(p,msg);
    if (op==="close") {assert.equal(p.ws.length,length);return;}
    assert.equal(p.ws.length,length+1);
    const answer=p.ws.at(-1);
    assert.equal(answer.t,"veh_storage");
    assert.equal(answer.op,op);
    assert.equal(answer.req,msg.req);
    assert.equal(answer.id,msg.id);
    assert.equal(typeof answer.reason,"string");
    assert.equal(answer.ok,!answer.reason);
    return answer;
  }
  return {a,b,c,w,placed,vehicles,post,ask,moves};
}
const deny = reply => {
  assert.equal(reply.ok,false);
  assert.deepEqual([reply.rev,reply.items],[0,[]],"denials must not leak a revision or contents");
};
{
  const {a,b,ask,placed,w}=await garage("city",845,"rack");
  const rack={id:"rackcar",part:3};
  deny(ask(a,"open",rack));
  a.state=b.state={x:1.3,y:0,z:0};
  assert.equal(ask(a,"open",rack).ok,true);
  assert.equal(ask(b,"open",rack).ok,true);
  const item={id:4,h:wireOf(4),x:4,y:0,r:false,a:1,wear:0,loaded:0};
  assert.equal(ask(a,"set",{...rack,rev:0,items:[{...item,x:6}]}).ok,false);
  assert.equal(ask(a,"set",{...rack,rev:0,items:[item]}).ok,true);
  assert.equal(b.ws.at(-1).items[0].id,4);
  assert.equal(ask(b,"set",{...rack,rev:0,items:[]}).ok,false);
  assert.deepEqual(ask(a,"open",{...rack,part:1}).items,[]);
  assert.deepEqual(ask(a,"open",rack).items,[item]);
  a.vehicle=rack.id; a.seat=0;
  deny(ask(a,"open",rack));
  console.log("ok   roof opening, limits, isolation, revisions and second viewer");
}
const gun = {id:25,h:wireOf(25),x:0,y:0,r:false,a:1,wear:371,loaded:9};
const wood = {id:4,h:wireOf(4),x:2,y:0,r:true,a:3,wear:0,loaded:0};

{
  const {a,b,c,w,placed,vehicles,post,ask,moves}=await garage();
  const update={items:[gun,wood],rev:0};
  deny(ask(a,"set",update));
  deny(ask(a,"open",{req:0}));
  for (const [field,bad] of [["guest",true],["token","guest:test"],["hp",0],["replaced",true],
      ["playerLoad","failed"],["playerOwner","other"],["draft",{}],["draftJoining",true],["blueprintBusy",{}]]) {
    const prior=a[field]; a[field]=bad; deny(ask(a,"open")); a[field]=prior;
  }
  w.placedLoaded=false; deny(ask(a,"open")); w.placedLoaded=true;
  w.players.delete(a.id); deny(ask(a,"open")); w.players.set(a.id,a);
  for (const k of [2,5,6,19,-1,3.5]) deny(ask(a,"open",{k}));
  for (const part of [4,-1,1.5]) deny(ask(a,"open",{part}));
  const fake={id:"b01234567",k:0,x:0,y:0,z:0};
  for (const t of ["veh","veh_enter","veh_key"]) post(a,{...fake,t,seat:0,op:"take"});
  deny(ask(a,"open",fake));
  deny(ask(a,"open",{x:500}));
  assert.ok(!w.vehicles?.size);
  assert.equal(ask(a,"open").rev,0);
  assert.ok(ask(b,"open").ok);
  const set=ask(a,"set",{...update,req:1000});
  assert.deepEqual(set.items,[gun,wood]);
  assert.ok(set.ok && set.rev===1);
  assert.deepEqual(moves[0],{p:a,before:[],after:[gun,wood],data:{verified:true}});
  assert.deepEqual(b.ws.at(-1),{...set,op:"sync",req:0});
  assert.equal(c.ws.length,0);
  assert.deepEqual(ask(a,"set",{...update,req:1000}),set);
  assert.equal(ask(a,"set",{rev:1,req:1000,items:[]}).ok,false);
  const stale=ask(b,"set",{rev:0,items:[]});
  assert.ok(!stale.ok && stale.rev===1);
  assert.deepEqual(stale.items,set.items);
  assert.equal(moves.length,1);
  const short=ask(b,"set",{rev:1,items:[],data:{verified:false}});
  assert.ok(!short.ok && short.rev===1);
  assert.deepEqual(short.items,set.items);
  assert.equal(moves.length,2);
  const bad=[[{id:4,x:-1}],[{id:4,y:4}],[{id:4,x:5}],[{id:4,r:true,y:3}],
    [{id:4,a:6}],[{id:4,a:0}],[{id:4,a:.5}],[{id:4,wear:1}],[{id:4,loaded:1}],
    [{id:11,inner:[{id:3}]}],[gun,gun],[{...gun,h:wireOf(4)}],[{...gun,wear:-1}],
    [{...gun,wear:10001}],[{...gun,loaded:33}],[{...gun,a:2}],null,{},[null],
    ...[16,46,47,50,65,999].map(id=>[{id}])];
  for (const items of bad) {
    const err=ask(a,"set",{rev:1,items});
    assert.ok(!err.ok && err.rev===1);
    assert.deepEqual(err.items,set.items);
  }
  assert.equal(moves.length,2);
  b.state.z=+3;
  const changed=ask(a,"set",{rev:1,items:[gun]});
  assert.ok(changed.ok && changed.rev===2);
  assert.deepEqual(moves.at(-1).before,[gun,wood]);
  assert.equal(b.ws.at(-1),short,"a distant viewer no longer receives private updates");
  deny(ask(b,"open",{z:6})); // a known pose overrides any client-supplied pose
  b.state.z=-3;
  deny(ask(b,"set",{rev:2,items:[]}));
  const v=w.vehicles.get("street");
  v.vx=.51; deny(ask(a,"set",{rev:2,items:[]})); v.vx=0;
  w.placedLocks=new Map([[v.id,{client:b,until:Date.now()+10000}]]);
  deny(ask(a,"open")); w.placedLocks.clear();
  assert.ok(ask(a,"open").ok);
  ask(a,"close"); deny(ask(a,"set",{rev:2,items:[]}));
  assert.ok(ask(a,"open").ok); vehicles.left(a,w); deny(ask(a,"set",{rev:2,items:[]}));
  placed.snapshot(c,w);
  assert.deepEqual(c.ws.at(-1).items,[]);
  assert.ok(await placed.flushAll());
}
{
  const {a,ask}=await garage();
  const state=ask(a,"open");
  assert.deepEqual([state.rev,state.items],[2,[gun]]);
  for (const opts of [["flat",123],["city",456],["city",123,"elsewhere"]]) {
    const other=await garage(...opts);
    assert.ok(other.ask(other.a,"open").ok);
    assert.equal(other.a.ws.at(-1).items.length,0);
  }
  const variant=await garage();
  assert.equal(variant.ask(variant.a,"open",{k:1}).items.length,0);
}
console.log("ok   private compartments, restore, canonical items, invalid grids, retry, rev, access and map isolation");

{
  const {a,b,c,w,ask,post,placed,moves}=await garage("flat",44,"parking");
  const car={id:"b00000001",k:11,x:0,y:0,z:0};
  const act=(p,t,fields)=>post(p,{...car,t,...fields});
  act(a,"veh_place");
  for (const p of [a,b,c]) p.state={x:1.1,y:0,z:0};
  const glove={...car,part:1}, consoleBox={...car,part:2};
  assert.ok(ask(a,"open",glove).ok && ask(b,"open",glove).ok);
  act(a,"veh_lock",{on:1});
  const before=b.ws.length;
  assert.ok(ask(a,"set",{...glove,rev:0,items:[wood]}).ok);
  assert.equal(b.ws.length,before);
  deny(ask(b,"open",glove));
  act(a,"veh_remove");
  assert.match(a.ws.at(-1).msg,/Empty/);
  assert.ok(w.vehicles.has(car.id));
  act(a,"veh_lock",{on:0});
  act(a,"veh_key",{op:"take"});
  act(a,"veh_enter",{seat:0});
  act(b,"veh_enter",{seat:1});
  deny(ask(c,"open",glove));
  act(c,"veh_enter",{seat:3});
  deny(ask(c,"open",glove));
  deny(ask(a,"open",car));
  assert.ok(ask(a,"open",consoleBox).ok);
  assert.ok(ask(b,"open",consoleBox).ok);
  const consoleSet=ask(b,"set",{...consoleBox,rev:0,items:[{id:3,x:2,y:2}]});
  assert.ok(consoleSet.ok && consoleSet.rev===1);
  assert.equal(a.ws.at(-1).op,"sync");
  assert.ok(!ask(a,"set",{...consoleBox,rev:1,items:[{id:3,x:3,y:2}]}).ok);
  const front=ask(a,"open",glove);
  assert.deepEqual(front.items,[wood]);
  deny(ask(a,"set",{...consoleBox,rev:1,items:[]}));
  assert.equal(moves.length,2);
  for (const p of [a,b,c]) act(p,"veh_exit");
  for (const info of [glove,consoleBox]) {
    assert.ok(ask(a,"open",info).ok);
    assert.ok(ask(a,"set",{...info,rev:1,items:[]}).ok);
  }
  act(a,"veh_remove"); assert.ok(!w.vehicles.has(car.id));
  assert.ok(await placed.flushAll());
}
console.log("ok   owner lock, no private update after locking, seated cabin access, deletion guards and compartment switching");

{
  const {a,ask,w,post,placed}=await garage("city",900,"fleet");
  for (const [k,width,height,rear] of [
    [0,6,4,2],[1,8,6,2.6],[3,8,8,2.5],[4,6,4,2.45],[7,8,12,3.3],[8,8,10,3.3],
    [9,6,9,3.3],[10,8,12,3.3],[11,6,6,2.3],[12,6,6,2.3],[13,8,7,2.5],[14,8,6,2.5],
    [15,6,4,4.1],[16,8,12,6.65],[17,8,16,5.9],[18,6,4,4.1],[20,6,6,2.3],[21,8,10,3.3],
    [22,6,4,2],[23,6,4,2],[24,6,6,2.3],
    ...Array.from({length:20},(_,i)=>i<14?[25+i,6,4,2]:[25+i,6,6,2.3])
  ]) {
    const truck={id:"t"+String(k).padStart(39,"0"),k,ry:90};
    a.state={x:-rear-1.9,y:0,z:0}; deny(ask(a,"open",truck));
    a.state.x=-rear-1.8;
    assert.ok(ask(a,"open",truck).ok,"rear access "+k);
    if (k>=15) assert.equal(w.vehicles.get(truck.id).seats.length,[20,23,24].includes(k) || (k>=32 && k!==40) ? 4 : 2);
    if ([22,25,26].includes(k)) {
      a.state.x=0;
      deny(ask(a,"open",{...truck,part:3}));
      a.state.x=-rear-1.8;
      assert.ok(ask(a,"open",truck).ok,"roadster trunk reopens after denied rack access");
    }
    const edge={id:3,x:width-1,y:height-1};
    assert.ok(!ask(a,"set",{...truck,rev:0,items:[{...edge,y:height}]}).ok);
    const items=k===17 ? Array.from({length:128},(_,i)=>({id:3,x:i%8,y:Math.floor(i/8)})) : [edge];
    assert.ok(ask(a,"set",{...truck,rev:0,items}).ok);
    a.state.z=2; deny(ask(a,"open",truck));
  }
  a.state={x:1,y:0,z:.45};
  const van={id:"van",k:14,x:0,y:0,z:0,part:1};
  post(a,{...van,t:"veh_enter",seat:2});
  assert.ok(ask(a,"open",van).ok,"the third van seat is in the front");
  assert.ok(await placed.flushAll());
}
console.log("ok   every trunk footprint, 40-character IDs, long rotated truck reach, 128 stacks and three-seat cabin");
