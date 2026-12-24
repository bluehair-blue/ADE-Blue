using System.Diagnostics;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace AdeBlue;

sealed record MonitorTarget(string Address, string Service, string ServerRoot, string EntryPath = "/")
{
    // 모니터 창이 여는 곳은 ADE 관제 하나다. 구버전 채팅 서버와 레거시 모니터는 퇴역했다(Pi 중심 협의 통합 8단계).
    internal static MonitorTarget Resolve(string widgetRoot)
        => AdeIntegration.Read(widgetRoot)?.Target() ?? throw new InvalidDataException("ADE 연결 설정을 확인하세요.");
    internal static bool InternalLink(string? value, string? configuredOrigin, int adePort = 47950)
    {
        if (!Uri.TryCreate(value,UriKind.Absolute,out var uri) || uri.Scheme!="http" || !uri.IsLoopback || uri.UserInfo.Length!=0) return false;
        return uri.Port==adePort || uri.GetLeftPart(UriPartial.Authority)==configuredOrigin;
    }
    internal static bool ShouldNavigate(string? current, string next, bool pendingInput) => current != next && !pendingInput;
    // 관제 화면은 프로젝트를 고르거나 Pi를 따라갈 때 주소의 뒷부분을 스스로 고쳐 쓴다. 그래서 전체 주소로는 본 화면인지 알 수 없다.
    internal static bool ShouldReturnHome(bool routedToTarget, Uri? current, Uri home)
    {
        if (routedToTarget || current is null || current.GetLeftPart(UriPartial.Path) != home.GetLeftPart(UriPartial.Path)) return true;
        return System.Web.HttpUtility.ParseQueryString(current.Query)["session"] is not null;
    }
    internal static string UiRevision(string appRoot)
    {
        var folder=Path.Combine(appRoot,"public");
        if(!Directory.Exists(folder))return "";
        var files=Directory.EnumerateFiles(folder,"*",SearchOption.AllDirectories)
            .Where(p=>new[]{".js",".css",".html"}.Contains(Path.GetExtension(p)))
            .OrderBy(p=>p,StringComparer.Ordinal).Select(p=>{var f=new FileInfo(p);return $"{p}|{f.Length}|{f.LastWriteTimeUtc.Ticks}";});
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(string.Join("\n",files))));
    }
    internal static void SelfTest(string root)
    {
        if (!ShouldNavigate(null,"http://127.0.0.1:47950",false)) throw new Exception("Initial connection failed");
        if (ShouldNavigate("a","a",false)) throw new Exception("Unnecessary reload");
        if (ShouldNavigate("a","b",true)) throw new Exception("Pending input would be lost");
        if (!ShouldNavigate("a","b",false)) throw new Exception("Changed connection not applied");
        var home=new Uri("http://127.0.0.1:47950/monitor.html");
        if (ShouldReturnHome(false,new Uri(home,"?project=p&follow=pi"),home)) throw new Exception("Monitor home reloaded after it rewrote its own address");
        if (!ShouldReturnHome(true,new Uri(home,"?follow=off&project=p"),home)) throw new Exception("Widget-opened target did not return to monitor home");
        if (!ShouldReturnHome(false,new Uri(home,"/files/report.html"),home)) throw new Exception("Page outside the monitor did not return to monitor home");
        if (!ShouldReturnHome(false,new Uri(home,"?project=p&session=s"),home)) throw new Exception("Session address did not return to monitor home");
        if (!ShouldReturnHome(false,new Uri("http://localhost:47950/monitor.html"),home)) throw new Exception("Monitor on another origin did not return to monitor home");
        if(!InternalLink("http://127.0.0.1:47950/monitor.html",null))throw new Exception("Local service blocked");
        // 퇴역한 구버전 서버의 주소는 더 이상 안쪽 링크가 아니다.
        foreach(var address in new[]{"https://example.com:47950","http://127.0.0.1:81","http://127.0.0.1:47950@example.com","file:///C:/","http://127.0.0.1:47839/","http://127.0.0.1:47831/"})
            if(InternalLink(address,null))throw new Exception("Unexpected internal navigation: "+address);
        if(!InternalLink("http://localhost:47842/page","http://localhost:47842"))throw new Exception("Configured service blocked");
        if(!InternalLink("http://localhost:51000/monitor.html",null,51000)||InternalLink("http://127.0.0.1:47950/monitor.html",null,51000))throw new Exception("Configured ADE port ignored");
        // A stopped service must read as "start it", whether the closed port refuses or the 2 second client timeout wins.
        var listener=new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback,0);listener.Start();
        var closedPort=((System.Net.IPEndPoint)listener.LocalEndpoint).Port;listener.Stop();
        foreach(var seconds in new[]{2,5}){
            Exception? failure=null;
            using(var http=new HttpClient{Timeout=TimeSpan.FromSeconds(seconds)})
                try{http.GetStringAsync($"http://127.0.0.1:{closedPort}/api/health").GetAwaiter().GetResult();}catch(Exception e){failure=e;}
            if(failure is null||!AgentMonitor.ServiceUnavailable(failure))throw new Exception($"Stopped service not recognized with {seconds}s timeout: "+failure?.GetType().Name);
        }
        if(AgentMonitor.ServiceUnavailable(new HttpRequestException("missing",null,System.Net.HttpStatusCode.NotFound)))throw new Exception("HTTP error treated as stopped service");
        if(AgentMonitor.ServiceUnavailable(new TaskCanceledException()))throw new Exception("Caller cancellation treated as stopped service");
        var wire=new JsonSerializerOptions(JsonSerializerDefaults.Web);
        if(JsonSerializer.Deserialize<MonitorRequest>("{\"targetType\":\"session\",\"sessionId\":\"s1\",\"requestId\":\"r\"}",wire)?.SessionId!="s1")throw new Exception("Session ID not read from sessionId");
        if(MonitorRequest.FromArgs(new[]{"--target-type","session","--session-id","s1"})?.SessionId!="s1")throw new Exception("Session ID not read from --session-id");
        var fixture=Path.Combine(root,"qa","monitor-target-"+Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(Path.Combine(fixture,"data"));
        try
        {
            // ADE 연결 설정이 없으면 구버전 서버로 넘어가지 않고 이유를 알린다.
            var rejected=false;try{Resolve(fixture);}catch(InvalidDataException){rejected=true;}
            if(!rejected)throw new Exception("Missing ADE integration fell back to a retired service");
            var app=Path.Combine(fixture,"ADE");Directory.CreateDirectory(app);
            var config=Path.Combine(fixture,"data","ade-integration.json");
            void Configure(string url,bool enabled=true)=>File.WriteAllText(config,JsonSerializer.Serialize(new{enabled,appRoot=app,monitorUrl=url,launcher=Path.Combine(app,"start-pi.cmd")}));
            Configure("http://127.0.0.1:47950/monitor.html");
            var resolved=Resolve(fixture);
            if(resolved.Service!="project-ade"||resolved.Address!="http://127.0.0.1:47950"||resolved.ServerRoot!=app)throw new Exception("Configured endpoint failed");
            Configure("http://127.0.0.1:47842/monitor.html");
            if(Resolve(fixture).Address!="http://127.0.0.1:47842")throw new Exception("Endpoint reread failed");
            Configure("http://127.0.0.1:47950/monitor.html",false);
            rejected=false;try{Resolve(fixture);}catch(InvalidDataException){rejected=true;}
            if(!rejected)throw new Exception("Disabled ADE integration fell back to a retired service");
            Directory.CreateDirectory(Path.Combine(app,"public"));
            var css=Path.Combine(app,"public","style.css");File.WriteAllText(css,"a{}");
            var before=UiRevision(app);
            if(before!=UiRevision(app))throw new Exception("Stable UI revision changed");
            File.WriteAllText(css,"a{color:red}");
            if(before==UiRevision(app))throw new Exception("UI change was not detected");
            var updated=UiRevision(app);File.WriteAllText(Path.Combine(app,"public","note.txt"),"ignore");
            if(updated!=UiRevision(app))throw new Exception("Unrelated file triggers reload");
        }
        finally { Directory.Delete(fixture,true); }

        // Phase 3: WebMessageReceived 출처·페이로드 엄격 화이트리스트 검증.
        if(AgentMonitor.ParseThemeMessage("http://127.0.0.1:47950/monitor.html","http://127.0.0.1:47950",47950,"{\"type\":\"ade:theme-toggle\"}")!=new MonitorThemeCommand(MonitorThemeAction.Toggle))
            throw new Exception("Valid ade:theme-toggle from monitor was rejected");
        if(AgentMonitor.ParseThemeMessage("http://127.0.0.1:47950/debug.html","http://127.0.0.1:47950",47950,"{\"type\":\"ade:theme-preference\",\"preference\":\"system\"}")!=new MonitorThemeCommand(MonitorThemeAction.SetPreference,ThemePreference.System))
            throw new Exception("Valid ade:theme-preference=system from debug was rejected");
        if(AgentMonitor.ParseThemeMessage("http://localhost:51000/monitor.html",null,51000,"{\"type\":\"ade:theme-preference\",\"preference\":\"light\"}")!=new MonitorThemeCommand(MonitorThemeAction.SetPreference,ThemePreference.Light))
            throw new Exception("Valid ade:theme-preference=light on custom port was rejected");
        if(AgentMonitor.ParseThemeMessage("http://localhost:47842/monitor.html","http://localhost:47842",47950,"{\"type\":\"ade:theme-preference\",\"preference\":\"dark\"}")!=new MonitorThemeCommand(MonitorThemeAction.SetPreference,ThemePreference.Dark))
            throw new Exception("Valid ade:theme-preference=dark on configured origin was rejected");
        foreach(var badOrigin in new string?[]{null,"","https://example.com/monitor.html","http://127.0.0.1:81/monitor.html","http://127.0.0.1:47950@example.com/monitor.html","file:///C:/monitor.html","about:blank"})
            if(AgentMonitor.ParseThemeMessage(badOrigin,"http://127.0.0.1:47950",47950,"{\"type\":\"ade:theme-toggle\"}").Action!=MonitorThemeAction.None)
                throw new Exception("Untrusted WebMessage origin accepted: "+(badOrigin??"<null>"));
        foreach(var badPayload in new string?[]{null,"","not-json","[]","\"ade:theme-toggle\"","{\"type\":\"other\"}","{\"type\":\"ade:theme-preference\"}","{\"type\":\"ade:theme-preference\",\"preference\":\"auto\"}","{\"type\":\"ade:theme-preference\",\"preference\":\"DARK\"}","{\"type\":\"ade:theme-preference\",\"preference\":1}"})
            if(AgentMonitor.ParseThemeMessage("http://127.0.0.1:47950/monitor.html","http://127.0.0.1:47950",47950,badPayload).Action!=MonitorThemeAction.None)
                throw new Exception("Malformed/disallowed WebMessage payload accepted: "+(badPayload??"<null>"));

        // Phase 3: WebView2 초기화 전/후/해제 후 수명 안전 + 실기 양방향 토글·재기동 영속성 검증.
        RunWebViewThemeSyncTest(root);

        Directory.CreateDirectory(Path.Combine(root,"qa"));
        File.WriteAllText(Path.Combine(root,"qa","monitor-connection-tests.json"),"{\"passed\":true,\"checks\":52}");
    }

    static void RunWebViewThemeSyncTest(string root)
    {
        var engine=ThemeEngine.Load(root);
        var darkTokens=engine.Resolve(ThemeMode.Dark);
        var lightTokens=engine.Resolve(ThemeMode.Light);

        // 1) 미초기화·해제 후 수명 안전 검증 (ObjectDisposedException / InvalidOperationException 없음).
        var preInit=new AgentMonitor(root,lightTokens);
        if(preInit.BackColor!=Color.FromArgb(255,lightTokens.WebBg)||preInit.TestDefaultBackgroundColor!=Color.FromArgb(255,lightTokens.WebBg))
            throw new Exception("Pre-init AgentMonitor did not bind opaque light WebBg");
        preInit.ApplyTheme(darkTokens);
        if(preInit.BackColor!=Color.FromArgb(255,darkTokens.WebBg)||preInit.TestDefaultBackgroundColor!=Color.FromArgb(255,darkTokens.WebBg))
            throw new Exception("Pre-init hot-swap ApplyTheme failed");
        preInit.Dispose();
        preInit.ApplyTheme(lightTokens);

        // 2) 실기 WebView2 런타임 양방향 동기화 · Zero-FOUC · 무에코 · 재기동 영속성 검증(격리 임시 폴더).
        var publicDir=Path.Combine(root,"ADE","public");
        if(!File.Exists(Path.Combine(publicDir,"ui-theme.js")))
            throw new FileNotFoundException("Phase 3 WebView2 동기화 검증에 필요한 ADE/public/ui-theme.js를 찾을 수 없습니다.",Path.Combine(publicDir,"ui-theme.js"));
        var tempDir=Path.Combine(Path.GetTempPath(),"adeblue-wv2-theme-"+Guid.NewGuid().ToString("N"));
        var tempData=Path.Combine(tempDir,"data");
        var tempProfile=Path.Combine(tempDir,"profile");
        Directory.CreateDirectory(tempData);
        Directory.CreateDirectory(tempProfile);

        var portProbe=new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback,0);
        portProbe.Start();
        var port=((System.Net.IPEndPoint)portProbe.LocalEndpoint).Port;
        portProbe.Stop();

        var monitorHtml=File.ReadAllText(Path.Combine(publicDir,"monitor.html"));
        var scriptStart=monitorHtml.IndexOf("<script>",StringComparison.Ordinal);
        var scriptEnd=monitorHtml.IndexOf("</script>",scriptStart,StringComparison.Ordinal)+"</script>".Length;
        var headBootstrap=monitorHtml[scriptStart..scriptEnd];
        var testHtml=$$"""
<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<script>try{if(new URLSearchParams(location.search).get('seedStale')==='1')localStorage.setItem('ade-monitor-theme','light');}catch{}</script>
{{headBootstrap}}
</head>
<body>
<button id="theme-toggle" type="button" data-theme-toggle></button>
<button id="theme-system" type="button">시스템 따르기</button>
<script type="module">
import { resetThemeToSystem } from '/ui-theme.js';
window.__themeEvents = 0;
const mq = matchMedia('(prefers-color-scheme: light)');
mq.addEventListener('change', () => { window.__themeEvents++; });
document.getElementById('theme-system').addEventListener('click', () => resetThemeToSystem());
window.__ready = true;
</script>
</body>
</html>
""";

        using var http=new System.Net.HttpListener();
        http.Prefixes.Add($"http://127.0.0.1:{port}/");
        http.Start();
        using var serverCts=new CancellationTokenSource();
        var serverTask=Task.Run(async ()=>{
            while(!serverCts.IsCancellationRequested){
                System.Net.HttpListenerContext ctx;
                try{ctx=await http.GetContextAsync();}catch{break;}
                var path=ctx.Request.Url?.AbsolutePath??"/";
                byte[] body;
                string contentType;
                if(path=="/monitor.html"){body=Encoding.UTF8.GetBytes(testHtml);contentType="text/html; charset=utf-8";}
                else if(path.EndsWith(".js",StringComparison.Ordinal) && File.Exists(Path.Combine(publicDir,Path.GetFileName(path)))){body=File.ReadAllBytes(Path.Combine(publicDir,Path.GetFileName(path)));contentType="application/javascript; charset=utf-8";}
                else{ctx.Response.StatusCode=404;ctx.Response.Close();continue;}
                ctx.Response.ContentType=contentType;
                ctx.Response.ContentLength64=body.Length;
                await ctx.Response.OutputStream.WriteAsync(body,serverCts.Token);
                ctx.Response.Close();
            }
        });

        Exception? testFailure=null;
        try
        {
            var currentTokens=darkTokens;
            var toggleCount=0;
            var prefCalls=new List<ThemePreference>();

            async Task WaitUntil(Func<Task<bool>> cond,string desc,int timeoutMs=8000)
            {
                var sw=Stopwatch.StartNew();
                while(sw.ElapsedMilliseconds<timeoutMs){
                    if(await cond())return;
                    await Task.Delay(40);
                }
                throw new Exception("WebView2 theme sync timeout: "+desc);
            }

            AgentMonitor CreateHiddenMonitor(ThemeTokens initial,Action onToggle,Action<ThemePreference> onPref)
            {
                var form=new AgentMonitor(root,initial,onToggle,onPref,profileDirectory:tempProfile,adePortOverride:port)
                {
                    StartPosition=FormStartPosition.Manual,
                    WindowState=FormWindowState.Normal,
                    Size=new Size(640,480),
                    Location=new Point(-32000,-32000),
                    ShowInTaskbar=false,
                    Opacity=0,
                    suppressActivation=true,
                };
                return form;
            }

            // 세션 1: Dark 초기 부팅(잔여 localStorage='light' 정리) -> 호스트 핫스왑 Light -> 웹 클릭 토글 Dark(영속) -> 시스템 리셋
            AgentMonitor? mon1=null;
            mon1=CreateHiddenMonitor(
                darkTokens,
                ()=>{
                    toggleCount++;
                    var nextPref=currentTokens.IsDark?ThemePreference.Light:ThemePreference.Dark;
                    ThemeEngine.WriteOverride(tempData,nextPref);
                    currentTokens=engine.Resolve(nextPref,ThemeEngine.IsSystemAppDark());
                    mon1!.ApplyTheme(currentTokens);
                },
                pref=>{
                    prefCalls.Add(pref);
                    ThemeEngine.WriteOverride(tempData,pref);
                    currentTokens=engine.Resolve(pref,ThemeEngine.IsSystemAppDark());
                    mon1!.ApplyTheme(currentTokens);
                });

            mon1.Shown+=async (_,_)=>{
                try
                {
                    await mon1.EnsureBrowserAsync();
                    if(mon1.TestPreferredColorScheme!=CoreWebView2PreferredColorScheme.Dark)
                        throw new Exception("Pre-navigation PreferredColorScheme was not Dark");
                    if(mon1.TestDefaultBackgroundColor!=Color.FromArgb(255,darkTokens.WebBg))
                        throw new Exception("Pre-navigation DefaultBackgroundColor was not dark WebBg");

                    mon1.TestNavigate(new Uri($"http://127.0.0.1:{port}/monitor.html?seedStale=1"));
                    await WaitUntil(async ()=>await mon1.TestExecuteScriptAsync("window.__ready===true")=="true","initial page ready");

                    var initTheme=await mon1.TestExecuteScriptAsync("document.documentElement.dataset.theme");
                    var initStorage=await mon1.TestExecuteScriptAsync("localStorage.getItem('ade-monitor-theme')");
                    var initAnims=await mon1.TestExecuteScriptAsync("document.querySelector('#theme-toggle svg.ui-icon')?.getAnimations().length ?? -1");
                    if(initTheme!="\"dark\"")throw new Exception("Initial WebView2 theme expected dark, got "+initTheme);
                    if(initStorage!="null")throw new Exception("Stale localStorage was not cleared in WebView2: "+initStorage);
                    if(initAnims!="0")throw new Exception("Initial load must not play WAAPI theme detent: "+initAnims);

                    // 호스트 -> 웹 핫스왑 (Light) + 무에코 검증
                    currentTokens=lightTokens;
                    mon1.ApplyTheme(lightTokens);
                    if(mon1.TestPreferredColorScheme!=CoreWebView2PreferredColorScheme.Light)
                        throw new Exception("Hot-swap PreferredColorScheme did not update to Light");
                    await WaitUntil(async ()=>await mon1.TestExecuteScriptAsync("document.documentElement.dataset.theme")=="\"light\"","host hot-swap to light");
                    await Task.Delay(120);
                    if(toggleCount!=0||prefCalls.Count!=0)
                        throw new Exception($"Host-to-Web hot-swap echoed back (toggles={toggleCount}, prefs={prefCalls.Count})");

                    // 웹 #theme-toggle 클릭 -> 호스트 토글 -> Dark 영속 + WAAPI 디텐트
                    await mon1.TestExecuteScriptAsync("window.__sawAnim=false;const b=document.getElementById('theme-toggle');new MutationObserver(()=>{if(b.querySelector('svg.ui-icon')?.getAnimations().length>0)window.__sawAnim=true;}).observe(b,{childList:true,subtree:true});b.click();");
                    await WaitUntil(async ()=>await mon1.TestExecuteScriptAsync("document.documentElement.dataset.theme")=="\"dark\"","web toggle roundtrip to dark");
                    if(toggleCount!=1)throw new Exception("Web toggle expected 1 host toggle, got "+toggleCount);
                    if(ThemeEngine.TryReadOverride(tempData)!=ThemePreference.Dark)throw new Exception("Web toggle did not persist dark override");
                    if(await mon1.TestExecuteScriptAsync("localStorage.getItem('ade-monitor-theme')")!="null")throw new Exception("WebView2 toggle must not write localStorage");
                    var sawAnim=await mon1.TestExecuteScriptAsync("window.__sawAnim");
                    if(sawAnim!="true")throw new Exception("WebView2 toggle click did not play WAAPI detent after matchMedia roundtrip");

                    // 웹 #theme-system 클릭 -> 단방향 시스템 리셋 영속
                    await mon1.TestExecuteScriptAsync("document.getElementById('theme-system').click()");
                    await WaitUntil(()=>Task.FromResult(prefCalls.Count==1 && prefCalls[0]==ThemePreference.System),"web stateless system reset");
                    if(ThemeEngine.TryReadOverride(tempData)!=ThemePreference.System)throw new Exception("System reset did not persist system override");

                    // 재기동 영속성 검증 준비: Light 저장
                    ThemeEngine.WriteOverride(tempData,ThemePreference.Light);
                }
                catch(Exception ex){testFailure=ex;}
                finally{Application.ExitThread();}
            };
            using(mon1){
                using var watchdog1=new System.Windows.Forms.Timer{Interval=20000};
                watchdog1.Tick+=(_,_)=>{testFailure??=new TimeoutException("WebView2 session 1 watchdog timeout");Application.ExitThread();};
                watchdog1.Start();
                Application.Run(mon1);
            }
            if(testFailure is not null)throw testFailure;
            // Dispose 이후 호출 안전성 재확인
            mon1.ApplyTheme(darkTokens);

            // 세션 2: 재기동 후 data/theme-preference.txt('light')에서 복원된 실효 테마로 0ms 선행 부팅 확인
            var persistedPref=ThemeEngine.TryReadOverride(tempData)??throw new Exception("Persisted preference missing on restart");
            if(persistedPref!=ThemePreference.Light)throw new Exception("Expected persisted Light preference, got "+persistedPref);
            var restartedTokens=engine.Resolve(persistedPref,ThemeEngine.IsSystemAppDark());
            AgentMonitor? mon2=null;
            mon2=CreateHiddenMonitor(restartedTokens,()=>{},_=>{});
            mon2.Shown+=async (_,_)=>{
                try
                {
                    await mon2.EnsureBrowserAsync();
                    if(mon2.TestPreferredColorScheme!=CoreWebView2PreferredColorScheme.Light)
                        throw new Exception("Restarted WebView2 PreferredColorScheme was not Light");
                    if(mon2.TestDefaultBackgroundColor!=Color.FromArgb(255,lightTokens.WebBg))
                        throw new Exception("Restarted WebView2 DefaultBackgroundColor was not light WebBg");
                    mon2.TestNavigate(new Uri($"http://127.0.0.1:{port}/monitor.html"));
                    await WaitUntil(async ()=>await mon2.TestExecuteScriptAsync("window.__ready===true")=="true","restarted page ready");
                    var restartedTheme=await mon2.TestExecuteScriptAsync("document.documentElement.dataset.theme");
                    if(restartedTheme!="\"light\"")throw new Exception("Restarted WebView2 theme expected light, got "+restartedTheme);
                }
                catch(Exception ex){testFailure=ex;}
                finally{Application.ExitThread();}
            };
            using(mon2){
                using var watchdog2=new System.Windows.Forms.Timer{Interval=20000};
                watchdog2.Tick+=(_,_)=>{testFailure??=new TimeoutException("WebView2 session 2 watchdog timeout");Application.ExitThread();};
                watchdog2.Start();
                Application.Run(mon2);
            }
            if(testFailure is not null)throw testFailure;
        }
        finally
        {
            serverCts.Cancel();
            try{http.Stop();}catch{}
            try{serverTask.Wait(1000);}catch{}
            for(var i=0;i<15;i++){
                try{if(Directory.Exists(tempDir))Directory.Delete(tempDir,true);break;}
                catch{Thread.Sleep(200);}
            }
        }
    }
}

