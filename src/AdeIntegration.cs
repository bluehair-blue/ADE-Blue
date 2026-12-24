using System.Diagnostics;
using System.Text.Json;
using System.Text;

namespace AdeBlue;

sealed record AdeIntegration(string AppRoot, string MonitorUrl, string Launcher, string? Project, string RuntimeDir)
{
    // data/ade-integration.json의 경로가 사라져 설정으로 바꿔 읽었으면 그 안내. 그 파일을 그대로 썼거나 파일이 없으면 null이다.
    internal string? Warning { get; init; }
    internal static Action<string> Warn = message => Console.Error.WriteLine(message);
    static string? warned;
    internal static AdeIntegration? Read(string root,WidgetSettings? settings=null)
    {
        // data/ade-integration.json이 있으면 그것을 먼저 쓴다(설정 파일이 생기기 전의 설치). 없으면 저장소의 ADE 폴더와 설정의 포트·런타임으로 정한다.
        // 설정은 필요할 때만 읽어, 옛 파일로 도는 설치가 깨진 settings.json에 막히지 않게 한다.
        WidgetSettings Settings() => settings??=WidgetSettings.Read(root);
        var file=Path.Combine(root,"data","ade-integration.json");
        var ade=Path.Combine(root,"ADE");var ownLauncher=Path.Combine(ade,"start-pi.cmd");
        AdeIntegration FromSettings() => Checked(ade,ownLauncher,$"http://127.0.0.1:{Settings().Port}/monitor.html",null,Settings().RuntimeDir);
        if(!File.Exists(file))return Directory.Exists(ade)?FromSettings():null;
        using var doc=JsonDocument.Parse(File.ReadAllText(file));var value=doc.RootElement;
        if(!value.TryGetProperty("enabled",out var enabled)||!enabled.GetBoolean())return null;
        var app=value.GetProperty("appRoot").GetString()!;var launcher=value.GetProperty("launcher").GetString()!;
        // 폴더를 옮기거나 이름을 바꾼 경우다. 적힌 경로가 있으면 저장소 밖이어도 사용자가 고른 것이므로 그대로 쓴다.
        // 저장소의 ADE에도 실행기가 없으면 바꿔 봐야 열 수 없으니 적힌 값대로 두고 원래의 오류를 낸다.
        if((!Directory.Exists(app)||!File.Exists(launcher))&&File.Exists(ownLauncher)){
            var missing=Directory.Exists(app)?launcher:app;
            var warning=$"data/ade-integration.json의 경로({missing})가 없어 settings.json으로 전환합니다. 경로를 갱신하려면 Deploy-AdeIntegration.ps1 -SetPaths를 실행하세요.";
            // 관제 창이 이 함수를 되풀이해 부르므로 같은 안내는 한 번만 낸다.
            if(warned!=warning){warned=warning;Warn(warning);}
            return FromSettings() with { Warning=warning };
        }
        var project=value.TryGetProperty("project",out var p)?p.GetString():null;
        var runtime=value.TryGetProperty("runtimeDir",out var configuredRuntime)&&configuredRuntime.ValueKind!=JsonValueKind.Null?configuredRuntime.GetString():Settings().RuntimeDir;
        return Checked(app,launcher,value.GetProperty("monitorUrl").GetString()!,project,runtime);
    }
    static AdeIntegration Checked(string appRoot,string launcherPath,string address,string? project,string? runtime)
    {
        var app=Path.GetFullPath(appRoot);
        var launcher=Path.GetFullPath(launcherPath);
        if(!Directory.Exists(app))throw new InvalidDataException("ADE 앱 폴더가 없습니다.");
        if(!launcher.StartsWith(app+Path.DirectorySeparatorChar,StringComparison.OrdinalIgnoreCase)||Path.GetFileName(launcher)!="start-pi.cmd")throw new InvalidDataException("ADE Pi 실행 경로를 확인하세요.");
        if(!Uri.TryCreate(address,UriKind.Absolute,out var uri)||uri.Scheme!="http"||!uri.IsLoopback||uri.Port is <1 or >65535||uri.AbsolutePath!="/monitor.html"||!string.IsNullOrEmpty(uri.UserInfo))throw new InvalidDataException("ADE 모니터는 로컬 monitor.html 주소여야 합니다.");
        if(string.IsNullOrWhiteSpace(runtime)||!Path.IsPathFullyQualified(runtime))throw new InvalidDataException("ADE 런타임 절대 경로를 확인하세요.");
        return new(app,uri.AbsoluteUri,launcher,string.IsNullOrWhiteSpace(project)?null:project,Path.GetFullPath(runtime));
    }
    internal MonitorTarget Target()
    {
        var uri=new Uri(MonitorUrl);
        return new(uri.GetLeftPart(UriPartial.Authority),"project-ade",AppRoot,uri.PathAndQuery);
    }
    // Match only the same project folder; never guess from a display name.
    internal static string? FindProject(string json,string projectPath)
    {
        static string Normalize(string value) => Path.TrimEndingDirectorySeparator(Path.GetFullPath(value));
        var target=Normalize(projectPath);
        using var doc=JsonDocument.Parse(json);
        var matches=new List<string>();
        foreach(var item in doc.RootElement.GetProperty("projects").EnumerateArray()) {
            if(!item.TryGetProperty("path",out var path)||path.ValueKind!=JsonValueKind.String ||
               !item.TryGetProperty("id",out var id)||id.ValueKind!=JsonValueKind.String)continue;
            try {
                var folder=path.GetString();var value=id.GetString();
                if(!string.IsNullOrWhiteSpace(folder)&&!string.IsNullOrWhiteSpace(value)&&
                   Path.IsPathFullyQualified(folder)&&string.Equals(Normalize(folder),target,StringComparison.OrdinalIgnoreCase))matches.Add(value);
            } catch(ArgumentException) { }
        }
        if(matches.Count>1)throw new InvalidOperationException("같은 경로의 ADE 프로젝트가 여러 개입니다. ADE 프로젝트 목록에서 직접 선택하세요.");
        return matches.Count==1?matches[0]:null;
    }
    internal ProcessStartInfo LaunchInfo(string? selectedProject=null)
    {
        var project=Project??selectedProject;
        // cmd's quoted /c form is used only with a validated, local fixed-name launcher.
        // Keep shell metacharacters out of both paths and the opaque project ID.
        if(Launcher.IndexOfAny(['"','%','!','&','|','<','>','^','\r','\n'])>=0)throw new InvalidDataException("Pi 실행 경로에 지원하지 않는 문자가 있습니다.");
        if(project is not null && (project.Length>128||project.Any(c=>!char.IsAsciiLetterOrDigit(c)&&c!='-'&&c!='_')))throw new InvalidDataException("Pi 프로젝트 식별자가 올바르지 않습니다.");
        var arguments=$"/d /s /c \"\"{Launcher}\""+(project is null?"":" --project "+project)+"\"";
        return new ProcessStartInfo(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System),"cmd.exe"),arguments){UseShellExecute=false,CreateNoWindow=true,WindowStyle=ProcessWindowStyle.Hidden,WorkingDirectory=AppRoot,RedirectStandardOutput=true,RedirectStandardError=true};
    }
    internal string? ReadSurface()
    {
        var file=Path.Combine(RuntimeDir,"pi-surface.json");
        if(!File.Exists(file))return null;
        using var data=JsonDocument.Parse(File.ReadAllText(file));var value=data.RootElement;
        if(!value.TryGetProperty("pid",out var pid)||!value.TryGetProperty("status",out var status)||!value.TryGetProperty("startedAt",out var started)||!DateTimeOffset.TryParse(started.GetString(),out var startedAt))return null;
        try{using var process=Process.GetProcessById(pid.GetInt32());if(process.HasExited||Math.Abs((process.StartTime.ToUniversalTime()-startedAt.UtcDateTime).TotalSeconds)>2)return null;}catch(ArgumentException){return null;}catch(InvalidOperationException){return null;}
        if(status.GetString()=="error")throw new InvalidOperationException(value.TryGetProperty("error",out var error)?error.GetString():"Pi 터미널 연결 오류");
        if(status.GetString()!="ready"||!value.TryGetProperty("monitorUrl",out var address))return null;
        if(!Uri.TryCreate(address.GetString(),UriKind.Absolute,out var uri)||uri.Scheme!="http"||!uri.IsLoopback||uri.GetLeftPart(UriPartial.Authority)!=Target().Address||uri.AbsolutePath!="/monitor.html")return null;
        return uri.AbsoluteUri;
    }
    internal async Task LaunchAsync(string root,string? selectedProject=null)
    {
        if(!File.Exists(Launcher))throw new FileNotFoundException("Pi 실행 파일이 준비되지 않았습니다.",Launcher);
        using var process=Process.Start(LaunchInfo(selectedProject))??throw new InvalidOperationException("Pi 터미널 열기를 요청하지 못했습니다.");
        var result=await ReadLauncherAsync(process,TimeSpan.FromSeconds(45),TimeSpan.FromSeconds(2));
        var error=result.Error;var output=result.Output;
        if(process.ExitCode!=0){var detail=string.IsNullOrWhiteSpace(error)?output:error;detail=detail.Trim();if(detail.Length>2400)detail=detail[..2400]+"\n(이후 출력 생략)";throw new InvalidOperationException($"Pi 실행기 오류 ({process.ExitCode})"+(detail.Length>0?"\n"+detail:"\n실행기가 상세 오류를 반환하지 않았습니다."));}
        File.WriteAllText(Path.Combine(root,"data","ade-launch.json"),JsonSerializer.Serialize(new{at=DateTimeOffset.Now,launcher=Launcher,project=Project??selectedProject,status="launcher_returned",exitCode=process.ExitCode,outputDrainTimedOut=result.DrainTimedOut},Program.Json));
    }
    // A detached server/terminal can inherit the launcher's pipe handles. Its lifetime
    // must not keep the widget's open request pending after the launcher has exited.
    internal static async Task<(string Output,string Error,bool DrainTimedOut)> ReadLauncherAsync(Process process,TimeSpan exitTimeout,TimeSpan drainTimeout)
    {
        using var cancellation=new CancellationTokenSource();
        var output=new StringBuilder();var error=new StringBuilder();
        async Task Capture(StreamReader reader,StringBuilder text)
        {
            var buffer=new char[512];
            try { int count;while((count=await reader.ReadAsync(buffer.AsMemory(),cancellation.Token))>0)
                if(text.Length<2400)text.Append(buffer,0,Math.Min(count,2400-text.Length)); }
            catch(OperationCanceledException) when(cancellation.IsCancellationRequested) { }
        }
        var readers=Task.WhenAll(Capture(process.StandardOutput,output),Capture(process.StandardError,error));
        var drainTimedOut=false;
        try {
            try { await process.WaitForExitAsync().WaitAsync(exitTimeout); }
            catch(TimeoutException) { throw new TimeoutException("Pi 실행 요청이 아직 처리 중입니다. 중복 실행하지 않고 터미널을 확인하세요."); }
            try { await readers.WaitAsync(drainTimeout); }
            catch(TimeoutException) { drainTimedOut=true; }
        }
        finally { cancellation.Cancel();await readers; }
        return (output.ToString(),error.ToString(),drainTimedOut);
    }
    internal static void SelfTest(string root)
    {
        var fixture=Path.Combine(root,"qa","ade-integration-"+Guid.NewGuid().ToString("N"));Directory.CreateDirectory(Path.Combine(fixture,"data"));
        var elsewhere=fixture+"-밖";
        var checks=0;void Check(bool ok,string message){checks++;if(!ok)throw new Exception(message);}
        try{
            var home=Path.Combine(fixture,"home");
            var env=new System.Collections.Hashtable(StringComparer.OrdinalIgnoreCase){["USERPROFILE"]=home,["FIXTURE_LIB"]=Path.Combine(fixture,"lib")};
            var defaults=WidgetSettings.Read(fixture,env);
            Check(defaults==new WidgetSettings(Path.Combine(fixture,"settings"),Path.Combine(fixture,"runtime"),47950,null),"Missing settings changed defaults");
            Check(Read(fixture,defaults) is null,"Missing ADE folder produced an integration");
            var settingsDir=Path.Combine(fixture,"settings");Directory.CreateDirectory(settingsDir);var settingsFile=Path.Combine(settingsDir,"settings.json");
            void Settings(object value)=>File.WriteAllText(settingsFile,"\uFEFF"+JsonSerializer.Serialize(value));
            Settings(new{runtimeDir="~/rt",port=51000,widget=new{font="Fixture Missing Font"}});
            var configured=WidgetSettings.Read(fixture,env);
            Check(configured.RuntimeDir==Path.Combine(home,"rt")&&configured.Port==51000&&configured.Font=="Fixture Missing Font","Settings file ignored");
            Check(configured.FontFamily()==WidgetSettings.FallbackFont,"Missing font did not fall back");
            Check(new WidgetSettings(null,fixture,1,"Segoe UI").FontFamily()=="Segoe UI","Installed font replaced");
            Check(WidgetSettings.ExpandPath(fixture,"%FIXTURE_LIB%\\x",env)==Path.Combine(fixture,"lib","x")&&WidgetSettings.ExpandPath(fixture,"%NOT_DEFINED_ANYWHERE%",env)==Path.Combine(fixture,"%NOT_DEFINED_ANYWHERE%")&&WidgetSettings.ExpandPath(fixture,"~",env)==home,"Path expansion differs from settings.mjs");
            env["ADE_RUNTIME_DIR"]=Path.Combine(fixture,"env-rt");env["ADE_PORT"]="52000";
            var fromEnv=WidgetSettings.Read(fixture,env);
            Check(fromEnv.RuntimeDir==Path.Combine(fixture,"env-rt")&&fromEnv.Port==52000,"Environment did not come before settings.json");
            env.Remove("ADE_RUNTIME_DIR");env.Remove("ADE_PORT");
            foreach(var bad in new object[]{new{port="80a"},new{port="47950\n"},new{port=70000},new{widget=new{font=5}},new{widget="Segoe UI"},new{widget=new{monitor=0}},new{widget=new{monitor="0"}},new{widget=new{monitor=true}},
                new{widget=new{todo="x.json"}},new{widget=new{todo=new{source=5}}},new{widget=new{todo=new{cloudFolder=5}}},new{widget=new{usage=new{id="claude"}}},new{widget=new{usage=new[]{"claude"}}},
                new{widget=new{usage=new[]{new{id="Claude",label="C"}}}},new{widget=new{usage=new[]{new{id="../x",label="C"}}}},new{widget=new{usage=new[]{new{id="-x",label="C"}}}},new{widget=new{usage=new[]{new{id="claude",label=""}}}},
                new{widget=new{usage=new[]{new{id="claude",label="C",link="file:///C:/x"}}}},new{widget=new{usage=new[]{new{id="claude",label="C"},new{id="claude",label="D"}}}}}){
                Settings(bad);var refused=false;try{WidgetSettings.Read(fixture,env);}catch(InvalidDataException){refused=true;}Check(refused,"Invalid setting accepted: "+JsonSerializer.Serialize(bad));
            }
            foreach(var (value,expected) in new (object,string?)[]{(2,"2"),("2","2"),("02","2"),("primary",null),("PRIMARY",null),(@" \\.\DISPLAY3 ",@"\\.\DISPLAY3")}){
                Settings(new{widget=new{monitor=value}});Check(WidgetSettings.Read(fixture,env).Monitor==expected,"widget.monitor "+value+" read as "+WidgetSettings.Read(fixture,env).Monitor);
            }
            // 할 일 출처는 다른 경로처럼 푼다. 빈 출처와 빈 사용량 목록은 기본값(없음)과 같다.
            Settings(new{widget=new{todo=new{source="",cloudFolder=""},usage=Array.Empty<object>()}});var empty=WidgetSettings.Read(fixture,env);
            Check(empty.TodoSource is null&&empty.TodoCloudFolder is null&&empty.Usage is null,"Empty todo source/cloudFolder or usage list was not treated as absent");
            Settings(new{widget=new{todo=new{source="settings/할 일.json",cloudFolder="%FIXTURE_LIB%\\drive"},usage=new object[]{new{id="claude",label="Claude",link="https://claude.ai/settings/usage"},new{id="local-1",label="로컬"}}}});
            var sources=WidgetSettings.Read(fixture,env);
            Check(sources.TodoSource==Path.Combine(fixture,"settings","할 일.json"),"Relative todo source not resolved from the root: "+sources.TodoSource);
            Check(sources.TodoCloudFolder==Path.Combine(fixture,"lib","drive"),"Todo cloudFolder did not expand environment variables: "+sources.TodoCloudFolder);
            Check(sources.UsageRows.Select(row=>$"{row.Id}|{row.Label}|{row.Link}").SequenceEqual(["claude|Claude|https://claude.ai/settings/usage","local-1|로컬|"]),"Usage rows read incorrectly");
            Settings(new{widget=new{todo=new{source="%FIXTURE_LIB%\\todo.json",cloudFolder="~/Drive/ADE Blue"}}});
            var expandedCloud=WidgetSettings.Read(fixture,env);
            Check(expandedCloud.TodoSource==Path.Combine(fixture,"lib","todo.json"),"Todo source did not expand environment variables");
            Check(expandedCloud.TodoCloudFolder==Path.Combine(home,"Drive","ADE Blue"),"Todo cloudFolder did not expand ~");
            Settings(new{widget=new{todo=new{source="~/Documents/할 일.json"}}});
            Check(WidgetSettings.Read(fixture,env).TodoSource==Path.Combine(home,"Documents","할 일.json"),"Todo source did not expand ~");
            var app=Path.Combine(fixture,"ADE");Directory.CreateDirectory(app);
            var derived=Read(fixture,configured)!;
            Check(derived.AppRoot==app&&derived.Launcher==Path.Combine(app,"start-pi.cmd")&&derived.MonitorUrl=="http://127.0.0.1:51000/monitor.html"&&derived.RuntimeDir==configured.RuntimeDir&&derived.Project is null,"ADE location from settings incorrect");
            var file=Path.Combine(fixture,"data","ade-integration.json");
            void Write(string url="http://127.0.0.1:47950/monitor.html",bool enabled=true)=>File.WriteAllText(file,JsonSerializer.Serialize(new{enabled,appRoot=app,monitorUrl=url,launcher=Path.Combine(app,"start-pi.cmd")}));
            Write();var config=Read(fixture,configured)!;var target=config.Target();
            Check(config.RuntimeDir==configured.RuntimeDir&&config.MonitorUrl=="http://127.0.0.1:47950/monitor.html","Legacy file without runtime did not use settings runtime");
            var runtime=Path.Combine(fixture,"shared runtime");
            File.WriteAllText(file,JsonSerializer.Serialize(new{enabled=true,appRoot=app,monitorUrl=config.MonitorUrl,launcher=config.Launcher,runtimeDir=runtime}));
            Check(Read(fixture,configured)!.RuntimeDir==runtime,"Configured runtime path ignored");
            File.WriteAllText(settingsFile,"{ broken");
            Check(Read(fixture)?.RuntimeDir==runtime,"Broken settings.json blocked a complete legacy file");
            Check(target.Service=="project-ade"&&target.Address=="http://127.0.0.1:47950"&&target.EntryPath=="/monitor.html","ADE monitor target incorrect");
            var start=config.LaunchInfo("project_123");
            Check(!start.UseShellExecute&&start.CreateNoWindow&&start.RedirectStandardError&&start.RedirectStandardOutput&&start.WindowStyle==ProcessWindowStyle.Hidden&&start.Arguments.EndsWith(" --project project_123\""),"Launcher contract incorrect");
            var rejected=false;try{config.LaunchInfo("a&whoami");}catch(InvalidDataException){rejected=true;}Check(rejected,"Unsafe project ID accepted");
            Write("https://example.com/monitor.html");rejected=false;try{Read(fixture,configured);}catch(InvalidDataException){rejected=true;}Check(rejected,"Remote monitor accepted");
            Write(enabled:false);Check(Read(fixture,configured) is null,"Disabled integration active");
            // 적힌 경로가 사라졌을 때만 저장소의 ADE와 settings.json으로 바꿔 읽는다.
            var gone=Path.Combine(fixture,"옮기기 전","ADE");var outside=Path.Combine(elsewhere,"ADE");
            void Locate(string folder,string? launcher=null)=>File.WriteAllText(file,JsonSerializer.Serialize(new{enabled=true,appRoot=folder,monitorUrl="http://127.0.0.1:47950/monitor.html",launcher=launcher??Path.Combine(folder,"start-pi.cmd"),project="kept",runtimeDir=runtime}));
            var warnings=new List<string>();var warn=Warn;Warn=warnings.Add;
            try{
                Locate(gone);rejected=false;try{Read(fixture,configured);}catch(InvalidDataException){rejected=true;}
                Check(rejected&&warnings.Count==0,"Missing ADE paths accepted without a usable ADE in the repository");
                File.WriteAllText(Path.Combine(app,"start-pi.cmd"),"");
                var moved=Read(fixture,configured)!;
                Check(moved with{Warning=null}==derived,"Missing appRoot did not fall back to <root>/ADE and settings.json");
                Check(moved.Warning is { } text&&text.Contains(gone)&&text.Contains("Deploy-AdeIntegration.ps1 -SetPaths")&&warnings.SequenceEqual([text]),"Fallback did not name the missing path and the repair command");
                Read(fixture,configured);Check(warnings.Count==1,"The same fallback was announced again");
                Directory.CreateDirectory(outside);Locate(outside);
                Check(Read(fixture,configured) is { Warning:{ } half }&&half.Contains(Path.Combine(outside,"start-pi.cmd")),"Missing launcher in an existing folder did not fall back");
                File.WriteAllText(Path.Combine(outside,"start-pi.cmd"),"");
                var external=Read(fixture,configured)!;
                Check(external.AppRoot==outside&&external.Launcher==Path.Combine(outside,"start-pi.cmd")&&external.MonitorUrl=="http://127.0.0.1:47950/monitor.html"&&external.RuntimeDir==runtime&&external.Project=="kept"&&external.Warning is null,"An existing ADE outside the repository was replaced");
            }finally{Warn=warn;}
            var json=JsonSerializer.Serialize(new{projects=new[]{new{id="p1",path=app},new{id="p2",path=Path.Combine(app,"other")}}});
            Check(FindProject(json,app+Path.DirectorySeparatorChar)=="p1"&&FindProject(json,Path.Combine(app,"unknown")) is null,"Project folder mapping incorrect");
            var duplicates=JsonSerializer.Serialize(new{projects=new[]{new{id="p1",path=app},new{id="p2",path=app}}});
            rejected=false;try{FindProject(duplicates,app);}catch(InvalidOperationException){rejected=true;}Check(rejected,"Ambiguous project mapping accepted");
        }finally{Directory.Delete(fixture,true);if(Directory.Exists(elsewhere))Directory.Delete(elsewhere,true);}
        Directory.CreateDirectory(Path.Combine(root,"qa"));
        File.WriteAllText(Path.Combine(root,"qa","ade-integration-tests.json"),JsonSerializer.Serialize(new{passed=true,checks,modelCalls=0,processLaunches=0},Program.Json));
    }
}
