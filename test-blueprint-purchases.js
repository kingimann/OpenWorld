// Real handlers with an in-memory RPC contract. No socket, account or database.
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { createBuild } from "./build.js";
import { createPlay } from "./play.js";
import { createPlaced } from "./placed.js";
import { createAntiCheat } from "./anticheat.js";
import { createBlueprintStore } from "./blueprint-store.js";

const tick = () => new Promise(resolve => setImmediate(resolve));
const request = { t:"build_house", op:"a".repeat(32), plan:"pine", mode:"survival", x:9,y:0,z:0,ry:0 };
function database() {
  return { pack:{ids:[4,5,9],amounts:[80,20,10],worn:[11]}, rows:[], receipts:new Map(), saves:0 };
}
async function boot(db, mode="normal") {
  const replies=[], events=[], notes=[];
  const ws={ OPEN:1,readyState:1,close(){ this.readyState=3; } };
  const c={ ws,id:"a",user:"buyer",token:"signed-in",room:"town",hp:100,state:{x:0,y:0,z:0} };
  const w={id:c.room,owner:c.user,players:new Map([[c.id,c]])};
  const env={servers:new Map([[w.id,w]]),byUser:new Map([[c.user,c]]),rank:()=>0,
    send:(_,m)=>{notes.push(m);if(m.t==="build_house_result")replies.push(m);},broadcast:(_,m)=>events.push(m),
    parties:new Map(),partyOf:new Map(),notice(){}};
  const ac=createAntiCheat(env);
  let release;
  async function blueprintRpc(fn,args) {
    assert.equal(fn,"commit_blueprint");
    const {p_request,p_op,p_attempt,p_cancel,p_before,p_after,p_rows}=args;
    const known=db.receipts.get(p_op);
    if(known) return known.p_request!==p_request ? "conflict" : known.cancelled ? "refused" :
      known.p_attempt===p_attempt ? "committed" : "replay";
    if(!p_attempt) return mode==="no-rpc" ? null : "new";
    if(p_cancel) { db.receipts.set(p_op,{p_request,cancelled:true}); return "refused"; }
    if(mode==="lost-request") { db.late=args; throw Error("request dropped"); }
    if(mode==="pause" || mode==="pause-refuse") await new Promise(resolve=>{release=resolve;});
    if(mode==="pause-refuse") return "refused";
    if(!isDeepStrictEqual(db.pack,p_before)) return "stale";
    assert.equal(p_after._houseCommit,p_attempt);
    db.pack=structuredClone(p_after);
    db.rows.push(...structuredClone(p_rows));
    db.receipts.set(p_op,{p_attempt,p_request});
    if(mode==="lost-reply") throw Error("acknowledgement dropped");
    return "committed";
  }
  const playerRpc=async (_,fn,args)=>{
    if(fn==="load_player_state") return {data:structuredClone(db.pack)};
    assert.equal(fn,"save_player_state");
    if(args.state._houseCommit!==db.pack._houseCommit) return {error:"old save"};
    db.pack=structuredClone(args.state);
    db.saves++;
    return {data:null};
  };
  const placed=createPlaced({...env,secretCall:async fn=>{assert.equal(fn,"load_placed");return db.rows;}});
  await placed.ready(w);
  const play=createPlay({...env,ac,playerRpc,blueprintRpc});
  await play.signedIn(c);
  assert.equal(c.playerLoad,"ready");
  const build=createBuild({...env,placed,ac,blueprint:play.blueprint,exchange:play.craft});
  const ask=(changes={})=>build.handle(c,{...request,...changes});
  return {c,w,events,replies,ask,play,placed,release:()=>release(),blueprintRpc,build,env,notes};
}

