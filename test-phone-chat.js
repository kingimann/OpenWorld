import assert from "node:assert/strict";
import { createPlay } from "./play.js";
import { createAntiCheat } from "./anticheat.js";
const byUser=new Map(), publicTraffic=[], notices=[];
const env={servers:new Map(),byUser,parties:new Map(),partyOf:new Map(),rank:()=>0,
  send:(ws,msg)=>ws.push(structuredClone(msg)),broadcast:(_,msg)=>publicTraffic.push(msg),notice:(_,s)=>notices.push(s)};
const play=createPlay({...env,ac:createAntiCheat(env)});
function client(user) {
  const c={user,id:user,name:user,phoneNumber:"5550000000",authed:true,blocked:new Set(),ws:[]};
  byUser.set(user,c);act(c,"sync");return c;
}
function act(c,op,fields={}){play.handle(c,{t:"phone_chat",op,...fields});}
function last(c){return c.ws.at(-1);}
const a=client("A"),b=client("B"),c=client("C"),d=client("D");
play.handle(a,{t:"chat",ch:"whisper",mobile:true,to:b.user,text:"private"});
const direct=last(a).mid;
assert.ok(last(a).receipts && last(b).mid===direct);
const prior=a.ws.length;
act(d,"read",{ids:[direct]});act(d,"like",{mid:direct,liked:true});
assert.equal(a.ws.length,prior);
act(b,"received",{ids:[direct,direct]});
assert.equal(last(a).updates[0].delivered,1);
assert.equal(last(a).updates[0].seen,0);
act(b,"read",{ids:[direct]});
assert.equal(last(a).updates[0].seen,1);
act(b,"like",{mid:direct,liked:true});
assert.equal(last(a).updates[0].likes,1);assert.equal(last(b).updates[0].liked,true);
act(b,"like",{mid:direct,liked:false});
assert.equal(last(a).updates[0].likes,0);
b.blocked.add("A");
act(b,"like",{mid:direct,liked:true});assert.equal(last(a).updates[0].likes,0);
act(a,"create",{title:"Blocked",ids:["B","C"]});assert.equal(last(a).op,"error");
b.blocked.clear();a.nextGroup=0;
act(a,"create",{title:"  Night crew  ",ids:["B","C"]});
const group=last(a).group;
assert.ok(group && last(a).created);assert.equal(last(b).group,group);assert.equal(last(c).names.length,3);
assert.equal(last(c).title,"Night crew");assert.ok(!d.ws.some(p=>p.group===group));
act(d,"send",{group,text:"no"});assert.equal(last(d).op,"error");
act(a,"send",{group,text:"meet at garage",from:"B"});
const mid=last(b).mid;assert.equal(last(c).mid,mid);assert.equal(last(b).from,"A");
act(c,"received",{ids:[mid]});act(b,"read",{ids:[mid]});
assert.equal(last(a).updates[0].delivered,2);assert.equal(last(a).updates[0].seen,1);
act(c,"like",{mid,liked:true});act(b,"like",{mid,liked:true});
assert.equal(last(a).updates[0].likes,2);
act(c,"send",{group,text:"on my way",reply:mid});assert.equal(last(b).reply,mid);
act(b,"send",{group,text:"no leaked quote",reply:direct});assert.equal(last(c).reply,"");
const again=client("B");assert.ok(again.ws.some(p=>p.group===group && p.op==="group"));
assert.ok(!again.ws.some(p=>p.text));act(again,"leave",{group});assert.equal(last(again).op,"left");
act(again,"send",{group,text:"should fail"});assert.equal(last(again).op,"error");
const count=again.ws.length;act(a,"send",{group,text:"members only"});assert.equal(again.ws.length,count);
c.authed=false;act(a,"send",{group,text:"lost"});assert.equal(last(a).op,"error");
const bad=client("guest");bad.guest=true;act(bad,"create",{ids:["A"],title:"guest"});assert.deepEqual(bad.ws,[]);
d.phoneNumber=null;act(d,"create",{ids:["A"],title:"no line"});assert.ok(!d.ws.some(p=>p.created));
assert.deepEqual(publicTraffic,[]);assert.deepEqual(notices,[]);
console.log("PASS phone groups, direct and group receipts, toggled likes, membership, blocks, disconnects, privacy");
const e=client("E"),f=client("F"),h=client("H");
const pic="pic:"+Buffer.alloc(9600,247).toString("base64");
function image(art,mobile=true) {
  play.handle(e,{t:"chat",ch:"whisper",to:f.user,mobile,text:"At the garage 🚗💙",art});
}
image(pic);
assert.equal(last(f).text,"At the garage 🚗💙");assert.equal(last(f).art,pic);
assert.equal(last(e).art,pic);assert.ok(Buffer.byteLength(JSON.stringify(last(f)))<16384);
act(f,"read",{ids:[last(f).mid]});assert.equal(last(e).updates[0].seen,1);
const photoBefore=f.ws.length;
image("pic:abc");image(pic,false);image("gif:9");assert.equal(f.ws.length,photoBefore);
e.chatTokens=5;
act(e,"create",{ids:["F","H"],title:"Photos"});
const album=last(e).group;
act(e,"send",{group:album,text:"GIF",art:"gif:5"});
assert.equal(last(f).art,"gif:5");assert.equal(last(h).art,"gif:5");
act(e,"send",{group:album,text:"Photo",art:pic.slice(0,-1)+"!"});
assert.equal(last(e).op,"error");assert.equal(last(h).art,"gif:5");
h.blocked.add(e.user);
act(e,"send",{group:album,text:"Photo",art:pic});
assert.equal(last(f).art,pic);assert.equal(last(h).art,"gif:5");
assert.equal(last(e).total,1);
assert.ok(!a.ws.some(msg=>msg.art));assert.deepEqual(publicTraffic,[]);
console.log("PASS phone photo/GIF direct + group, emoji, visibility, packet bounds & authorization");
process.exit(0); // createPlay owns recurring world timers
