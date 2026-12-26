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
import {delegatedTrades} from './apparel-rpc.js';
const gate='fixture-gate-'.repeat(4);
const endpoint='https://fixture.invalid';
const key='fixture-key';
const rpcPath=endpoint+'/rest/v1/rpc/';
await assert.rejects(delegatedTrades(endpoint,key,''));
await assert.rejects(delegatedTrades(endpoint,key,gate,async()=>({ok:true,json:async()=>false})));
const adapter=await delegatedTrades(endpoint,key,gate,async(url,opt)=>{
  assert.equal(opt.redirect,'error');
  assert.equal(opt.headers.apikey,key);
  assert.equal(opt.headers['x-openworld-community'],gate);
  if(url===rpcPath+'apparel_ready'){
    assert(!opt.headers.authorization);
    return {ok:true,json:async()=>true};
  }
  assert.equal(url,rpcPath+'apparel_trade');
  assert.equal(opt.headers.authorization,'Bearer '+a);
  const body=JSON.parse(opt.body);
  assert(!('p_a' in body));
  assert.equal(body.p_b,b);
  return {ok:true,json:async()=>rpc({...body,p_a:a})};
});
assert.throws(()=>adapter('commit_apparel',{},'guest:test'));
assert.throws(()=>adapter('unknown',{},a));
if(process.env.PG_MODULE){
  const {PGlite}=await import(pathToFileURL(process.env.PG_MODULE));
  db=new PGlite();
  await db.exec("create role anon;create role authenticated;create role service_role;create table public.player_state(user_id uuid primary key,state jsonb not null default '{}',updated_at timestamptz default now());");
  const sql=await readFile(new URL('./migrations/apparel-trades.sql',import.meta.url),'utf8');
  await db.exec(sql);await db.exec(sql);
  await db.exec(`
    create schema auth;
    create function auth.uid() returns uuid language sql as $$select current_setting('fixture.actor',true)::uuid$$;
    create function auth.jwt() returns jsonb language sql as $$select jsonb_build_object('is_anonymous',current_setting('fixture.guest',true))$$;
    create schema openworld_private;
    create function openworld_private.check_gate() returns void language plpgsql as $$
    begin if current_setting('fixture.allowed',true) is distinct from 'yes' then raise exception 'Gate denied'; end if; end $$;
  `);
  const delegation=await readFile(new URL('./migrations/apparel-delegated.sql',import.meta.url),'utf8');
  await db.exec(delegation);await db.exec(delegation);
  await db.exec('set role anon');
  await assert.rejects(db.query('select public.apparel_ready()'),/Gate denied/);
  await db.exec("set fixture.allowed='yes'");
  assert.equal((await db.query('select public.apparel_ready() as ready')).rows[0].ready,true);
  const dummy='select public.apparel_trade(gen_random_uuid(),gen_random_uuid(),p_cancel=>true)';
  await assert.rejects(db.query(dummy),/permission denied/);
  await db.exec("reset role;set role authenticated;set fixture.allowed='no'");
  await assert.rejects(db.query(dummy),/Gate denied/);
  await db.exec("set fixture.allowed='yes'");
  await assert.rejects(db.query(dummy),/Account required/);
  await db.query("select set_config('fixture.actor',$1,false)",[a]);
  await db.exec("set fixture.guest='true'");
  await assert.rejects(db.query(dummy),/Account required/);
  await db.exec("set fixture.guest='false'");
  await assert.rejects(db.query("select public.commit_apparel(gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),p_cancel=>true)"),/permission denied/);
  await db.exec('reset role');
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
  await db.exec('set role authenticated');
  try{
    return (await db.query('select public.apparel_trade($1,$2,$3,$4,$5,$6,$7) as status',[args[0],...args.slice(2)])).rows[0].status;
  }finally{await db.exec('reset role');}
}
const w={id:"room",players:new Map()}, users=new Map();
const env={byUser:users,servers:new Map([[w.id,w]]),parties:new Map(),partyOf:new Map(),rank:()=>0,
  send:(ws,m)=>ws.msg.push(m),broadcast(){},notice(){},
  playerRpc:async (token,fn,args)=>{
    if(fn==="load_player_state"){
      const state=db ? (await db.query("select state from player_state where user_id=$1",[token])).rows[0].state : packs.get(token);
      return {data:structuredClone(state)};
    }
    assert(args.state._tradeCommit);
    if(db)await db.query("update player_state set state=$1 where user_id=$2",[args.state,token]);
    return {data:null};
  },
  tradeRpc:async(fn,p,token)=>{
    assert.equal(fn,'commit_apparel');
    assert.equal(token,a);
    const status=await adapter(fn,p,token);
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
// An ignored, blocked or expired exchange must never reach the commit adapter.
const offer=()=>{A.wearNext=0;trade(A,"offer",570,{to:b});return A.ws.msg.at(-1).seq;};
function closed(seq){
  for(const p of [A,B]){
    assert(!p.wearDeal);
    assert.equal(p.ws.msg.at(-1).t,"wear_closed");
    assert.equal(p.ws.msg.at(-1).seq,seq);
    assert.deepEqual(p.save.ids,packs.get(p.user).ids);
  }
  assert.equal(requests,0);
}
for(const [blocker,target] of [[A,b],[B,a]]){
  blocker.blocked=new Set([target]);
  const before=B.ws.msg.length;
  offer();assert.equal(A.ws.msg.at(-1).t,"wear_closed");
  assert.equal(B.ws.msg.length,before);assert(!A.wearDeal && !B.wearDeal);
  blocker.blocked.clear();
}
const declined=offer();trade(B,"cancel",571,{seq:declined});closed(declined);
const expired=offer();A.wearDeal.until=Date.now()-1;trade(B,"counter",571,{seq:expired});closed(expired);
// The normal five-second server sweep must release both idle players too.
const unattended=offer();A.wearDeal.until=Date.now()-1;
for(let i=0;i<65 && A.wearDeal;i++)await new Promise(done=>setTimeout(done,100));
closed(unattended);
const blocked=offer();trade(B,"counter",571,{seq:blocked});B.blocked.add(a);
trade(A,"accept",570,{seq:blocked,want:571});closed(blocked);B.blocked.clear();
const wrong=offer();trade(B,"counter",570,{seq:wrong});closed(wrong);
A.wearNext=0;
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
  const againA=await login(a), againB=await login(b);
  assert.deepEqual(againA.save.ids,[571]);assert.deepEqual(againB.save.ids,[570]);
  assert.equal(againA.save._tradeCommit,A.save._tradeCommit);
  assert.equal(againB.save._tradeCommit,B.save._tradeCommit);
  const op=randomUUID(), args={p_op:op,p_a:a,p_b:b,p_before_a:{},p_before_b:{},p_after_a:{_tradeCommit:op},p_after_b:{_tradeCommit:op}};
  assert.equal(await rpc(args),'refused');
  const cancel={p_a:a,p_b:b,p_op:randomUUID(),p_cancel:true};
  assert.equal(await rpc(cancel),'refused');
  assert.equal(await rpc({...cancel,p_cancel:false}),'refused');
  assert.equal((await db.query("select count(*)::int as n from apparel_receipts")).rows[0].n,3);
  await db.exec('set role service_role');
  assert.equal((await db.query("select public.commit_apparel(gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),p_cancel=>true) as result")).rows[0].result,'refused');
  await db.exec('reset role');
  await db.close();
}
console.log("PASS paired apparel commit, lost acknowledgement, disconnect and save ordering"+(db?", PostgreSQL migration, delegated permissions, reconnects, conflicts and stale save fence":""));
process.exit(0); // createPlay runs recurring timers.
