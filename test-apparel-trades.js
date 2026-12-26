// Optional PG_MODULE points to a local PGlite ESM entry for the SQL integration test.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {createPlay} from './play.js';
import {createAntiCheat} from './anticheat.js';
const [a,b]=[randomUUID(),randomUUID()];
const packs=new Map([[a,{ids:[570],amounts:[1]}],[b,{ids:[571],amounts:[1]}]]);
let db,receipt,requests=0;
if(process.env.PG_MODULE){
  const {PGlite}=await import(pathToFileURL(process.env.PG_MODULE));
  db=new PGlite();
  await db.exec("create role anon;create role authenticated;create role service_role;create table public.player_state(user_id uuid primary key,state jsonb not null default '{}',updated_at timestamptz default now());");
  const sql=await readFile(new URL('./migrations/apparel-trades.sql',import.meta.url),'utf8');
  await db.exec(sql);await db.exec(sql);
  for(const [id,state] of packs)await db.query("insert into player_state(user_id,state) values($1,$2)",[id,state]);
}
async function rpc(p){
  if(!db){
    if(receipt)return receipt;
    for(const k of ['a','b'])assert.deepEqual(p['p_before_'+k],packs.get(p['p_'+k]));
    for(const k of ['a','b'])packs.set(p['p_'+k],structuredClone(p['p_after_'+k]));
    return receipt='committed';
  }
  const args=['p_op','p_a','p_b','p_before_a','p_before_b','p_after_a','p_after_b','p_cancel'].map(k=>p[k]??(k==='p_cancel'?false:null));
  return (await db.query('select public.commit_apparel($1,$2,$3,$4,$5,$6,$7,$8) as status',args)).rows[0].status;
}
const w={id:"room",players:new Map()}, users=new Map();
const env={byUser:users,servers:new Map([[w.id,w]]),parties:new Map(),partyOf:new Map(),rank:()=>0,
  send:(ws,m)=>ws.msg.push(m),broadcast(){},notice(){},
  playerRpc:async (token,fn,args)=>{
    if(fn==="load_player_state")return {data:structuredClone(packs.get(token))};
    assert(args.state._tradeCommit);
    return {data:null};
  },
  tradeRpc:async(fn,p)=>{
    assert.equal(fn,'commit_apparel');
    const status=await rpc(p);
    if(++requests===1)throw Error("Dropped acknowledgement");
    return status;
  }};
const ac=createAntiCheat(env), play=createPlay({...env,ac});
async function login(id){
  const p={ws:{OPEN:1,readyState:1,msg:[]},authed:true,token:id,user:id,id,room:w.id,hp:100,state:{x:0,y:0,z:0}};
  users.set(id,p);w.players.set(id,p);assert(await play.signedIn(p));return p;
}
const A=await login(a),B=await login(b);
const trade=(p,action,id,args)=>play.handle(p,{t:'wear_trade',action,id,...args});
trade(A,"offer",570,{to:b});
const seq=A.ws.msg.at(-1).seq;
trade(B,"counter",571,{seq});
trade(A,"accept",570,{seq,want:571});
assert(A.tradeBusy && B.tradeBusy);
assert(!A.ws.msg.some(m=>m.t==="wear_done"));
await Promise.all([play.offline(A),play.offline(B)]);
assert.equal(requests,2);
assert.deepEqual(A.save.ids,[571]);assert.deepEqual(B.save.ids,[570]);
assert(A.ws.msg.some(m=>m.t==="wear_done"));
assert.equal(A.save._tradeCommit,B.save._tradeCommit);
if(db){
  for(const [id,want] of [[a,571],[b,570]]){
    const saved=(await db.query("select state from player_state where user_id=$1",[id])).rows[0].state;
    assert.deepEqual(saved.ids,[want]);
    await assert.rejects(db.query("update player_state set state='{}' where user_id=$1",[id]),/revision changed/);
  }
  const op=randomUUID(), args={p_op:op,p_a:a,p_b:b,p_before_a:{},p_before_b:{},p_after_a:{_tradeCommit:op},p_after_b:{_tradeCommit:op}};
  assert.equal(await rpc(args),'refused');
  const cancel={p_a:a,p_b:b,p_op:randomUUID(),p_cancel:true};
  assert.equal(await rpc(cancel),'refused');
  assert.equal(await rpc({...cancel,p_cancel:false}),'refused');
  assert.equal((await db.query("select count(*)::int as n from apparel_receipts")).rows[0].n,3);
  await db.close();
}
console.log("PASS paired apparel commit, lost acknowledgement, disconnect and save ordering"+(db?", PostgreSQL migration, conflicts and stale save fence":""));
process.exit(0); // createPlay runs recurring timers.