internal enum MonitorThemeAction { None, Toggle, SetPreference }
internal readonly record struct MonitorThemeCommand(MonitorThemeAction Action, ThemePreference Preference = ThemePreference.System);

sealed partial class AgentMonitor : Form
{
    readonly string root;
    readonly string? profileDirectory;
    readonly int? adePortOverride;
    readonly Action? onThemeToggle;
    readonly Action<ThemePreference>? onThemePreference;
    // 닫히기 직전과 최소화될 때 부른다. 전경을 쥔 채 사라지면 바탕화면에 붙은 위젯이 보이지 않는 채로 키보드를 쥔다.
    internal Action? beforeHide;
    readonly WebView2 browser = new() { Dock = DockStyle.Fill };
    readonly Label message = new() { Dock = DockStyle.Fill, Text = "모니터 연결 중", TextAlign = ContentAlignment.MiddleCenter, ForeColor = Color.White };
    readonly System.Windows.Forms.Timer reconnectTimer = new() { Interval=2000 };
    readonly System.Windows.Forms.Timer uiRefreshTimer = new() { Interval=2000 };
    ThemeTokens currentTheme;
    FileSystemWatcher? uiWatcher;
    string? watchedServerRoot;
    Task? connectionTask;
    Task? browserInitTask;
    string? currentAddress;
    string loadedUiRevision="", pendingUiRevision="";
    // routedToTarget: 위젯이 마지막으로 보인 것이 프로젝트나 세션을 지정한 화면인 상태.
    bool browserReady, pendingPiSurface, routedToTarget;
    internal bool suppressActivation;
    protected override bool ShowWithoutActivation => suppressActivation;
    protected override void WndProc(ref Message m)
    {
        // 최소화된 창에 전경이 남으면 키가 아무 데도 가지 않는다. 단추, 단축키, 다른 프로그램의 최소화가 모두 WM_SIZE(SIZE_MINIMIZED)로 온다.
        if(m.Msg==0x0005&&(int)m.WParam==1)beforeHide?.Invoke();
        base.WndProc(ref m);
    }
    internal Color TestDefaultBackgroundColor => browser.DefaultBackgroundColor;
    internal CoreWebView2PreferredColorScheme? TestPreferredColorScheme
        => browser.IsDisposed || browser.CoreWebView2 is null ? null : browser.CoreWebView2.Profile.PreferredColorScheme;
    internal AgentMonitor(
        string root,
        ThemeTokens initialTheme,
        Action? onThemeToggle = null,
        Action<ThemePreference>? onThemePreference = null,
        string? profileDirectory = null,
        int? adePortOverride = null)
    {
        this.root = root;
        this.currentTheme = initialTheme;
        this.onThemeToggle = onThemeToggle;
        this.onThemePreference = onThemePreference;
        this.profileDirectory = profileDirectory;
        this.adePortOverride = adePortOverride;
        Text = "ADE Blue · 관제";
        notice.FlatStyle = FlatStyle.Flat;
        notice.FlatAppearance.BorderSize = 0;
        // 처음 크기는 논리 픽셀로 적고 창을 만들 때의 배율(주 모니터)로 키운다. 화면에 다시 놓을 때 작업 영역으로 줄인다(ShowMonitor).
        // 최소 크기는 키우지 않는다. 200%의 1080p 화면에서 키운 최소 크기가 화면보다 커진다.
        Size = LogicalToDeviceUnits(new Size(1440,940)); MinimumSize = new Size(760,600); StartPosition = FormStartPosition.CenterScreen;
        WindowState = FormWindowState.Maximized;
        Controls.Add(browser); Controls.Add(message); Controls.Add(notice);
        ApplyTheme(initialTheme);
        notice.Click+=(_,_)=>notice.Visible=false;
        reconnectTimer.Tick += async (_,_) => await RefreshConnectionAsync();
        uiRefreshTimer.Tick += async (_,_) => await CheckUiRefreshAsync();
        VisibleChanged += (_,_) => {
            if(Visible){ if(browserReady && currentAddress != null) uiRefreshTimer.Start(); }
            else uiRefreshTimer.Stop();
        };
        FormClosed += (_,_) => { reconnectTimer.Dispose(); uiRefreshTimer.Dispose(); uiWatcher?.Dispose(); };
        FormClosing += (_, e) => { beforeHide?.Invoke(); if (e.CloseReason == CloseReason.UserClosing) { e.Cancel = true; Hide(); } };
    }
    int ResolveAdePort()
        => adePortOverride ?? (AdeIntegration.Read(root) is { } ade && Uri.TryCreate(ade.MonitorUrl, UriKind.Absolute, out var uri) ? uri.Port : 47950);

