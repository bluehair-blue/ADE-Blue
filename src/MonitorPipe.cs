using System.Diagnostics;
using System.IO.Pipes;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Json;

namespace AdeBlue;

// SessionId는 열 세션의 ID다.
sealed record MonitorRequest(string TargetType, string? ProjectId, string? SessionId, string RequestId)
{
    internal static MonitorRequest? FromArgs(string[] args)
    {
        string? Value(string key){int i=Array.IndexOf(args,key);return i>=0 && i+1<args.Length ? args[i+1] : null;}
        if(args.Contains("--exit"))return new("exit",null,null,Value("--request-id")??Guid.NewGuid().ToString("N"));
        var type=Value("--target-type") ?? (args.Contains("--monitor")?"monitor":null);
        return type is null ? null : new(type,Value("--project-id"),Value("--session-id"),
            Value("--request-id")??Guid.NewGuid().ToString("N"));
    }
}
sealed record MonitorAck(string? RequestId,bool Ok,string? Error,int ProcessId);

sealed class MonitorPipe
{
    internal readonly string Name, MutexName;
    static readonly JsonSerializerOptions Wire=new(JsonSerializerDefaults.Web);
    internal MonitorPipe(string? dataDirectory)
    {
        var scope=dataDirectory is null?"":"."+Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(dataDirectory.ToUpperInvariant())))[..16];
        MutexName=@"Local\AdeBlueDesktopWidget"+scope;
        Name="AdeBlue.Monitor."+WindowsIdentity.GetCurrent().User!.Value+"."+Process.GetCurrentProcess().SessionId+scope;
    }
    static async Task<T> Read<T>(Stream pipe,CancellationToken ct)
    {
        var bytes=new byte[16384];int n=0;
        while(n<bytes.Length){
            int count=await pipe.ReadAsync(bytes.AsMemory(n),ct);
            if(count==0)throw new EndOfStreamException();
            int end=Array.IndexOf(bytes,(byte)10,n,count);
            if(end>=0)return JsonSerializer.Deserialize<T>(bytes.AsSpan(0,end),Wire)??throw new InvalidDataException("빈 메시지입니다.");
            n+=count;
        }
        throw new InvalidDataException("메시지가 너무 큽니다.");
    }
    static Task Write<T>(Stream pipe,T value,CancellationToken ct) =>
        pipe.WriteAsync(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(value,Wire)+"\n"),ct).AsTask();

    // replied는 받아들인 요청의 답을 보낸 뒤에 부른다. 답보다 먼저 닫으면 요청한 쪽은 실패로 안다.
    internal async Task ListenAsync(Func<MonitorRequest,Task<MonitorAck>> dispatch,CancellationToken stop,Action<MonitorRequest>? replied=null)
    {
        try{
            while(!stop.IsCancellationRequested){
                var pipe=new NamedPipeServerStream(Name,PipeDirection.InOut,NamedPipeServerStream.MaxAllowedServerInstances,
                    PipeTransmissionMode.Byte,PipeOptions.CurrentUserOnly|PipeOptions.Asynchronous);
                try{await pipe.WaitForConnectionAsync(stop);}catch{pipe.Dispose();throw;}
                _=ServeAsync(pipe,dispatch,stop,replied);
            }
        }catch(OperationCanceledException) when(stop.IsCancellationRequested){}
    }
    static async Task ServeAsync(NamedPipeServerStream pipe,Func<MonitorRequest,Task<MonitorAck>> dispatch,CancellationToken stop,Action<MonitorRequest>? replied)
    {
        using(pipe)using(var deadline=CancellationTokenSource.CreateLinkedTokenSource(stop)){
            deadline.CancelAfter(TimeSpan.FromSeconds(60));
            MonitorRequest? accepted=null;
            try{
                MonitorAck ack;
                try{var request=await Read<MonitorRequest>(pipe,deadline.Token);ack=await dispatch(request);if(ack.Ok)accepted=request;}
                catch(Exception e){ack=new(null,false,e.Message,Environment.ProcessId);}
                await Write(pipe,ack,deadline.Token);
            }catch(IOException){}catch(OperationCanceledException){}catch(ObjectDisposedException){}
            finally{if(accepted is not null)replied?.Invoke(accepted);}
        }
    }
    internal async Task<MonitorAck> SendAsync(MonitorRequest request,int waitMs=15000,int deadlineMs=60000)
    {
        using var client=new NamedPipeClientStream(".",Name,PipeDirection.InOut,PipeOptions.Asynchronous|PipeOptions.CurrentUserOnly);
        using var deadline=new CancellationTokenSource(deadlineMs);
        await client.ConnectAsync(waitMs,deadline.Token);
        await Write(client,request,deadline.Token);
        var ack=await Read<MonitorAck>(client,deadline.Token);
        if(ack.RequestId!=request.RequestId)throw new IOException("요청과 확인 응답의 ID가 다릅니다.");
        return ack;
    }
    // 떠 있는 위젯에 종료를 요청한다. 떠 있지 않으면 새로 켜지 않고 끝난 것으로 답한다.
    // 화면이 멈춘 위젯은 연결만 받고 답하지 못하므로 연결과 답을 합쳐 waitMs까지만 기다린다.
    internal MonitorAck TrySendExit(MonitorRequest request,int waitMs=2500)
    {
        if(!Mutex.TryOpenExisting(MutexName,out var owner))return new(request.RequestId,true,null,0);
        owner.Dispose();
        return Task.Run(()=>SendAsync(request,waitMs,waitMs)).GetAwaiter().GetResult();
    }
    internal MonitorAck Open(MonitorRequest request,string? dataDirectory)
    {
        // Hold the startup gate only until the receiver exists. A sent request is never replayed here.
        using var gate=new Mutex(false,MutexName+".Startup");
        try{if(!gate.WaitOne(20000))throw new TimeoutException("위젯 시작 대기 시간이 지났습니다.");}catch(AbandonedMutexException){}
        try{
            if(!Mutex.TryOpenExisting(MutexName,out var owner)){
                // A long-lived host must not inherit the short-lived client's ACK output stream.
                var start=new ProcessStartInfo(Environment.ProcessPath!){UseShellExecute=true};
                if(Path.GetFileNameWithoutExtension(start.FileName).Equals("dotnet",StringComparison.OrdinalIgnoreCase))
                    start.ArgumentList.Add(typeof(Program).Assembly.Location);
                if(dataDirectory is not null){start.ArgumentList.Add("--data-directory");start.ArgumentList.Add(dataDirectory);}
                using var host=Process.Start(start)??throw new IOException("위젯을 시작할 수 없습니다.");
                var clock=Stopwatch.StartNew();
                while(!Mutex.TryOpenExisting(MutexName,out owner)){
                    if(host.HasExited || clock.ElapsedMilliseconds>10000)throw new IOException("위젯 시작을 확인할 수 없습니다.");
                    Thread.Sleep(30);
                }
            }
            owner?.Dispose();
        }finally{gate.ReleaseMutex();}
        return SendAsync(request).GetAwaiter().GetResult();
    }
    internal static string Format(MonitorAck ack)=>JsonSerializer.Serialize(ack,Wire);
}
