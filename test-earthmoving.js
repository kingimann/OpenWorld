// Two local sockets, stock room handlers, in-memory persistence.
import assert from "node:assert/strict";
import { once } from "node:events";
import WebSocket,{WebSocketServer} from "ws";
import {createVehicles} from "./vehicles.js";
import {createVoxel} from "./voxel.js";
const records=new Map();
const placed={list:(_,cat)=>[...records.values()].filter(r=>r.cat===cat),
  get:(_,id)=>records.get(id), put:(_,r)=>records.set(r.id,{...r}),ready:async()=>{}};
const w={id:"qa",map:"voxel",players:new Map(),placedLoaded:true};
const send=(ws,m)=>ws.send(JSON.stringify(m));
const ctx={servers:new Map([[w.id,w]]),placed,ac:{},send,rank:()=>1,
  broadcast:(_,m,except)=>{for(const c of w.players.values())if(c!==except)send(c.ws,m);}};
const vehicles=createVehicles(ctx),voxel=createVoxel({...ctx,canUse:vehicles.mayRide,earthworks:true,squareCuts:true,pressureStrokes:true});
const server=new WebSocketServer({host:"127.0.0.1",port:0});
await once(server,"listening");
server.on("connection",ws=>{
  const id="qa"+w.players.size;
  const c={ws,id,user:id,name:id,netId:w.players.size+1,room:w.id,state:{x:0,y:4,z:0}};
  w.players.set(id,c);
  vehicles.entered(c,w);
  ws.on("message",raw=>{
    const m=JSON.parse(raw);
    if(!voxel.handle(c,m)) vehicles.handle(c,m);
    ctx.broadcast(w,{t:"barrier"});
  });
});
const clients=[];
async function connect(){
  const ws=new WebSocket("ws://127.0.0.1:"+server.address().port);
  const msgs=[];ws.on("message",raw=>msgs.push(JSON.parse(raw)));
  await once(ws,"open"); clients.push({ws,msgs});
  return clients.at(-1);
}
const stop=setTimeout(()=>{throw Error("stalled test");},12000);
try{
  const a=await connect(),b=await connect();
  async function cmd(client,m){
    for(const peer of clients)peer.msgs.length=0;
    const events=clients.map(({ws})=>new Promise(resolve=>{
      const caught=raw=>{if(JSON.parse(raw).t==="barrier"){ws.off("message",caught);resolve();}};
      ws.on("message",caught);
    }));
    send(client.ws,m);await Promise.all(events);
  }
  const msg=(c,t)=>c.msgs.find(x=>x.t===t);
  const hello={t:"vox_hello",earth:1,squareCuts:true,pressure:true};
  await cmd(a,hello);assert.equal(msg(a,"vox_world").earth,1);
  await cmd(b,hello);assert.equal(msg(b,"vox_world").pressure,true);
  const journal=[];
  function logged(kind){
    const packet=msg(a,"vox_op");assert.ok(packet,JSON.stringify([a.msgs,b.msgs]));
    assert.deepEqual(packet,msg(b,"vox_op"));assert.equal(packet.q,journal.length+1);
    const op=Buffer.from(packet.o,"base64");assert.equal(op[0],kind);journal.push(op);
  }
  const rig={boom:.2,reach:2,height:1,swing:5,tilt:-43,rear:true};
  let last=0;
  for(const machine of [0,1,2,3]){
    const id="b0000000"+machine;
    const pos={id,k:6,machine,x:0,y:4,z:1,qw:1};
    await cmd(a,{t:"veh_place",...pos});
    const v=msg(a,"veh_place");assert.ok(v,JSON.stringify(a.msgs));
    assert.deepEqual(v,msg(b,"veh_place"));assert.ok(v.slot>last);last=v.slot;
    const tool={t:"vox_work",id,slot:v.slot,x:0,y:4,z:1,op:"rig",tool:rig,yaw:0};
    if(machine===3){
      const bytes=Buffer.alloc(16);bytes[0]=8;bytes.writeUInt16LE(250,2);
      for(const k of [4,8,12])bytes.writeFloatLE(.125,k);
      await cmd(b,{...tool,op:"fill",n:1,value:120});assert.ok(msg(b,"vox_refused"));
      await cmd(b,{t:"vox_op",o:bytes.toString("base64"),n:2});logged(8);
      await cmd(b,{...tool,op:"fill",value:120,n:3});logged(19);
      await cmd(a,{...tool,op:"grab"});assert.ok(msg(b,"vox_grab"));
      await cmd(b,{...tool,op:"grab"});assert.ok(msg(b,"vox_refused"));
      await cmd(a,{...tool,x:.10,tool:{tilt:-40}});assert.equal(msg(b,"vox_rig").x,.1);
    }else{
      await cmd(a,{t:"veh_key",...pos,op:"take"});
      await cmd(a,{t:"veh_enter",...pos,seat:0});assert.ok(msg(b,"veh_enter"),JSON.stringify(a.msgs));
      await new Promise(ok=>setTimeout(ok,60));
      await cmd(a,{t:"veh",...pos,e:1,fu:50});assert.equal(w.vehicles.get(id).e,1);
      await cmd(a,tool);assert.equal(msg(b,"vox_rig").tool.tilt,-43);
      await cmd(b,{...tool,op:"cut",value:64});assert.ok(msg(b,"vox_refused"));
      await cmd(a,{...tool,op:"cut",x:200,value:64});assert.ok(msg(a,"vox_refused"));
      await cmd(a,{...tool,op:"cut",value:64});logged(machine?15:14);
      await cmd(b,{...tool,op:"stroke",value:64});assert.ok(msg(b,"vox_refused"));
      await cmd(a,{...tool,op:"stroke",x:200,value:64});assert.ok(msg(a,"vox_refused"));
      if(machine===0){
        await cmd(b,{...hello,pressure:false});
        await cmd(a,{...tool,op:"stroke",value:64});assert.ok(msg(a,"vox_refused"));
        await cmd(b,hello);
      }
      await cmd(a,{...tool,op:"stroke",value:64});logged(machine?27:26);
      if(!machine){await cmd(a,{...tool,op:"push",value:64});logged(18);}
    }
    await cmd(a,{...tool,op:"pour",n:-9,value:8});logged(16);
    if(machine===3){
      await cmd(a,{...tool,op:"release"});assert.equal(msg(b,"vox_rig").pid,"");
      await cmd(b,{...tool,op:"grab"});assert.ok(msg(a,"vox_grab"));
      vehicles.left(w.players.get("qa1"),w);assert.ok(!w.vehicles.get(id).cartUser);
    } else await cmd(a,{t:"veh_exit",id});
  }
  delete w.voxel;delete w.vehicles;
  vehicles.entered(w.players.get("qa1"),w);
  assert.equal(w.vehicles.size,4);
  assert.deepEqual([...w.vehicles.values()].map(v=>[v.machine,v.slot]),[[0,1],[1,2],[2,3],[3,4]]);
  await cmd(b,hello);const replay=msg(b,"vox_world");
  assert.equal(replay.q,journal.length);assert.equal(replay.data,Buffer.concat(journal).toString("base64"));
  if(process.env.EARTH_QA_FILE) (await import("node:fs")).writeFileSync(process.env.EARTH_QA_FILE,Buffer.concat(journal));
  console.log("PASS: two WebSockets, 4 machines, seat/handle ownership, movement, cut, fill, dump, range, journal and reconnect",replay.q);
}finally{
  clearTimeout(stop);
  for(const c of clients)c.ws.terminate();
  server.close();
}
