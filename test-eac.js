import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import {setImmediate as tick} from "node:timers/promises";
import {createProtection,ownsLinkedPlaytest} from "./eac.js";

const user={id:"00000000-0000-4000-8000-000000000001"};
const steamId="76561198000000000";
const proof={t:"eac_proof",user:"a".repeat(32),proof:"p".repeat(48)};
const packet={t:"eac_data",more:false,data:"AQID"};
const socket=()=>({readyState:1,inbox:[]});
function fixture({mode="required",verify=async(u,s)=>u===user.id&&s===steamId,timeout=1200}={}){
  const worker=new EventEmitter(),calls=[];
  worker.ready=true;worker.write=m=>{calls.push(m);return true;};
  const g=createProtection({mode,worker,verify,timeout,
    send:(ws,m)=>ws.inbox.push(m),fail:(ws,msg)=>{ws.reason=msg;ws.readyState=3;}});
  const emit=(op,id,data)=>worker.emit("event",{op,id,data});
  const join=ws=>{
    const wait=g.start(ws,user,1);g.handle(ws,proof);
    const id=calls.at(-1).id;emit("verified",id,steamId);
    return {id,wait};
  };
  return {g,worker,calls,emit,join};
}
assert.equal(fixture({mode:"off"}).g.start(socket(),user,0),true);
assert.equal(fixture({mode:"staged"}).g.start(socket(),user,0),true);
assert.throws(()=>fixture({mode:"require"}));
{
  const {g,worker}=fixture();
  for(const v of [0,null,undefined,true,"1",2])assert.equal(g.start(socket(),user,v),false);
  assert.equal(g.start(socket(),{...user,guest:true},1),false);
  worker.ready=false;assert.equal(g.start(socket(),user,1),false);
}
{
  const {g,join,emit,calls,worker}=fixture();
  const a=socket(),b=socket(),one=join(a),two=join(b);
  await tick();
  for(const ws of [a,b]){
    assert.deepEqual(ws.inbox.map(m=>m.t),["eac_challenge","eac_verified"]);
    g.handle(ws,{t:"eac_begin"});g.handle(ws,packet);
  }
  assert.notEqual(one.id,two.id);
  assert.deepEqual(calls.slice(-4).map(m=>m.op),["register","data","register","data"]);
  emit("data",one.id,Buffer.alloc(65536,7).toString("base64"));
  assert.equal(a.inbox.length,10);assert.equal(b.inbox.length,2);
  for(const m of a.inbox.slice(2))g.handle(a,m);
  assert.equal(calls.at(-1).id,one.id);assert.equal(Buffer.from(calls.at(-1).data,"base64").length,65536);
  emit("remote",two.id);assert.equal(await two.wait,true);assert.equal(a.inbox.at(-1).t,"eac_data");
  emit("remote",one.id);assert.equal(await one.wait,true);
  emit("reject",one.id);assert.equal(a.readyState,3);assert.ok(g.has(b));
  const c=socket(),three=join(c);
  emit("remote",one.id);await tick();assert.equal(c.inbox.at(-1).t,"eac_verified");
  g.remove(c);assert.equal(await three.wait,false);
  worker.ready=false;worker.emit("lost");assert.equal(b.readyState,3);
}
{
  const {g,join}=fixture({verify:async()=>false});
  const ws=socket(),j=join(ws);assert.equal(await j.wait,false);
  assert.match(ws.reason,/linked Steam/);assert.equal(ws.inbox.length,1);
}
{
  const {g,join}=fixture({verify:async()=>{throw Error("private detail");}});
  const ws=socket(),j=join(ws);assert.equal(await j.wait,false);assert.doesNotMatch(ws.reason,/private detail/);
}
{
  const {g,join,emit}=fixture({timeout:20});
  const a=socket();assert.equal(await g.start(a,user,1),false);assert.match(a.reason,/timed out/);
  const b=socket(),j=join(b);g.remove(b);emit("remote",j.id);
  assert.equal(await j.wait,false);assert.equal(b.inbox.length,1);
}
for(const bad of [{t:"eac_ready"},proof,{...packet,more:true},{...packet,data:"?"},{...packet,data:""},{...packet,more:"false"}]){
  const {g,join}=fixture();const a=socket(),j=join(a);await tick();g.handle(a,{t:"eac_begin"});g.handle(a,bad);
  assert.equal(await j.wait,false);assert.equal(a.readyState,3);
}
{
  const settings={apiKey:"test",playtestId:"5930730",edgeToken:"test"};
  for(const [matches,ownsapp,expected] of [[false,true,false],[true,false,false],[true,true,true],[true,"true",false]]){
    let calls=0;
    const ok=await ownsLinkedPlaytest({url:"https://example.invalid"},user.id,steamId,settings,async(url,opts)=>{
      ++calls;
      if(calls===1)assert.deepEqual(JSON.parse(opts.body),{action:"verify",user:user.id,steamId});
      else {assert.equal(new URL(url).searchParams.get("appid"),"5930730");assert.equal(new URL(url).searchParams.get("steamid"),steamId);}
      return {ok:true,json:async()=>calls===1?{matches}:{appownership:{ownsapp}}};
    });
    assert.equal(ok,expected);assert.equal(calls,matches?2:1);
  }
}
console.log("PASS EAC protected admission, linked ownership, isolation, disconnects, timeout and worker failure");
