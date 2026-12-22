import assert from "node:assert/strict";
import {mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {readRanges,sourceIP,vpnChecks} from "./vpn.js";
import {pcProof} from "./pc-proof.js";

const req={socket:{remoteAddress:"127.0.0.1"},headers:{"x-forwarded-for":"198.51.100.10, 192.0.2.25","cf-connecting-ip":"192.0.2.25"}};
assert.equal(sourceIP(req,{}),"127.0.0.1");
assert.equal(sourceIP(req,{RENDER:"true",OW_PROXY_HOPS:"1"}),"192.0.2.25");
assert.equal(sourceIP(req,{RENDER:"true",OW_PROXY_HOPS:"2"}),"");
assert.equal(sourceIP(req,{RENDER:"true"}),"");
assert.equal(sourceIP(req,{OW_PROXY_HOPS:"-1"}),"");
assert.throws(()=>readRanges("0.0.0.0/0","::/0"));
const dir=mkdtempSync(join(tmpdir(),"ow-net-"));
try {
  let now=1000;
  writeFileSync(join(dir,"vpn.json"),JSON.stringify({v4:"192.0.2.0/24",v6:"2001:db8::/32",updated:now}));
  const {denied,available}=vpnChecks({OW_VPN_DIR:dir},()=>now);
  assert(available());
  for(const sourceIP of ["192.0.2.1","::ffff:192.0.2.5","2001:db8:1::f"]){
    assert.match(denied({sourceIP},{blockVpn:true}),/blocks known VPN/);
    assert.equal(denied({sourceIP},{}),null);
  }
  const peer={sourceIP:"198.51.100.3"};
  assert.equal(denied(peer,{blockVpn:true}),null);
  assert.match(denied({},{blockVpn:true}),/current network/);
  now+=7*86400000;
  assert(!available());
  assert.match(denied(peer,{blockVpn:true}),/current network/);
  assert.equal(denied({},{}),null);
  const p=pcProof(()=>assert.fail("Unverified player received challenge"),{OW_PROOF_DIR:dir});
  assert(!p.enabled);
  p.handle({user:"test",authed:true},{t:"pc_start"});
} finally {rmSync(dir,{recursive:true,force:true});}
console.log("Verified entry tests passed.");
const render={RENDER:"true",OW_PROXY_HOPS:"edge"};
function peer(chain,client="192.0.2.25"){
  return sourceIP({headers:{"cf-ray":"test","cf-connecting-ip":client,"x-forwarded-for":chain}},render);
}
assert.equal(peer("198.51.100.10, 192.0.2.25, 172.64.1.1, 10.1.1.1"),"192.0.2.25");
assert.equal(peer("2001:db8::5, 2606:4700::1","2001:db8::5"),"2001:db8::5");
assert.equal(peer("192.0.2.25, 198.51.100.10, 172.64.1.1"),"");
assert.equal(peer("198.51.100.10"),"");
assert.equal(sourceIP(req,render),"");
