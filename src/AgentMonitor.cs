using System.Diagnostics;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace AdeNext;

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
        Directory.CreateDirectory(Path.Combine(root,"qa"));
        File.WriteAllText(Path.Combine(root,"qa","monitor-connection-tests.json"),"{\"passed\":true,\"checks\":30}");
    }
}

sealed partial class AgentMonitor : Form
{
    readonly string root;
    readonly WebView2 browser = new() { Dock = DockStyle.Fill };
    readonly Label message = new() { Dock = DockStyle.Fill, Text = "모니터 연결 중", TextAlign = ContentAlignment.MiddleCenter, ForeColor = Color.White };
    readonly System.Windows.Forms.Timer reconnectTimer = new() { Interval=2000 };
    readonly System.Windows.Forms.Timer uiRefreshTimer = new() { Interval=2000 };
    FileSystemWatcher? uiWatcher;
    string? watchedServerRoot;
    Task? connectionTask;
    string? currentAddress;
    string loadedUiRevision="", pendingUiRevision="";
    // routedToTarget: 위젯이 마지막으로 보인 것이 프로젝트나 세션을 지정한 화면인 상태.
    bool browserReady, pendingPiSurface, routedToTarget;
    internal bool suppressActivation;
    protected override bool ShowWithoutActivation => suppressActivation;
    internal AgentMonitor(string root)
    {
        this.root = root;
        Text = "ADE Next · 관제"; BackColor = Color.FromArgb(12,20,34);
        // 처음 크기는 논리 픽셀로 적고 창을 만들 때의 배율(주 모니터)로 키운다. 화면에 다시 놓을 때 작업 영역으로 줄인다(ShowMonitor).
        // 최소 크기는 키우지 않는다. 200%의 1080p 화면에서 키운 최소 크기가 화면보다 커진다.
        Size = LogicalToDeviceUnits(new Size(1440,940)); MinimumSize = new Size(760,600); StartPosition = FormStartPosition.CenterScreen;
        WindowState = FormWindowState.Maximized;
        Controls.Add(browser); Controls.Add(message); Controls.Add(notice);
        notice.Click+=(_,_)=>notice.Visible=false;
        reconnectTimer.Tick += async (_,_) => await RefreshConnectionAsync();
        uiRefreshTimer.Tick += async (_,_) => await CheckUiRefreshAsync();
        VisibleChanged += (_,_) => {
            if(Visible){ if(browserReady && currentAddress != null) uiRefreshTimer.Start(); }
            else uiRefreshTimer.Stop();
        };
        FormClosed += (_,_) => { reconnectTimer.Dispose(); uiRefreshTimer.Dispose(); uiWatcher?.Dispose(); };
        FormClosing += (_, e) => { if (e.CloseReason == CloseReason.UserClosing) { e.Cancel = true; Hide(); } };
    }
    static void ConfigureLinks(WebView2 view,CoreWebView2Environment environment,Func<string?> origin,int adePort)
    {
        view.CoreWebView2.NewWindowRequested += (_, e) =>
        {
            e.Handled = true;
            if (MonitorTarget.InternalLink(e.Uri,origin(),adePort))
                view.CoreWebView2.Navigate(e.Uri);
        };
        view.CoreWebView2.NavigationStarting += (_, e) => { if (!MonitorTarget.InternalLink(e.Uri,origin(),adePort)) e.Cancel = true; };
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
    async Task EnsureBrowserAsync()
    {
        if(browserReady)return;
        var environment=await Profile();
        await browser.EnsureCoreWebView2Async(environment);
        browser.CoreWebView2.Settings.AreDevToolsEnabled = false;
        browser.CoreWebView2.Settings.IsZoomControlEnabled = false;
        browser.ZoomFactor = 1;
        ConfigureLinks(browser,environment,()=>currentAddress,AdeIntegration.Read(root) is { } ade ? new Uri(ade.MonitorUrl).Port : 47950);
        browser.CoreWebView2.NavigationCompleted += (_, e) =>
        {
            message.Visible = !e.IsSuccess;
            if (!e.IsSuccess) { currentAddress=null;message.Text = "모니터를 열지 못했습니다: "+e.WebErrorStatus; }
        };
        browserReady=true;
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
    bool taskLaunchBusy;

    internal void InitializeMonitor()
    {
        if(preview)return;
        Shown+=async (_,_)=>{
            RegisterHotKey(Handle,MonitorHotKey,0x0002|0x0004|0x4000,(uint)Keys.M);
            try{await Program.Pipe!.ListenAsync(Dispatch,monitorLifetime.Token);}
            catch(Exception e){if(!IsDisposed)MessageBox.Show(this,e.Message,"관제 연결");}
        };
        FormClosed+=(_,_)=>{monitorLifetime.Cancel();UnregisterHotKey(Handle,MonitorHotKey);agentMonitor?.Dispose();};
    }
    AgentMonitor ShowMonitor(bool activate=true)
    {
        if(agentMonitor is null || agentMonitor.IsDisposed)agentMonitor=new(root);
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
    async Task<MonitorAck> Dispatch(MonitorRequest request)
    {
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
        else OpenMonitor("pi");
    }
    async void OpenMonitor(string type="monitor",string? project=null,string? session=null)
    {
        try{await Program.Pipe!.SendAsync(new(type,project,session,Guid.NewGuid().ToString("N")));}
        catch(Exception e){ShowMonitor().ShowNotice(e.Message);}
    }
    async void OpenTaskPiSession(ActionItem item)
    {
        if(preview||taskLaunchBusy)return;
        taskLaunchBusy=true;
        try{
            var integration=AdeIntegration.Read(root)??throw new InvalidOperationException("ADE 연결 설정을 확인하세요.");
            using var http=new HttpClient{Timeout=TimeSpan.FromSeconds(5)};
            await AgentMonitor.EnsureService(http,integration.Target());
            string? project=null;
            if(item.ProjectPath is { } folder)
                project=AdeIntegration.FindProject(await http.GetStringAsync(integration.Target().Address+"/api/state"),folder);
            var threadId=string.IsNullOrWhiteSpace(item.ThreadId)?null:item.ThreadId.Trim();
            if(project is null&&threadId is null)
                throw new InvalidOperationException(item.ProjectPath is null?"이 할 일에는 연결된 프로젝트나 Pi 세션이 없습니다.":"ADE에 등록된 프로젝트를 찾을 수 없습니다.");
            // 위젯 내부 호출은 60초 파이프 제한을 거치지 않고 Dispatch(routeGate)를 직접 호출한다.
            await Dispatch(new("pi-resume",project,threadId,Guid.NewGuid().ToString("N")));
        }catch(Exception e){ShowMonitor().ShowNotice(e.Message);}
        finally{taskLaunchBusy=false;}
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
    }
    [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr hWnd,int id,uint modifiers,uint key);
    [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr hWnd,int id);
}