    // WebView2 -> 호스트 역방향 테마 메시지 엄격 화이트리스트(로컬 ADE 출처 + 허용 타입/값만 통과).
    internal static MonitorThemeCommand ParseThemeMessage(string? source, string? configuredOrigin, int adePort, string? rawJson)
    {
        if (!MonitorTarget.InternalLink(source, configuredOrigin, adePort) || string.IsNullOrWhiteSpace(rawJson))
            return new(MonitorThemeAction.None);
        try
        {
            using var doc = JsonDocument.Parse(rawJson);
            if (doc.RootElement.ValueKind != JsonValueKind.Object)
                return new(MonitorThemeAction.None);
            if (!doc.RootElement.TryGetProperty("type", out var typeProp) || typeProp.ValueKind != JsonValueKind.String)
                return new(MonitorThemeAction.None);
            var type = typeProp.GetString();
            if (type == "ade:theme-toggle")
                return new(MonitorThemeAction.Toggle);
            if (type == "ade:theme-preference")
            {
                if (!doc.RootElement.TryGetProperty("preference", out var prefProp) || prefProp.ValueKind != JsonValueKind.String)
                    return new(MonitorThemeAction.None);
                return prefProp.GetString() switch
                {
                    "system" => new(MonitorThemeAction.SetPreference, ThemePreference.System),
                    "light" => new(MonitorThemeAction.SetPreference, ThemePreference.Light),
                    "dark" => new(MonitorThemeAction.SetPreference, ThemePreference.Dark),
                    _ => new(MonitorThemeAction.None),
                };
            }
            return new(MonitorThemeAction.None);
        }
        catch (JsonException)
        {
            return new(MonitorThemeAction.None);
        }
    }

