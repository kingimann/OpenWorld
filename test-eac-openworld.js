import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import {createProtection} from "./eac.js";
import {epicSubject,openWorldIdentity} from "./eac-openworld.js";
import http from "node:http";
import {once} from "node:events";
let time=0;
const identity=openWorldIdentity({allow:"confirmed",now:()=>time});
const user={id:"00000000-0000-4000-8000-000000000001",confirmed:true};
const server=http.createServer((req,res)=>{if(!identity.route(req,res)){res.writeHead(404);res.end();}});
server.listen(0,"127.0.0.1");await once(server,"listening");
const query=t=>fetch("http://127.0.0.1:"+server.address().port+"/auth/eos/userinfo",{headers:{Authorization:"Bearer "+t}});
try{
const socket=()=>({readyState:1,inbox:[]});
const calls=[],worker=new EventEmitter();
worker.ready=true;worker.write=m=>{calls.push(m);return true;};
const g=createProtection({mode:"required",worker,identity,send:(w,m)=>w.inbox.push(m),fail:w=>{w.readyState=3;}});
const emit=(op,id,data)=>worker.emit("event",{op,id,data});
const proof={t:"eac_proof",user:"a".repeat(32),proof:"p".repeat(48)};
assert(!openWorldIdentity().enabled(user));
for(const bad of [{guest:true},{confirmed:false},{id:"a"}])assert.equal(g.start(socket(),{...user,...bad},2),false);
assert.equal((await query("bogus")).status,401);
for(const platform of [2,3,4]){
  const ws=socket(),wait=g.start(ws,user,platform),key=ws.inbox[0].ticket;
  const res=await query(key);
  assert.equal(res.status,200);
  const {sub,nickname}=await res.json();assert.equal(sub,epicSubject(user.id));assert(!nickname.includes(user.id));
  assert.equal((await query(key)).status,401);
  g.handle(ws,proof);
  const cmd=calls.at(-1);
  assert(cmd.openworld);assert.equal(cmd.platform,platform-1);
  emit("openid",cmd.id,sub);
  assert.equal(ws.inbox.at(-1).t,"eac_verified");
  g.handle(ws,{t:"eac_begin"});assert.equal(calls.at(-1).op,"register");
  assert(!ws.inbox.some(m=>m.t==="eac_ready"));
  emit("remote",cmd.id);assert(await wait);assert.equal(g.verifiedSteam(ws),undefined);
  g.handle(ws,{t:"eac_renew"});const next=ws.inbox.at(-1).ticket;assert(next&&next!==key);
  g.remove(ws);assert.equal((await query(next)).status,401);
}
for(const [op,id] of [["openid","wrong"],["verified","76561198000000000"],["remote",""]]){
 const ws=socket(),wait=g.start(ws,user,2);g.handle(ws,proof);emit(op,calls.at(-1).id,id);assert.equal(await wait,false);
}
const ws=socket(),wait=g.start(ws,user,2);time+=61000;
assert.equal((await query(ws.inbox[0].ticket)).status,401);g.remove(ws);assert.equal(await wait,false);
const steam=socket(),st=g.start(steam,user,1);assert(!steam.inbox[0].ticket);g.handle(steam,proof);
emit("openid",calls.at(-1).id,epicSubject(user.id));assert.equal(await st,false);
console.log("PASS protected itch accounts on three platforms, Steam separation, expiry, replay, wrong account, early entry, reconnect");
}finally{server.close();}
