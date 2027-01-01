// Ordinary phone inventory, using the actual shop, save and drop handlers.
// No sockets, credentials or remote database.
import assert from "node:assert/strict";
import { createAntiCheat } from "./anticheat.js";
import { createMobile, linePrice } from "./mobile.js";
import { createPlay } from "./play.js";
import { generate, itemId, wireOf } from "./odhash.js";
import { isItem, isPhone, isSupply, weaponById } from "./weapon-table.js";
import { validShelfGrid } from "./shelf-storage.js";
import { loadShops } from "./shop.js";

const phones = [
  [66, "flip_phone", 20, 8], [67, "keypad_phone", 15, 6],
  [68, "smartphone", 60, 24], [69, "rugged_smartphone", 90, 36]
];
const table = loadShops();
const general = table.shops.find(s => s.key === "general");
for (const [id, name, buy, sell] of phones) {
  assert.equal(wireOf(id), generate("item/" + name), "rebuild odregistry.json for " + name);
  assert.equal(itemId({id, h:wireOf(id)}), id);
  assert.equal(itemId({id, h:wireOf(51)}), 0);
  assert.ok(isPhone(id) && isItem(id) && !isSupply(id) && !weaponById(wireOf(id)));
  assert.ok(general.stock.has(id));
  assert.deepEqual(table.prices.get(id), {buy, sell});
}
for (const id of [46, 66.5, 89, "66"]) assert.ok(!isItem(id));
const ids = phones.map(p => p[0]);
const shelf = Array.from({length:32}, (_,i) => ({id:ids[i % 4], x:i % 8, y:i >> 3, r:i % 2 === 1, a:1}));
assert.ok(validShelfGrid(shelf,shelf), "32 one-cell phones on an 8 by 4 shelf");
for (const patch of [{a:2},{x:8},{y:4},{x:1}]) {
  const cells = [{...shelf[0], ...patch}, ...shelf.slice(1)];
  assert.ok(!validShelfGrid(cells,cells));
}

const pos = {x:0,y:0,z:0};
const events = [], replies = [], notices = [];
const world = {id:"phones",players:new Map()};
let saved = {ids:[], amounts:[], coins:200};
const env = {
  servers:new Map([[world.id,world]]), byUser:new Map(), parties:new Map(), partyOf:new Map(), rank:()=>0,
  send:(_,m)=>replies.push(m), broadcast:(_,m)=>events.push(m), notice:(_,msg)=>notices.push(msg),
  playerRpc:async (_,op,body)=>{
    if (op==="load_player_state") return {data:structuredClone(saved)};
    assert.equal(op,"save_player_state");
    saved=structuredClone(body.state);
    return {data:null};
  }
};
const ac=createAntiCheat(env), play=createPlay({...env,ac});
async function connect() {
  const c={authed:true,id:"buyer",user:"player",token:"test",ws:{readyState:1,OPEN:1},state:pos,room:world.id};
  world.players.set(c.id,c);
  env.byUser.set(c.user,c);
  assert.equal(await play.signedIn(c),true);
  return c;
}
let person=await connect();
const mobile=createMobile({...env,charge:play.charge,ac});
function activate(){
  mobile.request(person,{op:"buy",request:4,price:linePrice});
  return replies.pop();
}
assert.equal(activate().op,"error","requires a phone");
assert.equal(person.coins,200);
function trade(buy=[],sell=[],n="0_0/k2") {
  person.shopAt=0;
  play.handle(person,{t:"shop_trade",n,buy,sell,...pos});
  const result=replies.pop();
  assert.equal(result.t,"shop_result");
  return result.ok;
}
assert.ok(!trade([66,1],[],"0_0/k1"),"unstocked shop");
assert.ok(!trade([69,3]),"unaffordable");
assert.ok(!trade([],[69,1]),"no resale of unowned phones");
play.handle(person,{t:"staff_give",id:69,a:1});
assert.ok(notices.pop().includes("admins"));
play.handle(person,{t:"chest",c:0,rev:0,before:[{id:69}],items:[]});
assert.ok(replies.pop().refused,"cannot invent starter phones");
assert.ok(trade(ids.flatMap(id=>[id,1])));
assert.equal(person.coins,15);
assert.ok(trade([67,1]));
assert.equal(person.coins,0);
assert.ok(ac.holds(person,67,2));
assert.ok(!ac.holds(person,67,3));