    internal void ApplyTheme(ThemeTokens tokens)
    {
        currentTheme = tokens;
        if (IsDisposed) return;
        if (InvokeRequired)
        {
            if (IsHandleCreated)
                try { BeginInvoke((Action)(() => ApplyTheme(tokens))); } catch (InvalidOperationException) { }
            return;
        }
        var opaqueWebBg = Color.FromArgb(255, tokens.WebBg);
        BackColor = opaqueWebBg;
        ForeColor = tokens.TextPrimary;
        message.BackColor = opaqueWebBg;
        message.ForeColor = tokens.TextPrimary;
        notice.BackColor = tokens.Card;
        notice.ForeColor = tokens.TextPrimary;
        if (!browser.IsDisposed)
        {
            try { browser.DefaultBackgroundColor = opaqueWebBg; }
            catch (ObjectDisposedException) { }
            catch (InvalidOperationException) { }
        }
        ApplyCoreWebView2Theme();
    }

    void ApplyCoreWebView2Theme()
    {
        if (IsDisposed || browser.IsDisposed || browser.CoreWebView2 is not { } core) return;
        try
        {
            var opaqueWebBg = Color.FromArgb(255, currentTheme.WebBg);
            if (browser.DefaultBackgroundColor != opaqueWebBg)
                browser.DefaultBackgroundColor = opaqueWebBg;
            // Auto 대신 위젯이 해석한 실효 모드(Light/Dark)를 명시적으로 푸시해 Windows 앱 테마 해석 편차를 없앤다.
            var targetScheme = currentTheme.IsDark
                ? CoreWebView2PreferredColorScheme.Dark
                : CoreWebView2PreferredColorScheme.Light;
            if (core.Profile.PreferredColorScheme != targetScheme)
                core.Profile.PreferredColorScheme = targetScheme;
        }
        catch (ObjectDisposedException) { }
        catch (InvalidOperationException) { }
    }

