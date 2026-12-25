using System;
using System.Collections.Generic;
using System.Text.Json;
using System.Threading;
using System.Threading.Channels;
using System.Threading.Tasks;
using Epic.OnlineServices;
using Epic.OnlineServices.Platform;
using Epic.OnlineServices.AntiCheatServer;
using Epic.OnlineServices.AntiCheatCommon;
using Connect = Epic.OnlineServices.Connect;

// One trusted EOS session per game server. The only transport is the parent
// process's stdio. No public port, player logins, signing keys or database keys.
sealed class Verifier : IDisposable
{
    const string Product="2559f30e6a2748c990c35d025ebf6b27", Sandbox="69b8a565852b4a4baad22aa8ee98ea71";
    const string Live="77e80117732548f0a5b0b6781465a903", Game="xyza78912fvi8l9bUToVOm7KfBejIzHw";
    sealed class Peer {
        internal ProductUserId user;
        internal AntiCheatCommonClientPlatform platform;
        internal bool verified,registered,remote,failed;
    }
    sealed record Command(string op,long id,string user,string proof,string data,int platform=1,bool openworld=false);
    readonly Dictionary<long,Peer> peers=new();
    readonly Channel<Command> commands=Channel.CreateBounded<Command>(512);
    PlatformInterface platform;
    AntiCheatServerInterface ac;
    bool init,started;
    ulong alerts,status,messages;
    static void Emit(string op,long id=0,string data=null) => Console.WriteLine(JsonSerializer.Serialize(new {op,id,data}));
    static void Require(Result result) { if(result!=Result.Success) throw new InvalidOperationException(result.ToString()); }
    void Reject(long id)
    {
        if(!peers.TryGetValue(id,out var p)||p.failed)return;
        p.failed=true; Emit("reject",id);
    }
    public void Run()
    {
        var client=Environment.GetEnvironmentVariable("EOS_SERVER_ID");
        var secret=Environment.GetEnvironmentVariable("EOS_SERVER_SECRET");
        if(string.IsNullOrWhiteSpace(client)||client==Game||string.IsNullOrWhiteSpace(secret))throw new InvalidOperationException();
        var initOptions=new InitializeOptions{ProductName="OpenWorld",ProductVersion="1.0.4"};
        Require(PlatformInterface.Initialize(ref initOptions)); init=true;
        var options=new Options{ProductId=Product,SandboxId=Sandbox,DeploymentId=Live,IsServer=true,TickBudgetInMilliseconds=5,
            Flags=PlatformFlags.DisableOverlay,ClientCredentials=new ClientCredentials{ClientId=client,ClientSecret=secret}};
        platform=PlatformInterface.Create(ref options) ?? throw new InvalidOperationException();
        ac=platform.GetAntiCheatServerInterface() ?? throw new InvalidOperationException();
        var a=new AddNotifyClientActionRequiredOptions();
        alerts=ac.AddNotifyClientActionRequired(ref a,null,(ref OnClientActionRequiredCallbackInfo info)=>Reject(info.ClientHandle.ToInt64()));
        var s=new AddNotifyClientAuthStatusChangedOptions();
        status=ac.AddNotifyClientAuthStatusChanged(ref s,null,(ref OnClientAuthStatusChangedCallbackInfo info)=>{
            long id=info.ClientHandle.ToInt64();
            if(!peers.TryGetValue(id,out var p)||p.failed||!p.registered)return;
            if(info.ClientAuthStatus==AntiCheatCommonClientAuthStatus.RemoteAuthComplete)
            {
                if(!p.remote){p.remote=true;Emit("remote",id);}
            }
            else if(p.remote)Reject(id);
        });
        var m=new AddNotifyMessageToClientOptions();
        messages=ac.AddNotifyMessageToClient(ref m,null,(ref OnMessageToClientCallbackInfo info)=>{
            long id=info.ClientHandle.ToInt64();
            if(!peers.TryGetValue(id,out var p)||!p.registered||p.failed)return;
            if(info.MessageData.Count is <1 or >65536){Reject(id);return;}
            Emit("data",id,Convert.ToBase64String(info.MessageData.AsSpan()));
        });
        if(alerts==0||status==0||messages==0)throw new InvalidOperationException();
        var start=new BeginSessionOptions{RegisterTimeoutSeconds=60,ServerName="OpenWorld Playtest",EnableGameplayData=false};
        Require(ac.BeginSession(ref start));started=true;
        _=Task.Run(Read);
        Emit("ready");
        long pulse=Environment.TickCount64;
        while(!commands.Reader.Completion.IsCompleted)
        {
            for(int n=0;n<128 && commands.Reader.TryRead(out var cmd);n++)Dispatch(cmd);
            platform.Tick();
            if(Environment.TickCount64-pulse>=2000){Emit("pulse");pulse=Environment.TickCount64;}
            Thread.Sleep(8);
        }
    }
    async Task Read()
    {
        try
        {
            while(await Console.In.ReadLineAsync() is string line)
            {
                if(line.Length>90000)break;
                var cmd=JsonSerializer.Deserialize<Command>(line);
                if(cmd==null||cmd.id<=0)break;
                await commands.Writer.WriteAsync(cmd);
            }
        }
        finally {commands.Writer.TryComplete();}
    }
    void Dispatch(Command c)
    {
        long id=c.id;
        if(c.op=="close"){Remove(id);return;}
        if(c.op=="verify" && !peers.ContainsKey(id))
        {
            if(peers.Count>=512){Emit("reject",id);return;}
            var x=peers[id]=new Peer();
            try
            {
                if(c.platform is <1 or >3 || (!c.openworld && c.platform!=1)){Reject(id);return;}
                x.platform=(AntiCheatCommonClientPlatform)c.platform;
                var uid=ProductUserId.FromString(c.user);
                if(uid==null||!uid.IsValid()){Reject(id);return;}
                var token=new Connect.IdToken{ProductUserId=uid,JsonWebToken=c.proof};
                var check=new Connect.VerifyIdTokenOptions{IdToken=token};
                string expected=c.user;
                platform.GetConnectInterface().VerifyIdToken(ref check,null,(ref Connect.VerifyIdTokenCallbackInfo r)=>{
                    if(!peers.TryGetValue(id,out var current)||x!=current||x.failed)return;
                    if(r.ResultCode!=Result.Success || !r.IsAccountInfoPresent || r.AccountIdType!=(c.openworld ? ExternalAccountType.Openid : ExternalAccountType.Steam) ||
                       r.ProductId?.ToString()!=Product || r.SandboxId?.ToString()!=Sandbox || r.DeploymentId?.ToString()!=Live ||
                       r.ClientId?.ToString()!=Game || r.ProductUserId?.ToString()!=expected || r.AccountId==null)
                    {Reject(id);return;}
                    x.user=uid;x.verified=true;Emit(c.openworld?"openid":"verified",id,r.AccountId.ToString());
                });
            }
            catch(Exception){Reject(id);}
            return;
        }
        if(!peers.TryGetValue(id,out var p)||p.failed)return;
        if(c.op=="register" && p.verified && !p.registered)
        {
            var reg=new RegisterClientOptions{ClientHandle=new IntPtr(id),UserId=p.user,
                ClientPlatform=p.platform,ClientType=AntiCheatCommonClientType.ProtectedClient};
            p.registered=true;
            if(ac.RegisterClient(ref reg)!=Result.Success){p.registered=false; Reject(id);}
        }
        else if(c.op=="data" && p.registered)
        {
            var bytes=Convert.FromBase64String(c.data);
            if(bytes.Length is <1 or >65536){Reject(id);return;}
            var receive=new ReceiveMessageFromClientOptions{ClientHandle=new IntPtr(id),Data=new ArraySegment<byte>(bytes)};
            if(ac.ReceiveMessageFromClient(ref receive)!=Result.Success)Reject(id);
        }
        else Reject(id);
    }
    void Remove(long id)
    {
        if(!peers.Remove(id,out var p)||!p.registered)return;
        var opt=new UnregisterClientOptions{ClientHandle=new IntPtr(id)};
        Require(ac.UnregisterClient(ref opt));
    }
    public void Dispose()
    {
        foreach(long id in new List<long>(peers.Keys))Remove(id);
        if(started){var end=new EndSessionOptions();Require(ac.EndSession(ref end));}
        if(messages!=0)ac.RemoveNotifyMessageToClient(messages);
        if(status!=0)ac.RemoveNotifyClientAuthStatusChanged(status);
        if(alerts!=0)ac.RemoveNotifyClientActionRequired(alerts);
        platform?.Release();
        if(init)Require(PlatformInterface.Shutdown());
    }
    static int Main()
    {
        try {using var v=new Verifier();v.Run();return 0;}
        catch(Exception ex){Console.Error.WriteLine("EOS verifier stopped: "+ex.GetType().Name);return 1;}
    }
}