// Saves aggregate counts. World and storage cells hold individual devices.
assert.equal(activate().op,"error","insufficient funds");
play.handle(person,{t:"save",data:{phoneNumber:"5550000123",ids,hi:ids.map(wireOf),amounts:[1,2,1,1]}});
assert.equal(person.save.phoneNumber,undefined,"cannot claim a number from a client save");
await play.saveAll();
assert.deepEqual(saved.amounts,[1,2,1,1]);
assert.deepEqual(saved.hi,ids.map(wireOf));
person=await connect();
assert.ok(ac.holds(person,67,2));
const chest=ids.map((id,x)=>({id,x,y:0,a:1}));
play.handle(person,{t:"chest",c:0,rev:0,items:chest});
assert.deepEqual(events.pop().items.map(i=>i.id),ids);
assert.ok(!ac.holds(person,69));
play.handle(person,{t:"chest",c:0,rev:1,items:[]});
assert.deepEqual(events.pop().items,[]);
for (const id of ids) {
  assert.ok(ac.holds(person,id));
  play.handle(person,{t:"drop",...pos,id,a:3,wear:10,inner:[{id:2}]});
  const {item}=events.pop();
  assert.equal(item.id,id);
  assert.equal(item.a,1);
  assert.equal(item.h,wireOf(id));
  assert.equal(item.inner,undefined);
  assert.equal(item.wear,undefined);
  play.handle(person,{t:"take",n:item.n});
  assert.equal(replies.pop().t,"took");
  assert.ok(ac.holds(person,id));
  play.handle(person,{t:"take",n:item.n});
  assert.equal(replies.pop().t,"take_denied");
}
assert.ok(trade([],ids.flatMap(id=>[id,1])));
assert.equal(person.coins,74);
assert.ok(!ac.holds(person,66) && ac.holds(person,67) && !ac.holds(person,68) && !ac.holds(person,69));
await play.saveAll();
assert.deepEqual(saved.ids,[67]);
assert.deepEqual(saved.amounts,[1]);
world.creative=true;
assert.equal(activate().op,"error","no purchase with Creative funds");
world.creative=false;
const number=activate().number;
assert.match(number,/^[2-9][0-9]{9}$/);
assert.equal(person.coins,74-linePrice);
play.handle(person,{t:"save",data:{ids:[67],hi:[wireOf(67)],amounts:[1],phoneNumber:"5550000123"}});
assert.equal(person.save.phoneNumber,number);
await play.saveAll();
assert.equal(saved.phoneNumber,number);
person=await connect();
assert.equal(person.phoneNumber,number,"saved line after reconnect");
assert.equal(activate().number,number);
assert.equal(person.coins,74-linePrice,"only charged once");
console.log("Line saved, spoofed number rejected and reconnect passed");
console.log("Phone prices, permissions, purchases, save/restore, storage, pickups and sales passed");
const displays=[645,646,647];
const money=person.coins;
assert.ok(trade(displays.flatMap(id=>[id,1])));
assert.equal(person.coins,money-25);
const contents=[67,...displays];
play.handle(person,{t:"save",data:{ids:contents,hi:contents.map(wireOf),amounts:[1,1,1,1]}});
await play.saveAll();
person=await connect();
for(const id of displays)assert.ok(ac.holds(person,id),"saved firework "+id);
console.log("Firework purchases, exact prices and reconnect passed");
const radio=651, wallet=person.coins;
assert.equal(wireOf(radio),generate("item/walkie_talkie"));
assert.ok(isItem(radio) && !isPhone(radio) && !weaponById(wireOf(radio)));
assert.ok(trade([radio,1]));
assert.equal(person.coins,wallet-12);
const single=[{id:radio,a:1,x:0,y:0}];
assert.ok(validShelfGrid(single,single));
play.handle(person,{t:"drop",...pos,id:radio,a:1});
const dropped=events.pop().item;
assert.equal(dropped.id,radio);
assert.ok(!ac.holds(person,radio));
play.handle(person,{t:"take",n:dropped.n});
assert.equal(replies.pop().t,"took");
assert.ok(ac.holds(person,radio));
const all=[...contents,radio];
play.handle(person,{t:"save",data:{ids:all,hi:all.map(wireOf),amounts:all.map(()=>1)}});
await play.saveAll();
person=await connect();
assert.ok(ac.holds(person,radio),"walkie retained");
assert.ok(trade([],[radio,1]));
assert.equal(person.coins,wallet-8);
console.log("Walkie-talkie purchase, storage, drop, pickup, reconnect and resale passed");
process.exit(0); // createPlay starts recurring world timers