    void HandleWebMessage(CoreWebView2WebMessageReceivedEventArgs e)
    {
        if (IsDisposed) return;
        string? rawJson;
        try { rawJson = e.WebMessageAsJson; }
        catch (ObjectDisposedException) { return; }
        catch (InvalidOperationException) { return; }
        var command = ParseThemeMessage(e.Source, currentAddress, ResolveAdePort(), rawJson);
        if (command.Action == MonitorThemeAction.Toggle)
            onThemeToggle?.Invoke();
        else if (command.Action == MonitorThemeAction.SetPreference)
            onThemePreference?.Invoke(command.Preference);
    }
    static void ConfigureLinks(WebView2 view,CoreWebView2Environment environment,Func<string?> origin,Func<int> adePort)
    {
        view.CoreWebView2.NewWindowRequested += (_, e) =>
        {
            e.Handled = true;
            if (MonitorTarget.InternalLink(e.Uri,origin(),adePort()))
                view.CoreWebView2.Navigate(e.Uri);
        };
        view.CoreWebView2.NavigationStarting += (_, e) => { if (!MonitorTarget.InternalLink(e.Uri,origin(),adePort())) e.Cancel = true; };
        view.CoreWebView2.ContextMenuRequested += (_, e) =>
        {
            var address=e.ContextMenuTarget.HasLinkUri ? e.ContextMenuTarget.LinkUri : view.Source?.AbsoluteUri;
            if (!Uri.TryCreate(address,UriKind.Absolute,out var uri) || uri.Scheme is not ("http" or "https")) return;
            var item=environment.CreateContextMenuItem("브라우저에서 열기",null,CoreWebView2ContextMenuItemKind.Command);
            item.CustomItemSelected += (_,_) => Process.Start(new ProcessStartInfo(uri.AbsoluteUri){UseShellExecute=true});
            e.MenuItems.Insert(0,item);
        };
    }
    internal async Task RefreshConnectionAsync(bool navigateHome = false, bool reload = false)
    {
        if(connectionTask is not null){await connectionTask;if(!navigateHome&&!reload)return;}
        try{connectionTask=LoadMonitor(navigateHome,reload);await connectionTask;}
        finally{connectionTask=null;}
    }
    internal Task EnsureBrowserAsync()
    {
        if (browserReady) return Task.CompletedTask;
        return browserInitTask ??= EnsureBrowserCoreAsync();
    }
    async Task EnsureBrowserCoreAsync()
    {
        try
        {
            var environment = await Profile();
            if (IsDisposed || browser.IsDisposed) return;
            await browser.EnsureCoreWebView2Async(environment);
            if (IsDisposed || browser.IsDisposed || browser.CoreWebView2 is null) return;
            browser.CoreWebView2.Settings.AreDevToolsEnabled = false;
            browser.CoreWebView2.Settings.IsZoomControlEnabled = false;
            browser.CoreWebView2.Settings.IsWebMessageEnabled = true;
            browser.ZoomFactor = 1;
            // 첫 Navigate() 이전에 최신 실효 테마(DefaultBackgroundColor + PreferredColorScheme)를 선행 고정해 0ms FOUC 차단.
            ApplyCoreWebView2Theme();
            ConfigureLinks(browser, environment, () => currentAddress, ResolveAdePort);
            browser.CoreWebView2.WebMessageReceived += (_, e) => HandleWebMessage(e);
            browser.CoreWebView2.NavigationCompleted += (_, e) =>
            {
                message.Visible = !e.IsSuccess;
                if (!e.IsSuccess) { currentAddress = null; message.Text = "모니터를 열지 못했습니다: " + e.WebErrorStatus; }
            };
            browserReady = true;
        }
        finally
        {
            if (!browserReady) browserInitTask = null;
        }
    }
    internal Task<string> TestExecuteScriptAsync(string script)
        => browser.CoreWebView2.ExecuteScriptAsync(script);
    internal void TestNavigate(Uri uri)
    {
        currentAddress = uri.GetLeftPart(UriPartial.Authority);
        browser.Source = uri;
    }
    internal async Task OpenCommandSurfaceAsync(string? project)
    {
        var integration=AdeIntegration.Read(root)??throw new InvalidOperationException("Pi 실행기 설정을 확인하세요.");
        if(project!=null){
            using var http=new HttpClient{Timeout=TimeSpan.FromSeconds(5)};
            var state=await Read(http,integration.Target().Address+"/api/state");
            if(!state.GetProperty("projects").EnumerateArray().Any(p=>Field(p,"id")==project)
                || integration.Project!=null && integration.Project!=project)throw new InvalidDataException("Pi 실행 프로젝트를 확인하세요.");
        }
        // 실행기가 띄우거나 앞으로 가져올 Windows Terminal이 전경을 받을 수 있게 허용한다.
        Native.AllowSetForegroundWindow(-1);
        await integration.LaunchAsync(root,project);
        pendingPiSurface=true;
        await RefreshConnectionAsync();
        await FollowPendingPiSurface();
        if(pendingPiSurface)reconnectTimer.Start();
    }
    async Task FollowPendingPiSurface()
    {
        if(!pendingPiSurface||!browserReady)return;
        var integration=AdeIntegration.Read(root);if(integration is null||currentAddress!=integration.Target().Address)return;
        string? surface;
        try{surface=integration.ReadSurface();}catch{pendingPiSurface=false;throw;}
        if(surface is null)return;
        var pending=await browser.CoreWebView2.ExecuteScriptAsync(MonitorSelectors.PendingInputScript);
        if(pending=="true")return;
        pendingPiSurface=false;routedToTarget=false;
        if(browser.Source?.AbsoluteUri!=surface)browser.Source=new Uri(surface);
    }
    async Task LoadMonitor(bool navigateHome = false, bool reload = false)
    {
        try
        {
            using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(2) };
            var target=MonitorTarget.Resolve(root);
            var address=target.Address;
            var homeUri=new Uri(address+target.EntryPath);
            if(currentAddress==address){
                WatchUi(target.ServerRoot);
                if(navigateHome&&browserReady&&MonitorTarget.ShouldReturnHome(routedToTarget,browser.Source,homeUri)){
                    routedToTarget=false;
                    // 주소가 이미 본 화면과 같으면 Source를 넣어도 이동하지 않는다(본 화면에 이미 보이던 세션을 연 뒤가 그렇다). 그때는 아래의 다시 읽기로 간다.
                    if(browser.Source?.AbsoluteUri!=homeUri.AbsoluteUri){
                        browser.Source=homeUri;
                        if(!pendingPiSurface)reconnectTimer.Stop();
                        return;
                    }
                }
                // 이동을 시작한 직후에 다시 읽으면 이동이 취소되고 이전 주소가 다시 읽힌다. 그래서 이동하지 않았을 때만 다시 읽는다.
                if(reload&&browserReady)browser.Reload();
                await FollowPendingPiSurface();
                if(!pendingPiSurface)reconnectTimer.Stop();
                return;
            }
            if(browserReady)
            {
                var pending=await browser.CoreWebView2.ExecuteScriptAsync(MonitorSelectors.PendingInputScript);
                if(!MonitorTarget.ShouldNavigate(currentAddress,address,pending=="true")){reconnectTimer.Start();return;}
            }
            reconnectTimer.Stop();
            await EnsureService(http,target);
            await EnsureBrowserAsync();
            if(IsDisposed || !browserReady)return;
            currentAddress=address;
            loadedUiRevision=MonitorTarget.UiRevision(target.ServerRoot);
            WatchUi(target.ServerRoot);
            routedToTarget=false;browser.Source = homeUri;
            if(pendingPiSurface)reconnectTimer.Start();
        }
        catch (Exception e)
        {
            message.Text = "모니터 연결 오류\n"+e.Message;
        }
    }
    internal void WatchUi(string serverRoot)
    {
        if(watchedServerRoot==serverRoot && uiWatcher is not null)return;
        uiWatcher?.Dispose();uiWatcher=null;watchedServerRoot=serverRoot;
        var publicDir=Path.Combine(serverRoot,"public");
        if(!Directory.Exists(publicDir))return;
        try
        {
            uiWatcher=new FileSystemWatcher(publicDir,"*"){IncludeSubdirectories=true,NotifyFilter=NotifyFilters.FileName|NotifyFilters.LastWrite|NotifyFilters.Size};
            void Changed(string path){
                var ext=Path.GetExtension(path);
                if(ext is ".js" or ".css" or ".html")ScheduleUiCheck();
            }
            uiWatcher.Created+=(_,e)=>Changed(e.FullPath);
            uiWatcher.Changed+=(_,e)=>Changed(e.FullPath);
            uiWatcher.Renamed+=(_,e)=>{Changed(e.OldFullPath);Changed(e.FullPath);};
            uiWatcher.Deleted+=(_,e)=>Changed(e.FullPath);
            uiWatcher.Error+=(_,_)=>ScheduleUiCheck();
            uiWatcher.EnableRaisingEvents=true;
        }
        catch{}
    }
    void ScheduleUiCheck()
    {
        if(IsDisposed||!IsHandleCreated)return;
        try{BeginInvoke((Action)(()=>{if(!IsDisposed&&Visible&&!uiRefreshTimer.Enabled)uiRefreshTimer.Start();}));}catch(InvalidOperationException){}
    }
    async Task CheckUiRefreshAsync()
    {
        if(!Visible || !browserReady || currentAddress==null){uiRefreshTimer.Stop();return;}
        MonitorTarget target;
        try{target=MonitorTarget.Resolve(root);}catch{uiRefreshTimer.Stop();return;}
        if(target.Service!="project-ade"){uiRefreshTimer.Stop();return;}
        var revision=MonitorTarget.UiRevision(target.ServerRoot);
        if(revision==loadedUiRevision){pendingUiRevision="";uiRefreshTimer.Stop();return;}
        // Two matching polls avoid loading a partially written frontend bundle.
        if(revision!=pendingUiRevision){pendingUiRevision=revision;return;}
        var pending=await browser.CoreWebView2.ExecuteScriptAsync(MonitorSelectors.PendingInputScript);
        if(pending=="true")return;
        loadedUiRevision=revision;pendingUiRevision="";
        uiRefreshTimer.Stop();
        // Reload only this WebView. The URL, profile/drafts and backend jobs survive.
        browser.Reload();
    }
}