for (const mode of ["normal","lost-reply"]) {
  const db=database(), first=await boot(db,mode);
  first.ask();first.ask();await tick();
  assert.equal(first.replies[0]?.ok,true,JSON.stringify(first.replies));
  assert.deepEqual(db.pack.amounts,[59,18,9]);
  const count=db.rows.length;
  assert.ok(count>1);
  assert.equal(first.events.length,count);
  assert.equal(first.placed.list(first.w).length,count);
  const second=await boot(db);
  second.ask();await tick();
  assert.equal(second.replies[0]?.ok,true);
  second.ask({x:12});await tick();
  assert.equal(second.replies.at(-1).ok,false);
  assert.equal(second.events.length,0);
  assert.equal(db.rows.length,count);
  assert.deepEqual(db.pack.amounts,[59,18,9]);
}
// A graded purchase stores the finish, scaled health and entire bill together.
{
  const db=database();
  db.pack.amounts=[70,80,12];
  const first=await boot(db);
  first.ask({plan:"fort",grade:0,parts:[]});
  await tick();
  assert.equal(first.replies[0]?.ok,true);
  assert.deepEqual(db.pack.amounts,[8,9,3]);
  assert.equal(db.rows.length,17);
  const restarted=await boot(db);
  const walls=restarted.placed.list(restarted.w,"build").filter(r=>r.kind==="Slit wall");
  assert.equal(walls.length,3);
  for (const wall of walls) {
    assert.equal(JSON.parse(wall.data).grade,7);
    assert.equal(JSON.parse(wall.state).hp,1500);
  }
  restarted.ask({plan:"fort"});
  await tick();
  assert.equal(restarted.replies[0]?.ok,true);
  assert.deepEqual(db.pack.amounts,[8,9,3]);
  assert.equal(db.rows.length,17);
}
for (const mode of ["no-rpc","lost-request"]) {
  const db=database(), check=await boot(db,mode);
  check.ask();await tick();
  assert.equal(check.replies[0]?.ok,false);
  assert.equal(check.c.ac.ledger.get(4),80);
  assert.deepEqual(check.c.save.amounts,[80,20,10]);
  assert.equal(check.w.blueprintBusy,undefined);
  if(db.late) assert.equal(await check.blueprintRpc("commit_blueprint",db.late),"refused");
  assert.equal(db.rows.length,0);
}
{
  const db=database(), check=await boot(db);
  db.pack.amounts[0]=44;
  check.ask();await tick();
  assert.equal(check.c.ws.readyState,3);
  assert.equal(db.rows.length,0);
  assert.equal(db.pack.amounts[0],44);
  assert.equal(check.replies.length,0);
}
{
  const db=database(), check=await boot(db,"pause");
  check.ask();await tick();
  assert.equal(check.events.length,0);
  const flush=check.play.saveAll();
  await tick();
  assert.equal(db.saves,0);
  check.release();
  await flush;
  assert.equal(db.saves,1);
  assert.deepEqual(db.pack.amounts,[59,18,9]);
  assert.ok(db.pack._houseCommit);
  const marker=db.pack._houseCommit;
  check.play.handle(check.c,{t:"save",user:check.c.user,data:{ids:[4,5,9],amounts:[59,18,9],_houseCommit:"fake"}});
  await check.play.saveAll();
  assert.equal(db.pack._houseCommit,marker);
  assert.equal(db.saves,2);
}
for (const mode of ["pause","pause-refuse"]) {
  const db=database(), check=await boot(db,mode);
  const {c,w,play,placed,build,env,notes}=check;
  const original=structuredClone(db.pack);
  const items=[{id:4,a:2}];
  const ground=play.spawnItem(w,4,2,c.state);
  const bag=play.spawnBag(w,c.state,"Test",items);
  const box=placed.put(w,{id:"box",cat:"build",kind:"Storage box",owner:c.user,
    x:0,y:0,z:1,state:JSON.stringify({rev:1,items})});
  check.ask();
  await tick();
  assert.equal(build.isReserved(w),true);
  assert.equal(build.isReserved(undefined),false);
  assert.equal(build.isReserved({id:"other",owner:"different"}),false);
  const latest=()=>notes.at(-1);
  const before=structuredClone(c.ac.ledger);
  play.handle(c,{t:"take",n:ground});
  assert.equal(latest().t,"take_denied");
  assert.equal(w.play.items.size,1);
  play.handle(c,{t:"chest",c:1,rev:0,items});
  assert.equal(latest().refused,true);
  assert.equal(w.play.chests.size,0);
  play.handle(c,{t:"bag_set",b:bag,rev:1,items:[]});
  assert.equal(latest().t,"bag");
  assert.equal(latest().refused,true);
  assert.equal(w.play.bags.size,1);
  build.handle(c,{t:"build_box",id:box.id,rev:1,items:[]});
  assert.equal(latest().t,"build_state");
  assert.equal(latest().refused,true);
  assert.deepEqual(JSON.parse(box.state).items,items);
  play.handle(c,{t:"ping",c:45});
  assert.equal(latest().t,"pong");
  play.handle(c,{t:"save",data:original});
  play.handle(c,{t:"drop",x:0,y:0,z:1,id:4,a:2});
  assert.equal(w.play.items.size,1);
  assert.deepEqual(c.ac.ledger,before);
  assert.deepEqual(c.save.amounts,[59,18,9]);
  c.ws.close();
  const final=play.offline(c);
  const next={user:c.user,id:"again",token:"another",ws:{OPEN:1,readyState:1}};
  env.byUser.set(c.user,next);
  const restoring=play.signedIn(next);
  await tick();
  assert.equal(next.playerLoad,"pending");
  assert.equal(db.saves,0);
  // A server id can change while the same persisted world is reopened.
  const reopened={id:"reopened",owner:w.owner,players:new Map()};
  env.servers.delete(w.id);
  env.servers.set(reopened.id,reopened);
  await placed.ready(reopened);
  assert.equal(build.isReserved(reopened),true);
  check.release();
  assert.equal(await final,true);
  assert.equal(await restoring,true);
  assert.equal(build.isReserved(reopened),false);
  const committed=mode==="pause";
  const amounts=committed?[59,18,9]:[80,20,10];
  assert.deepEqual(next.save.amounts,amounts);
  assert.deepEqual(db.pack.amounts,amounts);
  assert.equal(next.ac.ledger.get(4),amounts[0]);
  assert.equal(placed.list(reopened).length,committed?8:1);
}
console.log("Pending purchase blocks inventory transfers. Reopened world and reconnect wait for commit or refund.");
{
  // The DB may stay unreachable after processing a successful transaction.
  // Only the original attempt may be resolved, never submit it a second time.
  const c={user:"buyer",ws:{close(){this.closed=true;}},save:{},blueprintBase:{}};
  const playerWrites=new Map(), calls=[];
  let published=0, completed;
  const store=createBlueprintStore({
    retryMs:5,playerWrites,canSave:()=>true,craft:()=>true,stamp(){},
    rpc:async (_,args)=>{calls.push(args);return calls.length>2?"committed":null;}
  });
  store.commit(c,{},[],[],()=>published++,status=>{completed=status;});
  await tick();
  assert.equal(c.ws.closed,true);
  assert.equal(store.pending(c.user),true);
  assert.equal(store.pending("someone else"),false);
  assert.equal(published,0);
  assert.equal(completed,undefined);
  await new Promise(resolve=>setTimeout(resolve,25));
  assert.equal(published,1);
  assert.equal(store.pending(c.user),false);
  assert.equal(completed,"recovered");
  assert.deepEqual(calls.map(a=>!!a.p_cancel),[false,true,true]);
  assert.equal(new Set(calls.map(a=>a.p_attempt)).size,1);
}
console.log("Paid blueprint handlers passed: restart, duplicate, conflict, stale pack, upload fence, RPC failure, lost acknowledgement and delayed request.");
process.exit(0);
