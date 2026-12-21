import assert from "node:assert/strict";
import { readEdit, sendText, fullFor, occupancy, MAX_EDIT, PART, MAX_WORLD } from "./transfer.js";
function peer() { return {authed:true,bulk:true,room:"one"}; }
function parts(size, t="ui_update") {
  const text=JSON.stringify({t,data:"a".repeat(size-52)+"💡界".repeat(3)});
  const bytes=Buffer.from(text);
  const frames=[];
  for(let i=0;i<bytes.length;i+=PART) frames.push(Buffer.from("~1:"+i+":"+bytes.length+":"+bytes.toString("base64",i,i+PART)));
  return {text,frames};
}
for(const n of [20052,21154,65000,200000,MAX_EDIT]){
  const {text,frames}=parts(n);
  const c=peer();
  let m;
  for (const f of frames) {
    assert(!m); assert(f.length<=16384);
    m=readEdit(c,f,1);
  }
  assert.equal(JSON.stringify(m),text);
  assert(!c.upload);
}
const upload=peer(), large=parts(MAX_EDIT);
const batch=now=>{ let value; for(const f of large.frames) value=readEdit(upload,f,now); return value; };
assert(batch(0)); assert(batch(0));
assert.throws(()=>{batch(0); batch(0);},/rate exceeded/);
upload.upload=null;
assert(batch(2200));
const {frames}=parts(60000);
assert.throws(()=>readEdit(peer(),frames[1],1));
assert.throws(()=>readEdit({...peer(),room:null},frames[0],1));
assert.throws(()=>readEdit({...peer(),bulk:false},frames[0],1));
for(const f of [Buffer.from("~1:0:524289:QQ=="),Buffer.from("~1:0:20000:QQ=="), Buffer.from("~1:-1:20000:QQ==")])assert.throws(()=>readEdit(peer(),f,1));
for(const what of ["wrong-room","late","order","duplicate","wrong-size"]){
  const c=peer();assert.equal(readEdit(c,frames[0],1),null);
  if(what==="wrong-room")c.room="other";
  const f=what==="duplicate"? frames[0]:what==="order"?frames[2]:what==="wrong-size"?parts(59999).frames[1]:frames[1];
  assert.throws(()=>readEdit(c,f,what==="late"?16000:1));
}
const bad=peer(); assert.throws(()=>{for(const f of parts(20000,"s").frames)readEdit(bad,f,2);});
const sent=[];
const ws={client:peer(),send:t=>sent.push(t)};
const snapshot=JSON.stringify({t:"placed_world",items:Array.from({length:60},(_,id)=>({id,data:"abç".repeat(6000)}))});
assert(Buffer.byteLength(snapshot)>1048576);
sendText(ws,snapshot);
const all=[];
for(const part of sent) {
  const [v,p,s,b64]=part.split(":");
  assert.equal(v,"~1");assert.equal(+p,all.length*PART);assert.equal(+s,Buffer.byteLength(snapshot));
  all.push(Buffer.from(b64,"base64"));
}
assert.equal(Buffer.concat(all).toString(),snapshot);
let reason=0;sendText({...ws,bufferedAmount:MAX_WORLD+1,close:code=>{reason=code;}},snapshot);
assert.equal(reason,1009);
sent.length=0;sendText({...ws,client:{}},snapshot);assert.deepEqual(sent,[snapshot]);
const room={players:new Map([["one",{}]]),ghosts:new Map([["two",{}]]),max:2};
assert.equal(occupancy(room),2);assert(fullFor(room,"three"));assert(!fullFor(room,"two"));
room.ghosts.clear();assert(!fullFor(room,"three"));
console.log("transfer checks passed, ordered edits, UTF-8, partials, large snapshot, legacy, reserved rejoin");