sealed partial class Widget
{
    AgentMonitor? agentMonitor;
    readonly ToolStripMenuItem recentMenu=new("최근 세션");
    MonitorRequest? lastTarget;
    void RememberTarget(MonitorRequest request,string title)
    {
        lastTarget=request;
        foreach(var old in recentMenu.DropDownItems.OfType<ToolStripMenuItem>().ToArray())
            if(old.Tag is MonitorRequest r && r.TargetType==request.TargetType && r.ProjectId==request.ProjectId && r.SessionId==request.SessionId)
                old.Dispose();
        var item=new ToolStripMenuItem(title){Tag=request};
        item.Click+=(_,_)=>OpenMonitor(request.TargetType,request.ProjectId,request.SessionId);
        recentMenu.DropDownItems.Insert(0,item);recentMenu.Enabled=true;
        if(recentMenu.DropDownItems.Count>10)recentMenu.DropDownItems[10].Dispose();
    }
    // 전역 단축키(Ctrl+Shift+M)를 가리키는 번호. 포트 번호가 아니다.
    const int MonitorHotKey=1;
    readonly CancellationTokenSource monitorLifetime=new();
    readonly SemaphoreSlim routeGate=new(1);
    readonly Dictionary<string,(MonitorRequest Request,MonitorAck Ack)> recent=new();
    readonly Queue<string> recentOrder=new();

