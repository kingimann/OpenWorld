// Isolated two-player tests of the actual handlers with a memory-backed world.
import assert from "node:assert/strict";
import {createAntiCheat} from "./anticheat.js";
import {createPlaced} from "./placed.js";
import {createPlay} from "./play.js";
import {createBuild} from "./build.js";
import {createFX,checkSettings} from "./fx.js";
import {createVehicles} from "./vehicles.js";
import {createShop,loadShops,hash} from "./shop.js";
import {isTeller} from "./bank.js";
import {SPARES,isTracked} from "./weapon-table.js";
import {wireOf,itemId} from "./odhash.js";
import {validShelfGrid} from "./shelf-storage.js";
const zero={x:0,y:0,z:0};
const user=id=>({id,user:id,ws:[],name:id,hp:100,room:"test",state:{...zero},coins:200,netId:id==="a"?1:2});
const a=user("a"),b=user("b");
const world={id:a.room,name:"Garage",owner:a.user,players:new Map([[a.id,a],[b.id,b]])};
const send=(ws,m)=>ws.push(m);
const broadcast=(w,m,except)=>{for(const c of w.players.values())if(c!==except)send(c.ws,m);};
const disk=new Map();
async function secretCall(op,args){
  if(op==="load_placed")return [...disk.values()].map(r=>structuredClone(r));
  if(op==="save_placed")for(const r of args.p_items)disk.set(r.id,structuredClone(r));
  if(op==="remove_placed")for(const id of args.p_ids)disk.delete(id);
}
const placed=createPlaced({secretCall,send,broadcast,gameState:["fx"]});
const ctx={placed,servers:new Map([[world.id,world]]),rank:()=>0,send,broadcast,partyOf:new Map(),here:c=>[ctx.servers.get(c.room)]};
const ac=ctx.ac=createAntiCheat(ctx);
const shop=createShop(ctx),build=createBuild(ctx),fx=createFX(ctx),vehicles=createVehicles(ctx);
await placed.ready(world);
const table=loadShops();
for(const id of SPARES){
  assert.ok(isTracked(id)&&wireOf(id));
  assert.equal(itemId({id,h:wireOf(id)}),id);
  assert.equal(table.prices.get(id).buy,8);
  const item={id,x:0,y:0,a:1};
  assert.ok(validShelfGrid([item],[item]));
}
const keeper=Array.from({length:32},(_,i)=>"0_0/k"+i).find(id=>!isTeller(id)&&table.shops[hash(id)%table.shops.length].key==="hardware");
const trade=(r,buy,sell=[])=>{
  a.shopAt=0;
  shop.handle(a,{t:"shop_trade",r,n:keeper,...zero,buy,sell});
  return a.ws.at(-1).ok;
};
assert.ok(trade(1,[652,1]),JSON.stringify(a.ws.at(-1)));
assert.ok(trade(1,[652,1]));
assert.equal(a.coins,192);
assert.ok(!trade(1,[654,1]));
assert.ok(!trade(2,[663,1]));
assert.ok(!trade(3,[],[25,1]));
assert.equal(a.coins,192);
assert.ok(!ac.exchangeItems(a,[[652,1],[652,1]],[[654,2]]));
assert.ok(ac.holds(a,652)&&!ac.holds(a,654));
const bench=placed.put(world,{id:"f00ace123",cat:"build",kind:"Workbench",owner:a.user,...zero,state:'{"hp":300}'});
ac.gained(b,5,2);ac.gained(b,9,1);
const craft=(op,recipe="mag-653")=>{
  build.handle(b,{t:"build_craft",id:bench.id,recipe,op:op.repeat(32)});
  return b.ws.at(-1).ok;
};
assert.ok(craft("e"),JSON.stringify(b.ws.at(-1)));
assert.ok(craft("e"));
assert.ok(!craft("e","mag-652"));
assert.equal(ac.supplyCount(b,653),1);
assert.ok(!ac.holds(b,5)&&!ac.holds(b,9)&&!ac.holds(b,18)&&!ac.holds(b,19));
b.room="different";
ctx.servers.set(b.room,{...world,id:b.room});
assert.ok(!craft("e")); b.room=world.id;
assert.ok(!craft("a"));
console.log("PASS magazine shop, item IDs, receipt replay, atomic balances, station costs and room isolation");
const trailer="f00000124", truck="b00000001";
assert.ok(checkSettings("Camp",'{"variant":17}').error);
for(let i=0;i<17;i++)assert.equal(checkSettings("Camp",JSON.stringify({variant:i})).parsed.variant,i);
fx.handle(a,{t:"fx_place",items:[{id:trailer,kind:"Camp",data:'{"variant":10}',...zero}]});
const record=()=>placed.get(world,trailer);
assert.equal(record()?.kind,"Camp",JSON.stringify(a.ws.at(-1)));
const cell={id:652,x:0,y:0,a:1};
function transfer(c,rev,items){
  build.handle(c,{t:"build_box",id:trailer,rev,items});
  const reply=c.ws.at(-1);
  assert.equal(reply.t,"build_state");
  return !reply.refused;
}
assert.ok(transfer(a,0,[cell]));
assert.deepEqual(a.ws.at(-1),b.ws.at(-1));
assert.ok(!ac.holds(a,652));
assert.ok(!transfer(b,0,[]));
assert.ok(!transfer(b,1,[cell,{...cell,x:1}]));
assert.ok(!ac.holds(b,652));
assert.ok(transfer(b,1,[]));
assert.equal(ac.supplyCount(b,652),1);
assert.ok(transfer(b,2,[cell]));
assert.ok(!ac.holds(b,652));
console.log("PASS shared cargo and simultaneous revision conflict");
vehicles.entered(a,world);
const place=(id,k,z,motorhome=0)=>vehicles.handle(a,{t:"veh_place",id,k,x:0,y:0,z,qw:1,qx:0,qy:0,qz:0,motorhome});
place("b00000bad",1,1,1);
assert.ok(!world.vehicles.has("b00000bad"));
for(let i=1;i<=3;i++){
  const id="b0000000"+(1+i);
  place(id,7,-2*i,i);
  assert.equal(world.vehicles.get(id)?.motorhome,i,JSON.stringify(a.ws.at(-1)));
  assert.equal(b.ws.at(-1).motorhome,i);
  assert.equal(JSON.parse(placed.get(world,id).data).motorhome,i);
}
place(truck,1,5.02);
const v=world.vehicles.get(truck);
assert.ok(v,JSON.stringify(a.ws.at(-1)));
function hitch(c,off=false){
  c.nextCamp=0;
  vehicles.handle(c,{t:"veh_camp",id:truck,target:trailer,rear:2.5,off});
}
a.state.z=100;
hitch(a);assert.ok(!v.campLink);
b.state.z=a.state.z=2.52;
hitch(b);assert.ok(!v.campLink);
hitch(a);assert.ok(v.campLink,JSON.stringify(a.ws.at(-1)));
assert.equal(b.ws.at(-1).target,trailer);
assert.ok(!transfer(b,3,[]));
assert.equal(JSON.parse(record().state).items.length,1);
vehicles.entered(b,world);
assert.equal(b.ws.findLast(m=>m.t==="veh_all").list.filter(t=>t.motorhome).length,3);
assert.equal(b.ws.findLast(m=>m.t==="veh_camp").id,truck);
vehicles.handle(a,{t:"veh_key",id:truck,k:1,op:"take",x:0,y:0,z:5.02});
vehicles.handle(a,{t:"veh_enter",id:truck,k:1,seat:0,x:0,y:0,z:5.02});
assert.equal(a.vehicle,truck,JSON.stringify(a.ws.at(-1)));
v.movedAt=Date.now()-300;
vehicles.handle(a,{t:"veh",id:truck,x:0,y:0,z:6.02,vx:0,vy:0,vz:3,qx:0,qy:0,qz:0,qw:1});
assert.ok(v.campLink.z>.9);
vehicles.handle(a,{t:"veh_exit",id:truck});
a.state.z=3.52;
hitch(a,true);
assert.ok(!v.campLink,JSON.stringify(a.ws.at(-1)));
assert.ok(record().z>.9);
assert.equal(JSON.parse(record().state).items[0].id,652);
assert.ok(transfer(b,3,[]));
assert.equal(ac.supplyCount(b,652),1);
vehicles.closed(world);
vehicles.entered(b,world);
assert.equal(world.vehicles.get("b00000004").motorhome,3);
console.log("PASS three motorhomes, pickup, validated towing, cargo follows, late join and vehicle reload");
const profiles=new Map(),byUser=new Map();
const play=createPlay({...ctx,placed:()=>placed,byUser,parties:new Map(),notice:()=>{},
  playerRpc:async (token,op,body)=>{
    if(op==="load_player_state")return {data:structuredClone(profiles.get(token)||{ids:[],amounts:[],coins:100})};
    assert.equal(op,"save_player_state");
    profiles.set(token,structuredClone(body.state));
    return {data:null};
  }
});
async function connect(id){
  const c=Object.assign(user(id),{authed:true,token:id});
  c.ws.readyState=c.ws.OPEN=1;
  world.players.set(id,c);byUser.set(id,c);
  assert.equal(await play.signedIn(c),true);
  return c;
}
let buyer=await connect("buyer"),friend=await connect("friend");
play.handle(buyer,{t:"shop_trade",n:keeper,r:44,buy:[652,2,661,1],sell:[],...zero});
assert.ok(buyer.ws.at(-1).ok);
play.handle(buyer,{t:"drop",id:652,h:wireOf(652),a:1,...zero});
const item=friend.ws.findLast(m=>m.item?.id===652)?.item;
assert.ok(item?.n);
play.handle(friend,{t:"take",n:item.n});
assert.equal(friend.ws.at(-1).t,"took");
for (const [c,ids] of [[buyer,[652,661]],[friend,[652]]]){
  play.handle(c,{t:"save",data:{ids,hi:ids.map(wireOf),amounts:ids.map(()=>1)}});
}
await play.saveAll();
buyer=await connect("buyer");friend=await connect("friend");
assert.equal(ac.supplyCount(buyer,652),1);
assert.equal(ac.supplyCount(buyer,661),1);
assert.equal(ac.supplyCount(friend,652),1);
assert.equal(buyer.coins,76);
console.log("PASS buyer and friend save, shared drop, pickup and reconnect");
const cabin={...zero,cat:"fx",kind:"Camp",data:'{"variant":7}',id:"f00bca123",owner:"buyer",sx:1,sy:1,sz:1,rx:0,ry:0,rz:0};
placed.put(world,cabin);
buyer.state={x:-2,y:.48,z:-4.8};
play.handle(buyer,{t:"bed",fixture:cabin.id,h:0,...buyer.state});
assert.equal(buyer.ws.at(-1).bed?.fixture,cabin.id);
placed.put(world,{...cabin,x:4});
play.handle(buyer,{t:"bed",fixture:cabin.id,h:0,...buyer.state});
assert.ok(!buyer.ws.at(-1).bed);
console.log("PASS interior bed registration and moved fixture invalidation");
process.exit(0);
