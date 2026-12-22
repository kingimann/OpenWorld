// Build on the existing Node service. Vendor SDK and runtime are downloaded
// directly from their publishers, verified, and never checked into Git.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, rmSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
const mode=process.env.EAC_MODE||"off";
if(mode==="off")process.exit(0);
if(!["staged","required"].includes(mode))throw Error("Unknown EAC_MODE");
if(process.platform!=="linux" || process.arch!=="x64")throw Error("Build the verifier manually for non-Linux development.");
const root=fileURLToPath(new URL(".",import.meta.url));
const dst=path.join(root,"vendor");
const dotnet=path.join(dst,"dotnet");
const runtime=path.join(dst,"package","Runtime");
const env={PATH:process.env.PATH,HOME:process.env.HOME,DOTNET_ROOT:dotnet,DOTNET_CLI_TELEMETRY_OPTOUT:"1",DOTNET_NOLOGO:"1"};
function run(cmd,...args){
  const result=spawnSync(cmd,args,{cwd:root,stdio:"inherit",env});
  if(result.status!==0)throw Error("Verifier dependency or build failed: "+path.basename(cmd));
}
async function extract(name,url,hash,dir,...members){
  const tmp=path.join(dst,name+".tgz");
  mkdirSync(dir,{recursive:true});
  if(!existsSync(tmp))run("curl","-fsSL","--proto","=https","--retry","3","--max-time","300","-o",tmp,url);
  const check=createHash(hash.length===128?"sha512":"sha256");
  for await(const chunk of createReadStream(tmp))check.update(chunk);
  if(check.digest("hex")!==hash){rmSync(tmp);throw Error("Invalid verifier dependency: "+name);}
  run("tar","-xzf",tmp,"-C",dir,...members);
  rmSync(tmp);
}
await extract("dotnet","https://builds.dotnet.microsoft.com/dotnet/Sdk/10.0.405/dotnet-sdk-10.0.405-linux-x64.tar.gz",
 "04194d97c08e371b9a91fa0617ad23dc6b228d3f7c776201c01af1433d569f95f3f30c88c6617c3bbc70f54eb8b4c4333a8b02bdb3ec80fb684dce54e2a37da5",dotnet);
await extract("eos","https://github.com/EOS-Contrib/eos_plugin_for_unity/releases/download/v6.3.2/com.playeveryware.eos-6.3.2.tgz",
 "c65ac9f8a1f9056cd9dd45868ef03c97dbf72f08bd8192519734da044a64c957",dst,
 "package/Runtime/EOS_SDK","package/Runtime/Linux/libEOSSDK-Linux-Shipping.so","package/Runtime/Linux/license.txt","package/Runtime/Linux/ThirdPartySoftwareNotice.txt");
run(path.join(dotnet,"dotnet"),"build","Verifier.csproj","-c","Release","--nologo","-p:EpicRuntime="+runtime,"-o","bin/live");