    internal void InitializeMonitor()
    {
        if(preview)return;
        Shown+=async (_,_)=>{
            RegisterHotKey(Handle,MonitorHotKey,0x0002|0x0004|0x4000,(uint)Keys.M);
            try{await Program.Pipe!.ListenAsync(Dispatch,monitorLifetime.Token,CloseAfterExitReply);}
            catch(Exception e){if(!IsDisposed)MessageBox.Show(this,e.Message,"관제 연결");}
        };
        FormClosed+=(_,_)=>{monitorLifetime.Cancel();UnregisterHotKey(Handle,MonitorHotKey);agentMonitor?.Dispose();};
    }
    AgentMonitor ShowMonitor(bool activate=true)
    {
        if(agentMonitor is null || agentMonitor.IsDisposed){
            agentMonitor=new(root, theme, RequestThemeToggleFromMonitor, RequestThemePreferenceFromMonitor){beforeHide=()=>taskbarBar?.ReturnForeground(agentMonitor!.Handle)};
            stallProbe?.Attach(agentMonitor,this);
        }
        if(activate){
            agentMonitor.Show();if(agentMonitor.WindowState==FormWindowState.Minimized)agentMonitor.WindowState=FormWindowState.Normal;
        }else{
            if(!agentMonitor.Visible){
                // WinForms Form.Show()는 Maximized 상태에서 ShowWithoutActivation을 무시하고 SW_SHOWMAXIMIZED로 활성화한다.
                // 작업 영역 크기의 Normal 상태로 비활성 표시해 Windows Terminal 전경 포커스를 빼앗지 않는다.
                if(agentMonitor.WindowState==FormWindowState.Maximized){
                    agentMonitor.StartPosition=FormStartPosition.Manual;
                    agentMonitor.WindowState=FormWindowState.Normal;
                    agentMonitor.Bounds=WidgetScreen.Pick(monitorChoice).WorkArea;
                }
                agentMonitor.suppressActivation=true;
                try{agentMonitor.Show();}finally{agentMonitor.suppressActivation=false;}
            }
            if(agentMonitor.WindowState==FormWindowState.Minimized)Native.ShowWindow(agentMonitor.Handle,4);
        }
        // A monitor that was unplugged or a remote session can leave the restored window outside every screen.
        if(agentMonitor.WindowState==FormWindowState.Normal&&!Screen.AllScreens.Any(screen=>MonitorIsReachable(screen.WorkingArea,agentMonitor.Bounds))){
            var area=WidgetScreen.Pick(monitorChoice).WorkArea;var size=new Size(Math.Min(agentMonitor.Width,area.Width),Math.Min(agentMonitor.Height,area.Height));
            agentMonitor.Bounds=new(area.Left+(area.Width-size.Width)/2,area.Top+(area.Height-size.Height)/2,size.Width,size.Height);
        }
        if(activate)agentMonitor.Activate();
        return agentMonitor;
    }
    // Reachable means enough of the title area is on a screen to grab and move the window.
    internal static bool MonitorIsReachable(Rectangle workArea,Rectangle window)
    {
        var visible=Rectangle.Intersect(workArea,window);
        return visible.Width>=120&&visible.Height>=80&&window.Top>=workArea.Top-8;
    }
    void CloseAfterExitReply(MonitorRequest request)
    {
        if(request.TargetType!="exit"||IsDisposed||!IsHandleCreated)return;
        try{BeginInvoke((Action)Close);}catch(InvalidOperationException){}
    }
    async Task<MonitorAck> Dispatch(MonitorRequest request)
    {
        // 종료는 관제 창을 띄우지 않고, 앞선 화면 열기가 routeGate를 쥐고 있어도 기다리지 않는다. 닫는 것은 답을 보낸 뒤의 CloseAfterExitReply가 한다.
        if(request.TargetType=="exit")return new(request.RequestId,true,null,Environment.ProcessId);
        await routeGate.WaitAsync(monitorLifetime.Token);
        try{
            if(string.IsNullOrWhiteSpace(request.RequestId)||request.RequestId.Length>128)
                return new(request.RequestId,false,"요청 ID를 확인하세요.",Environment.ProcessId);
            if(recent.TryGetValue(request.RequestId,out var previous))
                return previous.Request==request?previous.Ack:new(request.RequestId,false,"같은 요청 ID에 다른 대상이 지정되었습니다.",Environment.ProcessId);
            MonitorAck ack;
            var activateMonitor=request.TargetType!="pi-resume";
            var monitor=ShowMonitor(activate:activateMonitor);
            try{await monitor.RouteAsync(request);if(request.TargetType=="session")RememberTarget(request,monitor.TargetTitle);ack=new(request.RequestId,true,null,Environment.ProcessId);}
            catch(Exception e){if(!activateMonitor)monitor.Activate();monitor.ShowNotice(e.Message);ack=new(request.RequestId,false,e.Message,Environment.ProcessId);}
            recent.Add(request.RequestId,(request,ack));recentOrder.Enqueue(request.RequestId);
            if(recentOrder.Count>256)recent.Remove(recentOrder.Dequeue());
            return ack;
        }finally{routeGate.Release();}
    }
    void TriggerStartWork(bool useSelection)
    {
        if(useSelection&&selectedAction is { } item)OpenTaskPiSession(item);
        else OpenNewPiConsole();
    }
    // 카드 없이 '작업 시작'으로 여는 콘솔. LaunchKeyOf가 만드는 카드 키에는 늘 |가 들어 있어 겹치지 않는다.
    const string NewConsoleLaunchKey="new-console";
    // 여는 일은 한 번에 하나다. 그 사이의 누름은 버리되 버렸다는 것을 알린다.
    bool RefuseWhileLaunching(string key)
    {
        if(activeLaunchKey is null)return false;
        ShowTransientHeaderNotice(activeLaunchKey==key?"이미 여는 중입니다":"다른 Pi 세션을 여는 중입니다",3000);
        return true;
    }
    void SetActiveLaunch(string? key)
    {
        activeLaunchKey=key;
        if(IsDisposed)return;
        UpdateStartButtonAppearance();Invalidate();
    }
    async void OpenNewPiConsole()
    {
        if(RefuseWhileLaunching(NewConsoleLaunchKey)||preview)return;
        SetActiveLaunch(NewConsoleLaunchKey);
        try{await Program.Pipe!.SendAsync(new("pi",null,null,Guid.NewGuid().ToString("N")));}
        catch(Exception e){if(!IsDisposed)ShowMonitor().ShowNotice(e.Message);}
        finally{SetActiveLaunch(null);}
    }
    async void OpenMonitor(string type="monitor",string? project=null,string? session=null)
    {
        try{await Program.Pipe!.SendAsync(new(type,project,session,Guid.NewGuid().ToString("N")));}
        catch(Exception e){ShowMonitor().ShowNotice(e.Message);}
    }
    // 안쪽 Pi 열기(55s) + ADE 서버 콜드 스타트(30s) 최악 지연을 감안해 95초로 설정한다.
    const int LaunchWatchdogMs = 95_000;
    internal static string LaunchKeyOf(ActionItem item)
        => $"{item.Id ?? ""}|{item.ThreadId ?? ""}|{item.Project}|{item.Action}";
    void SetLaunchFeedback(string key, CardLaunchStatus status, string? message)
    {
        launchStates[key] = new CardLaunchFeedback(status, DateTimeOffset.Now, message);
        if (status == CardLaunchStatus.Failed && !string.IsNullOrWhiteSpace(message)) lastNotice = message;
        if (!preview && status == CardLaunchStatus.Opened)
        {
            launchClearTimer.Stop();
            launchClearTimer.Interval = 4000;
            launchClearTimer.Start();
        }
        UpdateStartButtonAppearance();
        Invalidate();
    }
    void ClearExpiredLaunchFeedback()
    {
        var now = DateTimeOffset.Now;
        var changed = false;
        foreach (var kv in launchStates.ToArray())
        {
            if (kv.Value.Status == CardLaunchStatus.Opened && now - kv.Value.UpdatedAt >= TimeSpan.FromSeconds(3.8))
            {
                launchStates.Remove(kv.Key);
                changed = true;
            }
        }
        if (!launchStates.Values.Any(v => v.Status == CardLaunchStatus.Opened)) launchClearTimer.Stop();
        if (changed) Invalidate();
    }
    void ClearStaleFailedFeedbackOnInteraction()
    {
        var now = DateTimeOffset.Now;
        var changed = false;
        foreach (var kv in launchStates.ToArray())
        {
            if (kv.Value.Status == CardLaunchStatus.Failed && now - kv.Value.UpdatedAt >= TimeSpan.FromSeconds(5))
            {
                launchStates.Remove(kv.Key);
                changed = true;
            }
        }
        if (changed) Invalidate();
    }
    async void OpenTaskPiSession(ActionItem item)
    {
        var key=LaunchKeyOf(item);
        if(RefuseWhileLaunching(key)||preview)return;
        activeLaunchKey=key;
        SetLaunchFeedback(key,CardLaunchStatus.Launching,null);
        using var watchdog=CancellationTokenSource.CreateLinkedTokenSource(monitorLifetime.Token);
        watchdog.CancelAfter(LaunchWatchdogMs);
        try{
            var ack=await RunTaskPiLaunchAsync(item,watchdog.Token).WaitAsync(watchdog.Token);
            if(ack.Ok) SetLaunchFeedback(key,CardLaunchStatus.Opened,null);
            else SetLaunchFeedback(key,CardLaunchStatus.Failed,string.IsNullOrWhiteSpace(ack.Error)?"세션을 열지 못했습니다.":ack.Error);
        }catch(OperationCanceledException){
            if(!monitorLifetime.IsCancellationRequested)
                SetLaunchFeedback(key,CardLaunchStatus.Failed,"응답 시간 초과 — ADE 서버 상태를 확인하세요.");
        }catch(Exception e){
            // 실패 시 관제 창을 강제로 앞으로 끌어오지 않고 카드 인-시투 실패 상태 + 툴팁으로 알린다.
            SetLaunchFeedback(key,CardLaunchStatus.Failed,e.Message);
        }finally{
            SetActiveLaunch(null);
        }
    }
    async Task<MonitorAck> RunTaskPiLaunchAsync(ActionItem item,CancellationToken ct)
    {
        var integration=AdeIntegration.Read(root)??throw new InvalidOperationException("ADE 연결 설정을 확인하세요.");
        using var http=new HttpClient{Timeout=TimeSpan.FromSeconds(5)};
        await AgentMonitor.EnsureService(http,integration.Target()).WaitAsync(ct);
        string? project=null;
        if(item.ProjectPath is { } folder)
            project=AdeIntegration.FindProject(await http.GetStringAsync(integration.Target().Address+"/api/state",ct),folder);
        var threadId=string.IsNullOrWhiteSpace(item.ThreadId)?null:item.ThreadId.Trim();
        if(project is null&&threadId is null)
            throw new InvalidOperationException(item.ProjectPath is null?"이 할 일에는 연결된 프로젝트나 Pi 세션이 없습니다.":"ADE에 등록된 프로젝트를 찾을 수 없습니다.");
        // 위젯 내부 호출은 60초 파이프 제한을 거치지 않고 Dispatch(routeGate)를 직접 호출한다.
        return await Dispatch(new("pi-resume",project,threadId,Guid.NewGuid().ToString("N"))).WaitAsync(ct);
    }
    async void OpenProjectMonitor(ActionItem item)
    {
        try{
            var integration=AdeIntegration.Read(root)??throw new InvalidOperationException("ADE 연결 설정을 확인하세요.");
            using var http=new HttpClient{Timeout=TimeSpan.FromSeconds(5)};
            await AgentMonitor.EnsureService(http,integration.Target());
            var project=AdeIntegration.FindProject(await http.GetStringAsync(integration.Target().Address+"/api/state"),item.ProjectPath??throw new InvalidOperationException("이 할 일에는 프로젝트 폴더가 없습니다."))
                ??throw new InvalidOperationException("ADE에 등록된 프로젝트를 찾을 수 없습니다.");
            OpenMonitor("monitor",project);
        }catch(Exception e){ShowMonitor().ShowNotice(e.Message);}
    }
    protected override void WndProc(ref Message m)
    {
        if(m.Msg==0x0312 && m.WParam==(IntPtr)MonitorHotKey){if(lastTarget is { } t) OpenMonitor(t.TargetType,t.ProjectId,t.SessionId);else OpenMonitor();}
        base.WndProc(ref m);
        // 활성화를 거부당한 위젯도 제 스레드 안에서는 이미 활성 창이다. 그런 위젯을 누르면 Activated 없이 WM_NCACTIVATE만 온다.
        if(m.Msg==0x0086)TakeFocus();
    }
    [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr hWnd,int id,uint modifiers,uint key);
    [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr hWnd,int id);
}
