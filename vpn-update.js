import {readRanges} from "./vpn.js";
import {join} from "node:path";
import {mkdir,writeFile,rename} from "node:fs/promises";
const dir=process.env.OW_VPN_DIR;
if(!dir)throw Error("Set OW_VPN_DIR to a private server data folder.");
const root="https://raw.githubusercontent.com/X4BNet/lists_vpn/main/";
async function download(path){
  const res=await fetch(root+path,{signal:AbortSignal.timeout(20000),redirect:"error"});
  if(!res.ok)throw Error("Could not retrieve VPN data");
  const text=await res.text();
  if(text.length>4000000)throw Error("Unexpected response size");
  return text;
}
const [v4,v6,license]=await Promise.all(["output/vpn/ipv4.txt","output/vpn/ipv6.txt","README.md"].map(download));
readRanges(v4,v6);
if(v4.trim().split("\n").length<1000||v6.trim().split("\n").length<100||!license.includes("MIT License"))throw Error("Unexpected VPN source, review before installing.");
await mkdir(dir,{recursive:true});
await writeFile(join(dir,"X4BNet.md"),license);
const path=join(dir,"vpn.json");
await writeFile(path+".tmp",JSON.stringify({updated:Date.now(),v4,v6}));
await rename(path+".tmp",path);
console.log("Updated local VPN list from X4BNet (IPv4 and IPv6).");
