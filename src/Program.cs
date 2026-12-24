using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace AdeBlue;

// 할 일 파일의 형식은 review-schema.json과 안내/할 일 형식.md에 있다. Parse를 거친 뒤에는 Status, CodexActions, Limitations가 비어 있지 않다.
record ActionItem(string Project, string Action, string? Reason, string Status, string? Confidence,
    string? Evidence, string? ProjectPath, string? ThreadId, string? Id = null, string? Origin = null, string? DueAt = null);
record Snapshot(int SchemaVersion, string? ReviewedAt, string? SourceSignature, string? Summary,
    ActionItem[] UserActions, ActionItem[] CodexActions, string[] Limitations, int ControlRevision = 0, string? UpdatedAt = null);
enum HeartbeatState { Ok, Delayed, Error, Paused }
enum CardLaunchStatus { Launching, Opened, Failed }
sealed record TodoRefreshStatus(string? Status, DateTimeOffset? CheckedAt, string? Reason, int? IntervalMinutes);
sealed record CardLaunchFeedback(CardLaunchStatus Status, DateTimeOffset UpdatedAt, string? Message);
sealed record UndoDismissEntry(string Section, ActionItem Item, string DismissKey, int OriginalIndex);

static class Program
{
    internal const int DefaultVisibleActions = 3;
    internal const int MaxSectionActions = 10;
    internal static MonitorPipe? Pipe;
    internal static readonly JsonSerializerOptions Json = new() { PropertyNameCaseInsensitive = true,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase, WriteIndented = true };
    [STAThread]
    static void Main(string[] args)
    {
        ApplicationConfiguration.Initialize();
        var root = Directory.GetParent(AppContext.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar))!.FullName;
        Directory.CreateDirectory(Path.Combine(root, "data"));
        if (args.Contains("--self-test")) { SelfTest(root); return; }
        if (args.Contains("--test-ade-integration")) { AdeIntegration.SelfTest(root); return; }
        if (args.Contains("--test-ade-launcher")) { LauncherProcessTest.Run(root).GetAwaiter().GetResult(); return; }
        if (args.Contains("--test-monitor-target")) { MonitorTarget.SelfTest(root); return; }
        if (args.Contains("--test-design")) { WidgetDesignTest.Run(root); return; }
        if (args.Contains("--test-taskbar")) { TaskbarUsageTest.Run(root); return; }
        if (args.Contains("--test-stall-probe")) { StallProbeTest.Run(root); return; }
        if (args.Contains("--test-widget-raise")) { Environment.ExitCode = WidgetRaiseTest.Run(root, args); return; }
        if (args.Contains("--probe-taskbar")) { ProbeTaskbar(root); return; }
        if (args.Contains("--print-settings")) { PrintSettings(root); return; }
        var dataIndex=Array.IndexOf(args,"--data-directory");
        var dataDirectory=dataIndex>=0 && dataIndex+1<args.Length ? Path.GetFullPath(args[dataIndex+1]) : null;
        if (args.Length >= 2 && args[0] == "--render")
        {
            // --scale 1.5는 150% 배율, --height는 논리 픽셀 높이, --theme는 light|dark 고정 렌더링이다.
            string? Option(string name){var index=Array.IndexOf(args,name);return index>=0&&index+1<args.Length?args[index+1]:null;}
            var scale=Option("--scale") is { } scaleText ? float.Parse(scaleText,System.Globalization.CultureInfo.InvariantCulture) : 1f;
            int? height=Option("--height") is { } heightText ? int.Parse(heightText) : null;
            ThemeMode? renderTheme=Option("--theme")?.Trim().ToLowerInvariant() switch{"light"=>ThemeMode.Light,"dark"=>ThemeMode.Dark,null=>null,_=>throw new ArgumentException("--theme는 light 또는 dark여야 합니다.")};
            if(scale<=0||height<=0)throw new ArgumentException("--scale과 --height는 0보다 커야 합니다.");
            using var preview = new Widget(root, true, dataDirectory, height, scale, previewTheme: renderTheme);
            preview.CreateControl();
            using var bitmap = new Bitmap(preview.Width, preview.Height);
            preview.DrawToBitmap(bitmap, preview.ClientRectangle);
            bitmap.Save(args[1]);
            preview.SaveLayout(args[1]+".layout.json");
            return;
        }
        Pipe=new(dataDirectory);
        if(MonitorRequest.FromArgs(args) is { } request){
            MonitorAck ack;
            try{ack=request.TargetType=="exit"?Pipe.TrySendExit(request):Pipe.Open(request,dataDirectory);}
            catch(Exception error){ack=new(request.RequestId,false,error.Message,0);}
            Console.WriteLine(MonitorPipe.Format(ack));Environment.ExitCode=ack.Ok?0:1;return;
        }
        using var mutex=new Mutex(true,Pipe.MutexName,out var created);
        if(!created)return;
        Application.Run(new Widget(root, false, dataDirectory));
    }
    internal static Snapshot Parse(string text)
    {
        var snapshot = JsonSerializer.Deserialize<Snapshot>(text, Json) ?? throw new InvalidDataException();
        // 손으로 쓰는 파일이 통과하게 꼭 있어야 하는 값은 schemaVersion, userActions, 항목의 project·action뿐이다. 나머지는 있으면 검사한다.
        var agent = snapshot.CodexActions ?? [];
        if (snapshot.SchemaVersion != 1 || snapshot.UserActions is null || snapshot.UserActions.Length > MaxSectionActions || agent.Length > MaxSectionActions ||
            (snapshot.ReviewedAt is not null && !IsoTime(snapshot.ReviewedAt)))
            throw new InvalidDataException("Invalid priority snapshot");
        static bool Absent(string? value) => value is null;
        ActionItem Checked(ActionItem? item)
        {
            if (item is null || string.IsNullOrWhiteSpace(item.Project) || string.IsNullOrWhiteSpace(item.Action) ||
                !(Absent(item.Reason) || !string.IsNullOrWhiteSpace(item.Reason)) || !(Absent(item.Evidence) || !string.IsNullOrWhiteSpace(item.Evidence)) ||
                !(Absent(item.ProjectPath) || Path.IsPathFullyQualified(item.ProjectPath!)) ||
                item.Status is not (null or "blocked" or "decision" or "next" or "uncertain") ||
                item.Confidence is not (null or "high" or "medium" or "low") ||
                item.Origin is not (null or "ai" or "manual"))
                throw new InvalidDataException("Invalid action item");
            return item with { Status = item.Status ?? "next" };
        }
        return snapshot with { UserActions = snapshot.UserActions.Select(Checked).ToArray(), CodexActions = agent.Select(Checked).ToArray(), Limitations = snapshot.Limitations ?? [] };
    }
    // 날짜부터 적은 ISO 8601만 받는다. 지역 설정에 따라 "09:00"이나 "05/06/2026"이 다르게 읽히지 않게 한다.
    internal static bool IsoTime(string value)
        => System.Text.RegularExpressions.Regex.IsMatch(value,@"\A\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}")&&
           DateTimeOffset.TryParse(value,System.Globalization.CultureInfo.InvariantCulture,System.Globalization.DateTimeStyles.AssumeLocal,out _);
    static void SelfTest(string root)
    {
        var empty = new Snapshot(1, DateTimeOffset.Now.ToString("o"), "test", "현재 확인된 사용자 할 일이 없습니다.", [], [], []);
        var encoded = JsonSerializer.Serialize(empty, Json);
        if (Parse(encoded).UserActions.Length != 0) throw new Exception("Empty actions failed");
        var rejected = false;
        try { Parse("{}"); } catch { rejected = true; }
        if (!rejected) throw new Exception("Invalid snapshot accepted");
        var action = new ActionItem("새 프로젝트", "방향을 선택하세요", "선택이 있어야 다음 단계로 진행합니다.",
            "decision", "high", "테스트 입력", root, null);
        var priority = empty with { UserActions = [action] };
        if (Parse(JsonSerializer.Serialize(priority, Json)).UserActions[0].Status != "decision")
            throw new Exception("Action round-trip failed");
        var tenActions = Enumerable.Repeat(action, MaxSectionActions).ToArray();
        if (Parse(JsonSerializer.Serialize(priority with { UserActions = tenActions, CodexActions = tenActions }, Json)).UserActions.Length != MaxSectionActions)
            throw new Exception("Up to 10 actions must be accepted");
        rejected = false;
        try { Parse(JsonSerializer.Serialize(priority with { UserActions = [..tenActions, action] }, Json)); } catch { rejected = true; }
        if (!rejected) throw new Exception("Too many actions accepted");
        // 손으로 쓴 파일: 꼭 있어야 하는 값만 적어도 읽히고, 상태는 '다음 작업'이 된다. 있는 값은 지금처럼 검사한다.
        var minimal = Parse("{\"schemaVersion\":1,\"userActions\":[{\"project\":\"집\",\"action\":\"세금 신고\"}]}");
        if (minimal.UserActions[0].Status != "next" || minimal.CodexActions.Length != 0 || minimal.Limitations.Length != 0 || minimal.ReviewedAt is not null)
            throw new Exception("Minimal hand-written file failed");
        // null은 적지 않은 것과 같다. 시간대 없는 시각은 이 PC의 시각이다.
        if (Parse("{\"schemaVersion\":1,\"reviewedAt\":\"2026-11-27T09:00\",\"codexActions\":null,\"userActions\":[{\"project\":\"집\",\"action\":\"a\",\"reason\":null,\"status\":null,\"projectPath\":null}]}").UserActions[0].Status != "next")
            throw new Exception("Null optional values or local time refused");
        var example = Parse(File.ReadAllText(Path.Combine(root, "settings.example", "priorities.example.json")));
        if (example.UserActions.Length == 0 || example.CodexActions.Length == 0 || example.UserActions.Concat(example.CodexActions).Any(item => item.ProjectPath is not null))
            throw new Exception("Example file must parse and carry no paths");
        foreach (var bad in new[] {
            "{\"schemaVersion\":1,\"userActions\":[{\"project\":\"집\",\"action\":\"a\",\"projectPath\":\"상대\\\\경로\"}]}",
            "{\"schemaVersion\":1,\"userActions\":[{\"project\":\"집\",\"action\":\"a\",\"status\":\"done\"}]}",
            "{\"schemaVersion\":1,\"userActions\":[{\"project\":\"집\",\"action\":\"a\",\"reason\":\" \"}]}",
            "{\"schemaVersion\":1,\"userActions\":[{\"project\":\"집\"}]}",
            "{\"schemaVersion\":1,\"userActions\":[null]}",
            "{\"schemaVersion\":1,\"reviewedAt\":\"어제\",\"userActions\":[]}",
            "{\"schemaVersion\":1,\"reviewedAt\":\"09:00\",\"userActions\":[]}",
            "{\"schemaVersion\":1,\"userActions\":[],\"codexActions\":[" + string.Join(",", Enumerable.Repeat("{\"project\":\"a\",\"action\":\"b\"}", MaxSectionActions + 1)) + "]}",
            "{\"schemaVersion\":1,\"userActions\":[{\"project\":\"집\",\"action\":\"a\",\"confidence\":\"sure\"}]}",
            "{\"schemaVersion\":1,\"userActions\":[{\"project\":\"집\",\"action\":\"a\",\"evidence\":\"\"}]}",
            "{\"schemaVersion\":1,\"userActions\":[{\"project\":\"집\",\"action\":\"a\",\"projectPath\":\"\"}]}",
            "{\"schemaVersion\":2,\"userActions\":[]}",
            "{\"schemaVersion\":1}" }) {
            rejected = false; try { Parse(bad); } catch (Exception error) when (error is InvalidDataException or JsonException) { rejected = true; }
            if (!rejected) throw new Exception("Invalid hand-written file accepted: " + bad);
        }
        if(Oklch.Parse("oklch(0% 0 0)").ToArgb()!=Color.Black.ToArgb()) throw new Exception("OKLCH black failed");
        if(Oklch.Parse("oklch(100% 0 0)").ToArgb()!=Color.White.ToArgb()) throw new Exception("OKLCH white failed");
        var gray=Oklch.Parse("oklch(50% 0 0)");
        if(gray.R!=99 || gray.G!=99 || gray.B!=99) throw new Exception("OKLCH transfer function failed");
        var saturated=Oklch.Parse("oklch(65% 0.4 250)");
        if(saturated.B<=saturated.R) throw new Exception("OKLCH gamut mapping failed");
        var alphaColor=Oklch.Parse("oklch(50% 0 0 / 0.25)");
        if(alphaColor.A!=64 || alphaColor.R!=99) throw new Exception("OKLCH alpha failed");
        if(Oklch.Parse("oklch(50% 0 0 / 50%)").A!=128) throw new Exception("OKLCH percent alpha failed");
        if(Math.Abs(Oklch.ApcaContrast(Color.Black,Color.White)-106.0)>1.5 || Math.Abs(Oklch.ApcaContrast(Color.White,Color.Black)+107.9)>1.5) throw new Exception("APCA reference vector failed");
        rejected=false; try{Oklch.Parse("rgb(1,2,3)");}catch(FormatException){rejected=true;}
        if(!rejected) throw new Exception("Non OKLCH palette accepted");
        Usage.SelfTest();
        WidgetScreen.SelfTest();
        ExitRequestSelfTest();
        // Placement follows the primary work area: single monitor, taskbar on top, and a smaller remote-desktop session.
        if(Widget.PlacementFor(new(0,0,2560,1392),432)!=new Rectangle(2128,0,432,1392)) throw new Exception("Placement on single monitor failed");
        if(Widget.PlacementFor(new(0,48,1920,1032),432)!=new Rectangle(1488,48,432,1032)) throw new Exception("Placement below top taskbar failed");
        if(Widget.PlacementFor(new(0,0,1366,728),432)!=new Rectangle(934,0,432,728)) throw new Exception("Placement in remote session failed");
        if(Widget.PlacementFor(new(0,0,2560,1392),432,180)!=new Rectangle(2128,0,432,180)||Widget.PlacementFor(new(0,0,1366,728),432,900)!=new Rectangle(934,0,432,728)) throw new Exception("Content-height placement failed");
        if(!Widget.MonitorIsReachable(new(0,0,2560,1392),new(560,226,1440,940))) throw new Exception("Visible monitor window rejected");
        if(Widget.MonitorIsReachable(new(0,0,2560,1392),new(3568,329,1440,940))) throw new Exception("Off-screen monitor window accepted");
        if(Widget.MonitorIsReachable(new(0,0,1366,728),new(1300,100,1440,940))) throw new Exception("Barely visible monitor window accepted");
        Directory.CreateDirectory(Path.Combine(root, "qa"));
        File.WriteAllText(Path.Combine(root, "qa", "self-test.json"), "{\"passed\":true,\"checks\":56}");
    }
    // 종료 요청은 떠 있는 위젯에만 가고, 답이 간 뒤에 닫으며, 답하지 않는 위젯을 오래 기다리지 않는다. 실제 위젯과 겹치지 않는 이름을 쓴다.
    static void ExitRequestSelfTest()
    {
        static void Check(bool ok,string message){if(!ok)throw new Exception(message);}
        var folder=Path.Combine(Path.GetTempPath(),"adeblue-exit-test-"+Guid.NewGuid().ToString("N"));
        var pipe=new MonitorPipe(folder);
        var request=MonitorRequest.FromArgs(["--exit","--request-id","stop-1"])!;
        Check(request==new MonitorRequest("exit",null,null,"stop-1")&&MonitorRequest.FromArgs(["--exit"])!.RequestId.Length==32,"--exit was not read as an exit request");
        Check(pipe.TrySendExit(request)==new MonitorAck("stop-1",true,null,0),"Exit without a widget did not succeed");
        Check(!Mutex.TryOpenExisting(pipe.MutexName,out _)&&!Directory.Exists(folder),"Exit without a widget started one");
        using var owner=new Mutex(true,pipe.MutexName);
        int Refused(){
            var watch=Stopwatch.StartNew();
            try{pipe.TrySendExit(request,400);}catch(Exception error) when(error is TimeoutException or OperationCanceledException){return (int)watch.ElapsedMilliseconds;}
            throw new Exception("An unanswered exit request succeeded");
        }
        Check(Refused()<3000,"Exit waited too long for a widget that is not listening");
        using(var stuck=new CancellationTokenSource()){
            var silent=Task.Run(()=>pipe.ListenAsync(_=>new TaskCompletionSource<MonitorAck>().Task,stuck.Token));
            Check(Refused()<3000,"Exit waited too long for a widget that does not answer");
            stuck.Cancel();silent.Wait(5000);
        }
        using var stop=new CancellationTokenSource();
        var steps=new System.Collections.Concurrent.ConcurrentQueue<string>();using var closed=new ManualResetEventSlim();
        var listening=Task.Run(()=>pipe.ListenAsync(received=>{steps.Enqueue("dispatch "+received.TargetType);return Task.FromResult(new MonitorAck(received.RequestId,received.TargetType=="exit",null,Environment.ProcessId));},
            // 위젯이 닫힐 때처럼 연결의 수명을 끊는다. 답이 먼저 나가지 않았으면 요청한 쪽이 답을 받지 못한다.
            stop.Token,received=>{steps.Enqueue("close "+received.TargetType);stop.Cancel();closed.Set();}));
        Check(!Task.Run(()=>pipe.SendAsync(new("other",null,null,"other-1"))).GetAwaiter().GetResult().Ok,"A refused request was accepted");
        Check(pipe.TrySendExit(request)==new MonitorAck("stop-1",true,null,Environment.ProcessId)&&closed.Wait(5000)&&steps.SequenceEqual(["dispatch other","dispatch exit","close exit"]),"Exit was not answered before closing: "+string.Join(", ",steps));
        listening.Wait(5000);
    }
    // 설치 스크립트와 검증이 Node, PowerShell과 같은 값을 읽는지 견줄 때 쓴다.
    static void PrintSettings(string root)
    {
        // 설치 스크립트는 오류 출력까지 합쳐 JSON으로 읽는다. 안내는 ade.warning에 담는다.
        AdeIntegration.Warn=_=>{};
        var settings=WidgetSettings.Read(root);var ade=AdeIntegration.Read(root,settings);
        Console.WriteLine(JsonSerializer.Serialize(new{settings.SettingsDir,settings.RuntimeDir,settings.Port,settings.Font,fontFamily=settings.FontFamily(),theme=settings.Theme??"system",settings.Monitor,settings.TodoSource,settings.TodoCloudFolder,usage=settings.UsageRows,taskbar=settings.TaskbarConfig,screens=WidgetScreen.Current(),
            ade=ade is null?null:new{ade.AppRoot,ade.Launcher,ade.MonitorUrl,ade.RuntimeDir,source=ade.Warning is null&&File.Exists(Path.Combine(root,"data","ade-integration.json"))?"data/ade-integration.json":"settings",ade.Warning}},Json));
    }
    static void ProbeTaskbar(string root)
    {
        var settings = WidgetSettings.Read(root);
        var screen = WidgetScreen.Pick(settings.Monitor);
        var snapshot = TaskbarHost.Probe(screen, appBarFullscreen: false, selfPid: Environment.ProcessId, thirdPartyTracker: null, isFirstProbe: true);
        var filtered = TaskbarLayout.FilterReliableObstacles(snapshot.Obstacles, snapshot.TaskbarRect);
        Console.WriteLine(JsonSerializer.Serialize(new
        {
            screen = screen.DeviceName,
            scale = screen.Scale,
            monitorBounds = snapshot.MonitorBounds,
            taskbarHwnd = snapshot.TaskbarHwnd.ToInt64(),
            taskbarRect = snapshot.TaskbarRect,
            taskbarVisible = snapshot.TaskbarVisible,
            fullscreenActive = snapshot.FullscreenActive,
            explorerLayoutReliable = snapshot.ExplorerLayoutReliable,
            rawObstacleCount = snapshot.Obstacles.Count,
            obstacles = filtered
        }, Json));
    }
    internal static string ReadShared(string path)
    {using var stream=new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.ReadWrite|FileShare.Delete);using var reader=new StreamReader(stream);return reader.ReadToEnd();}
}

sealed partial class Widget : Form
{
    readonly string root;
    readonly string data;
    readonly bool preview;
    readonly int? previewHeight;
    readonly System.Windows.Forms.Timer timer = new() { Interval = 2000 };
    readonly System.Windows.Forms.Timer refreshTimer = new() { Interval = 60000 };
    readonly System.Windows.Forms.Timer transientNoticeTimer = new() { Interval = 5000 };
    readonly System.Windows.Forms.Timer launchClearTimer = new() { Interval = 4000 };
    readonly NotifyIcon tray = new();
    readonly ToolTip tip = new();
    readonly ThemeEngine themeEngine;
    ThemeTokens theme = null!;
    ThemePreference themePreference;
    bool lastSystemAppDark;
    Color background,backgroundTop,backgroundBottom,card,cardProject,manualCard,manualCardHover,manualBorder,manualAccent,manualSecondary,manualMuted,foreground,muted,accentFill,accentInk,accentOnFill,border,gaugeTrack,outline,specular,controlFill,controlBorder,controlInk,scrollThumbColor,scrollThumbAmbient,placeholder,attention,secondary,cardHover,progress;
    ToolStripMenuItem? themeMenuSystem,themeMenuLight,themeMenuDark;
    // 그리는 글꼴은 배율을 넣은 픽셀 크기다. 배치를 재는 글꼴(measure*)은 100% 크기라, 줄 바꿈과 줄 높이가 배율마다 같고 S()로 키운다.
    Font small=null!,normal=null!,bold=null!,heading=null!,titleFont=null!,titleRegular=null!,buttonFont=null!,captionFont=null!;
    Font measureSmall=null!,measureNormal=null!,measureBold=null!,measureHeading=null!,measureTitle=null!,measureTitleRegular=null!,measureButton=null!,measureCaption=null!;
    readonly string fontFamily;
    readonly string? monitorChoice;
    // 할 일 파일(없으면 할 일 영역을 그리지 않는다)과 보일 사용량 줄. 둘 다 설정에서 온다.
    readonly string? settingsDir;
    readonly string? todoPath;
    readonly string? todoCloudFolder;
    readonly bool isolateTodoCloud;
    readonly HashSet<string> pendingDismissKeys = new(StringComparer.OrdinalIgnoreCase);
    readonly List<UndoDismissEntry> undoDismissStack = [];
    readonly Dictionary<string, CardLaunchFeedback> launchStates = new(StringComparer.Ordinal);
    string? activeLaunchKey;
    string? transientHeaderNotice;
    TodoRefreshStatus? todoRefreshStatus;
    HeartbeatState paintedHeartbeatState = HeartbeatState.Ok;
    string? paintedHeartbeatTooltip;
    readonly IReadOnlyList<UsageRow> usageRows;
    readonly TaskbarSettings taskbarSettings;
    TaskbarUsageBar? taskbarBar;
    UsageRefresher? usageRefresher;
    TodoCloudSync? todoCloudSync;
    StallProbe? stallProbe;
    ToolStripItem? taskbarMenu,usageDetailMenu;
    ToolStripMenuItem restoreMenu = null!;
    readonly int previewFullHeight;
    // 할 일 영역이 없을 때의 논리 높이. 할 일이 있으면 null이고 작업 영역 전체 높이를 쓴다.
    int? fitHeight;
    // settings.json을 읽지 못했을 때의 이유. 위젯은 기본값으로 뜨고 제목 아래에 알린다.
    readonly string? settingsError;
    DateTimeOffset snapshotTime;
    FileSystemWatcher? todoWatcher;
    ToolStripItem pauseMenu=null!;
    float scale=1;
    Rectangle reviewTimeBounds,usageBounds;
    readonly Dictionary<string,UsageReading> usage = [];
    readonly HashSet<string> usageReadErrors = [];
    readonly List<(Rectangle Rect,string Provider)> usageTargets = [];
    string? usageHash,paintedUsageHash;
    FileSystemWatcher? dataWatcher;
    bool paused;
    Snapshot? snapshot;
    string? readError;
    DateTime lastFileTime;
    string? loadedHash;
    string? paintedHash;
    bool attached;
    IntPtr attachedHost;
    int placementRevision;
    EventHandler? displayChanged;
    Microsoft.Win32.UserPreferenceChangedEventHandler? preferenceChanged;
    Microsoft.Win32.SessionSwitchEventHandler? sessionChanged;
    Microsoft.Win32.PowerModeChangedEventHandler? powerModeChanged;
    DateTimeOffset widgetActiveSince = DateTimeOffset.Now;
    readonly List<(Rectangle Rect, string Section, ActionItem Item)> clickable = [];
    readonly List<Rectangle> drawnCards = [];

    // settingsOverride는 검사가 설정 파일 없이 할 일 출처와 사용량 줄을 줄 때 쓴다. previewTheme는 --render와 테스트의 결정적 모드 고정에 쓴다.
    public Widget(string root, bool preview, string? dataDirectory = null, int? previewHeight = null, float previewScale = 1, WidgetSettings? settingsOverride = null, ThemeMode? previewTheme = null)
    {
        this.root = root; this.preview = preview; this.previewHeight = preview ? previewHeight : null; data = dataDirectory ?? Path.Combine(root, "data");
        // 설정 파일이 깨져도 위젯은 주 모니터에 뜬다. 깨진 값은 관제를 열 때 그 오류로 알린다.
        WidgetSettings? settings=settingsOverride;
        if(settings is null)try{settings=WidgetSettings.Read(root);}catch(InvalidDataException error){settings=null;settingsError=error.Message;}
        fontFamily=settings?.FontFamily()??WidgetSettings.Family(null);monitorChoice=settings?.Monitor;
        settingsDir=settings?.SettingsDir;
        // --data-directory를 주면(렌더와 검사) 그 폴더의 priorities.json이 설정의 출처보다 먼저고 클라우드/Worker 내보내기도 차단한다.
        // 그 파일이 없으면 할 일 출처를 설정하지 않은 설치처럼 뜬다.
        isolateTodoCloud=settingsOverride is null&&dataDirectory is not null;
        var isolatedTodo=Path.Combine(data,"priorities.json");
        todoPath=isolateTodoCloud?(File.Exists(isolatedTodo)?isolatedTodo:null):settings?.TodoSource;
        todoCloudFolder=isolateTodoCloud?null:settings?.TodoCloudFolder;
        usageRows=settings?.UsageRows??[];
        taskbarSettings=settings?.TaskbarConfig??new();
        var screen=preview?WidgetScreen.Pick(null):WidgetScreen.Pick(monitorChoice);
        ApplyScale(preview?previewScale:screen.Scale);
        if(preview) themeEngine=ThemeEngine.Load(root);
        else{
            try{themeEngine=ThemeEngine.Load(root);}
            catch(Exception error){themeEngine=ThemeEngine.Fallback();settingsError=settingsError is null?$"테마 파일 오류({error.Message})":settingsError+" · 테마 파일 오류";}
        }
        if(preview){
            themePreference=previewTheme is { } forced ? (forced==ThemeMode.Dark?ThemePreference.Dark:ThemePreference.Light) : ThemePreference.Light;
            lastSystemAppDark=false;
        }else{
            themePreference=ThemeEngine.TryReadOverride(data) ?? settings?.ThemePreference ?? ThemePreference.System;
            lastSystemAppDark=ThemeEngine.IsSystemAppDark();
        }
        ApplyThemeTokens(themeEngine.Resolve(themePreference,lastSystemAppDark),invalidate:false);
        Text = "ADE Blue"; FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false; TopMost = false; StartPosition = FormStartPosition.Manual;
        // WinForms가 켜는 '탭 정지' 비트는 최상위 창에서 '최대화 버튼'으로 읽힌다. 그대로 두면 올라간 위젯이 Win+위쪽 화살표에 화면 전체로 커진다.
        TabStop = false;
        BackColor = background; ForeColor = foreground;
        DoubleBuffered = true;
        KeyPreview = true;
        // 배율은 ApplyScale이 직접 맞춘다. WinForms가 한 번 더 키우지 않게 한다.
        AutoScaleMode = AutoScaleMode.None;
        var area = screen.WorkArea;
        // 미리보기의 높이는 논리 픽셀이다. 주지 않으면 주 모니터 작업 영역의 논리 높이로 그린다.
        previewFullHeight = this.previewHeight ?? (int)Math.Round(area.Height / screen.Scale);
        ClientSize = new Size(S(DesignWidth), preview ? S(previewFullHeight) : area.Height);
        Location = new Point(area.Right - Width, area.Top);
        var menu = new ContextMenuStrip();
        var moveProjectMenu=menu.Items.Add("Pi 세션 이어가기");
        moveProjectMenu.Visible=false;
        moveProjectMenu.Click+=(_,_)=>{if(moveProjectMenu.Tag is ActionItem item)OpenTaskPiSession(item);};
        var completeMenu=menu.Items.Add("완료 처리(목록에서 숨기기)");
        completeMenu.Visible=false;
        completeMenu.Click+=(_,_)=>{if(completeMenu.Tag is ValueTuple<string,ActionItem> target)DismissCard(target.Item1,target.Item2);};
        var projectMenu=menu.Items.Add("이 프로젝트를 ADE에서 보기");
        projectMenu.Visible=false;
        projectMenu.Click+=(_,_)=>{if(projectMenu.Tag is ActionItem item)OpenProjectMonitor(item);};
        var folderMenu=menu.Items.Add("프로젝트 폴더 열기");
        folderMenu.Visible=false;
        folderMenu.Click+=(_,_)=>{
            if(folderMenu.Tag is ActionItem item&&item.ProjectPath is { } folder){
                if(Directory.Exists(folder))Process.Start(new ProcessStartInfo(folder){UseShellExecute=true});
                else tip.Show("프로젝트 폴더를 찾을 수 없습니다.\n"+folder,this,PointToClient(Cursor.Position),6000);
            }
        };
        var cardSeparator=new ToolStripSeparator{Visible=false};
        menu.Items.Add(cardSeparator);
        bool menuOpenedFromWidget=false,menuFromTray=false;
        menu.Opening+=(_,_)=>{
            menuOpenedFromWidget=!menuFromTray&&ReferenceEquals(menu.SourceControl,this);
            menuFromTray=false;
            var point=PointToClient(Cursor.Position);
            var hit=menuOpenedFromWidget&&Visible&&ClientRectangle.Contains(point)?clickable.FirstOrDefault(t=>t.Rect.Contains(point)):default;
            var item=hit.Item;
            if(item is not null&&IsActionable(item))SelectTask(hit.Section,item);
            moveProjectMenu.Tag=item;moveProjectMenu.Visible=IsActionable(item);
            if(item is not null&&IsActionable(item))moveProjectMenu.Text=KindOf(item)==CardKind.Session?"Pi 세션 이어가기":"새 Pi 콘솔 열기";
            completeMenu.Tag=item is not null?(hit.Section,item):null;completeMenu.Visible=item is not null;
            projectMenu.Tag=item;projectMenu.Visible=item?.ProjectPath is not null;
            folderMenu.Tag=item;folderMenu.Visible=item?.ProjectPath is not null;
            cardSeparator.Visible=item is not null;
            pauseMenu.Visible=todoPath is not null;
            PopulateRestoreMenu();
            SyncThemeMenuChecks();
            if(taskbarMenu is not null)taskbarMenu.Visible=taskbarBar is not null;
            if(usageDetailMenu is not null)usageDetailMenu.Visible=taskbarBar is not null;
        };
        menu.Items.Add("관제 열기", null, (_, _) => OpenMonitor());
        recentMenu.Enabled=false;menu.Items.Add(recentMenu);
        menu.Items.Add("작업 시작", null, (_, _) => TriggerStartWork(useSelection: menuOpenedFromWidget));
        pauseMenu=menu.Items.Add("할 일 갱신 일시정지 / 재개", null, (_, _) => TogglePause());
        restoreMenu=new ToolStripMenuItem("숨긴 할 일 복원"){Visible=false};
        menu.Items.Add(restoreMenu);
        if(!themeEngine.IsLegacyV1){
            var themeMenu=new ToolStripMenuItem("테마");
            themeMenuSystem=new ToolStripMenuItem("시스템 따르기",null,(_, _)=>SetThemePreference(ThemePreference.System));
            themeMenuLight=new ToolStripMenuItem("라이트",null,(_, _)=>SetThemePreference(ThemePreference.Light));
            themeMenuDark=new ToolStripMenuItem("다크",null,(_, _)=>SetThemePreference(ThemePreference.Dark));
            themeMenu.DropDownItems.AddRange([themeMenuSystem,themeMenuLight,themeMenuDark]);
            menu.Items.Add(themeMenu);
        }
        menu.Items.Add("위젯 보이기 / 숨기기", null, (_, _) => ToggleShown());
        usageDetailMenu=menu.Items.Add("사용량 상세·새로고침", null, (_, _) => taskbarBar?.ShowDetail());
        taskbarMenu=menu.Items.Add("작업 표시줄 위젯 보이기 / 숨기기", null, (_, _) => taskbarBar?.ToggleUserVisible());
        menu.Items.Add("폴더 열기", null, (_, _) => Process.Start(new ProcessStartInfo(root) { UseShellExecute = true }));
        menu.Items.Add("위젯 종료", null, (_, _) => Close());
        ContextMenuStrip = menu;
        tip.SetToolTip(this, "오른쪽 클릭: 메뉴");
        if (!preview)
        {
            tray.Icon = SystemIcons.Information; tray.Text = "ADE Blue";
            tray.ContextMenuStrip = menu; tray.Visible = true;
            tray.MouseUp += (_, e) => { if (e.Button == MouseButtons.Right) menuFromTray = true; };
            tray.DoubleClick += (_, _) => { hiddenBeforeRaise = false; Show(); Invalidate(); };
            Shown += (_, _) => { AttachDesktop(); StartDataWatcher(); todoCloudSync?.Start(); };
            timer.Tick += (_, _) => { CheckRaised(); EnsurePlacement(); };
            timer.Start();
            refreshTimer.Tick += (_, _) => { using var perf = StallProbe.Measure("refreshTimer"); if (todoWatcher is null) StartTodoWatcher(); LoadSnapshot(); LoadRefreshStatus(); LoadUsage(); usageRefresher?.RefreshStale(usageRows, usage, DateTimeOffset.Now); LoadPaused(); todoCloudSync?.EnsureWatchersAndFallbackSync(); FitToContent(); Invalidate(); };
            refreshTimer.Start();
            transientNoticeTimer.Tick += (_, _) => { transientNoticeTimer.Stop(); transientHeaderNotice = null; Invalidate(); };
            launchClearTimer.Tick += (_, _) => ClearExpiredLaunchFeedback();
            // Monitor, resolution, taskbar and remote-session changes all move the primary work area.
            displayChanged = (_, _) => QueuePlacement();
            preferenceChanged = (_, _) => { QueuePlacement(); QueueThemeSync(); };
            sessionChanged = (_, e) => { if (e.Reason == Microsoft.Win32.SessionSwitchReason.SessionUnlock) widgetActiveSince = DateTimeOffset.Now; QueuePlacement(); };
            powerModeChanged = (_, e) => { if (e.Mode == Microsoft.Win32.PowerModes.Resume) { widgetActiveSince = DateTimeOffset.Now; PostDataRefresh(refreshStatusChanged: true); } };
            Microsoft.Win32.SystemEvents.DisplaySettingsChanged += displayChanged;
            Microsoft.Win32.SystemEvents.UserPreferenceChanged += preferenceChanged;
            Microsoft.Win32.SystemEvents.SessionSwitch += sessionChanged;
            Microsoft.Win32.SystemEvents.PowerModeChanged += powerModeChanged;
        }
        LoadSnapshot();
        LoadRefreshStatus();
        LoadUsage();
        LoadPaused();
        InitializeDesign();
        if (!preview) stallProbe = new StallProbe(data, () => attached ? attachedHost : IntPtr.Zero);
        InitializeMonitor();
        if (!preview && todoPath is not null)
        {
            todoCloudSync = new TodoCloudSync(
                root, data, settingsDir, todoPath, todoCloudFolder, isolateTodoCloud,
                forceReload => PostDataRefresh(snapshotChanged: true, forceSnapshotReload: forceReload),
                notice => { if (!IsDisposed && IsHandleCreated) try { BeginInvoke((Action)(() => { if (!IsDisposed) tip.Show(notice, this, new Point(16, 16), 5000); })); } catch (InvalidOperationException) { } });
        }
        FitToContent();
        if (!preview && usageRows.Count > 0)
        {
            usageRefresher = new(root, data);
            usageRefresher.RefreshCompleted += _ => PostDataRefresh(usageChanged: true);
        }
        if (usageRefresher is not null && taskbarSettings.Enabled)
        {
            taskbarBar = new TaskbarUsageBar(
                usageRefresher, usageRows, usage, usageReadErrors, taskbarSettings, monitorChoice,
                themeEngine, () => theme, fontFamily, menu,
                () => { if (!IsDisposed && IsHandleCreated) WriteRuntime(); },
                raiseWidget: todoPath is null ? null : ToggleRaised);
        }
    }

    void ApplyThemeTokens(ThemeTokens next, bool invalidate = true)
    {
        theme = next;
        background = next.Canvas; backgroundTop = next.CanvasTop; backgroundBottom = next.CanvasBottom;
        card = next.Card; cardProject = next.CardProject; cardHover = next.CardHover; placeholder = next.Placeholder;
        foreground = next.TextPrimary; secondary = next.TextSecondary; muted = next.TextMuted;
        border = next.BorderSubtle; outline = next.BorderStrong; specular = next.BorderSpecular;
        accentFill = next.AccentFill; accentInk = next.AccentInk; accentOnFill = next.AccentOnFill;
        attention = next.Attention; progress = next.GaugeFill; gaugeTrack = next.GaugeTrack;
        manualCard = next.ManualCard; manualCardHover = next.ManualCardHover; manualBorder = next.ManualBorder;
        manualAccent = next.ManualAccent; manualSecondary = next.ManualSecondary; manualMuted = next.ManualMuted;
        controlFill = next.ButtonStartFill; controlBorder = next.ButtonStartBorder; controlInk = next.ButtonStartInk;
        scrollThumbColor = next.ScrollbarThumb; scrollThumbAmbient = next.ScrollbarThumbAmbient;
        canvasRows = null;
        if (!IsDisposed)
        {
            BackColor = background; ForeColor = foreground;
            monitorButton.BackColor = backgroundTop; monitorButton.ForeColor = foreground;
            themeButton.BackColor = backgroundTop; themeButton.ForeColor = muted;
            UpdateThemeButtonAppearance();
            agentMonitor?.ApplyTheme(next);
            taskbarBar?.NotifyAppThemeChanged(next);
            if (invalidate)
            {
                designRevision++;
                monitorButton.Invalidate();
                themeButton.Invalidate();
                Invalidate();
            }
        }
    }
    void SyncThemeMenuChecks()
    {
        if (themeMenuSystem is not null) themeMenuSystem.Checked = themePreference == ThemePreference.System;
        if (themeMenuLight is not null) themeMenuLight.Checked = themePreference == ThemePreference.Light;
        if (themeMenuDark is not null) themeMenuDark.Checked = themePreference == ThemePreference.Dark;
    }
    void SetThemePreference(ThemePreference nextPreference)
    {
        if (themeEngine.IsLegacyV1) return;
        themePreference = nextPreference;
        if (!preview) ThemeEngine.WriteOverride(data, nextPreference);
        lastSystemAppDark = preview ? false : ThemeEngine.IsSystemAppDark();
        ApplyThemeTokens(themeEngine.Resolve(themePreference, lastSystemAppDark), invalidate: true);
        SyncThemeMenuChecks();
    }
    void ToggleLightDarkTheme()
    {
        var next = theme.IsDark ? ThemePreference.Light : ThemePreference.Dark;
        SetThemePreference(next);
        // 테마 버튼 클릭 뒤 버튼에 포커스 링이 남지 않게 활성 컨트롤 포커스를 해제한다.
        ActiveControl = null;
    }
    internal void RequestThemeToggleFromMonitor()
    {
        if (IsDisposed) return;
        if (InvokeRequired)
        {
            if (IsHandleCreated)
                try { BeginInvoke((Action)ToggleLightDarkTheme); } catch (InvalidOperationException) { }
            return;
        }
        ToggleLightDarkTheme();
    }
    internal void RequestThemePreferenceFromMonitor(ThemePreference preference)
    {
        if (IsDisposed) return;
        if (InvokeRequired)
        {
            if (IsHandleCreated)
                try { BeginInvoke((Action)(() => SetThemePreference(preference))); } catch (InvalidOperationException) { }
            return;
        }
        SetThemePreference(preference);
    }
    void QueueThemeSync()
    {
        if (preview || themeEngine.IsLegacyV1 || IsDisposed || !IsHandleCreated) return;
        try { BeginInvoke((Action)SyncSystemThemeIfNeeded); } catch (InvalidOperationException) { }
    }
    void SyncSystemThemeIfNeeded()
    {
        if (preview || themeEngine.IsLegacyV1 || IsDisposed) return;
        var nextDark = ThemeEngine.IsSystemAppDark();
        if (nextDark == lastSystemAppDark) return;
        lastSystemAppDark = nextDark;
        if (themePreference == ThemePreference.System)
            ApplyThemeTokens(themeEngine.Resolve(ThemePreference.System, nextDark), invalidate: true);
    }

    void LoadPaused() => paused = File.Exists(Path.Combine(data, "paused"));
    void TogglePause()
    {
        var path = Path.Combine(data, "paused");
        if (File.Exists(path)) { File.Delete(path); paused = false; } else { File.WriteAllText(path, "paused"); paused = true; }
        Invalidate();
    }
    static string EscapeMenuText(string text) => text.Replace("&", "&&");
    static string ShortMenuLabel(string project, string action)
    {
        var compact = action.Length > 38 ? action[..37].TrimEnd() + "…" : action;
        return EscapeMenuText($"[{project}] {compact}");
    }
    void PopulateRestoreMenu()
    {
        restoreMenu.Visible = todoPath is not null;
        var oldItems = restoreMenu.DropDownItems.Cast<ToolStripItem>().ToArray();
        restoreMenu.DropDownItems.Clear();
        foreach (var old in oldItems) old.Dispose();
        if (todoPath is null) return;
        var dismissed = TodoCloudSync.ReadDismissed(data, maxCount: 10);
        if (dismissed.Count == 0)
        {
            restoreMenu.Text = "숨긴 할 일 복원 (없음)";
            restoreMenu.Enabled = false;
            return;
        }
        restoreMenu.Text = $"숨긴 할 일 복원 ({dismissed.Count})";
        restoreMenu.Enabled = true;
        foreach (var entry in dismissed)
        {
            var key = entry.Key;
            var item = new ToolStripMenuItem(ShortMenuLabel(entry.Project, entry.Action));
            item.Click += (_, _) => todoCloudSync?.QueueRestore(key, all: false);
            restoreMenu.DropDownItems.Add(item);
        }
        restoreMenu.DropDownItems.Add(new ToolStripSeparator());
        var allItem = new ToolStripMenuItem("모두 복원");
        allItem.Click += (_, _) => todoCloudSync?.QueueRestore(null, all: true);
        restoreMenu.DropDownItems.Add(allItem);
    }
    static string NormalizeDismissPart(string? value)
        => string.IsNullOrWhiteSpace(value) ? "" : Regex.Replace(value.Normalize(NormalizationForm.FormC), @"\s+", " ").Trim().ToLowerInvariant();
    // todo-sync/todo-overrides.mjs의 makeItemKey와 동일한 정규화 규칙으로 완료·복원 키를 맞춘다.
    internal static string DismissPendingKey(string section, string project, string action)
        => $"{(section == "에이전트가 이어갈 일" ? "agent" : "user")}::{NormalizeDismissPart(project)}::{NormalizeDismissPart(action)}";
    void ShowTransientHeaderNotice(string message, int durationMs = 5000)
    {
        transientHeaderNotice = message;
        if (!preview)
        {
            transientNoticeTimer.Stop();
            transientNoticeTimer.Interval = Math.Max(500, durationMs);
            transientNoticeTimer.Start();
        }
        Invalidate();
    }
    void DismissCard(string section, ActionItem item)
    {
        var pendingKey = DismissPendingKey(section, item.Project, item.Action);
        pendingDismissKeys.Add(pendingKey);
        var origIndex = 0;
        // 백그라운드 파일 반영 전에 메모리 스냅샷에서 즉시 제거해 0ms 반응성을 확보한다.
        if (snapshot is not null)
        {
            var src = section == "내가 할 일" ? snapshot.UserActions : snapshot.CodexActions;
            origIndex = Array.FindIndex(src, x => ReferenceEquals(x, item));
            if (origIndex < 0) origIndex = 0;
            var nextUser = section == "내가 할 일" ? snapshot.UserActions.Where(x => !ReferenceEquals(x, item)).ToArray() : snapshot.UserActions;
            var nextAgent = section == "에이전트가 이어갈 일" ? snapshot.CodexActions.Where(x => !ReferenceEquals(x, item)).ToArray() : snapshot.CodexActions;
            snapshot = snapshot with { UserActions = nextUser, CodexActions = nextAgent };
            if (snapshot.UserActions.Length <= Program.DefaultVisibleActions) expandUserActions = false;
            if (snapshot.CodexActions.Length <= Program.DefaultVisibleActions) expandAgentActions = false;
            SyncSelectedTask();
            designRevision++;
            FitToContent();
        }
        undoDismissStack.Add(new UndoDismissEntry(section, item, pendingKey, origIndex));
        if (undoDismissStack.Count > 20) undoDismissStack.RemoveAt(0);
        ShowTransientHeaderNotice("완료 처리됨 · Ctrl+Z로 되돌리기", 5000);
        todoCloudSync?.QueueDismiss(section, item, () =>
        {
            if (!IsDisposed && IsHandleCreated)
            {
                try { BeginInvoke((Action)(() => pendingDismissKeys.Remove(pendingKey))); } catch (InvalidOperationException) { }
            }
        });
    }
    internal bool UndoLastDismiss()
    {
        if (undoDismissStack.Count == 0) return false;
        var entry = undoDismissStack[^1];
        undoDismissStack.RemoveAt(undoDismissStack.Count - 1);
        pendingDismissKeys.Remove(entry.DismissKey);
        if (snapshot is not null)
        {
            if (entry.Section == "내가 할 일")
            {
                var list = snapshot.UserActions.ToList();
                if (!list.Any(x => DismissPendingKey("내가 할 일", x.Project, x.Action) == entry.DismissKey))
                {
                    list.Insert(Math.Clamp(entry.OriginalIndex, 0, list.Count), entry.Item);
                    snapshot = snapshot with { UserActions = list.Take(Program.MaxSectionActions).ToArray() };
                }
            }
            else
            {
                var list = snapshot.CodexActions.ToList();
                if (!list.Any(x => DismissPendingKey("에이전트가 이어갈 일", x.Project, x.Action) == entry.DismissKey))
                {
                    list.Insert(Math.Clamp(entry.OriginalIndex, 0, list.Count), entry.Item);
                    snapshot = snapshot with { CodexActions = list.Take(Program.MaxSectionActions).ToArray() };
                }
            }
            if (IsActionable(entry.Item)) SelectTask(entry.Section, entry.Item);
            else ClearSelectedTask();
            designRevision++;
            FitToContent();
        }
        ShowTransientHeaderNotice("복원됨", 2500);
        todoCloudSync?.QueueRestore(entry.DismissKey, all: false);
        return true;
    }
    void LoadRefreshStatus()
    {
        try
        {
            var path = Path.Combine(data, "todo-refresh-status.json");
            if (!File.Exists(path)) { todoRefreshStatus = null; return; }
            using var doc = JsonDocument.Parse(Program.ReadShared(path).TrimStart('\uFEFF'));
            var rootEl = doc.RootElement;
            if (rootEl.ValueKind != JsonValueKind.Object) { todoRefreshStatus = null; return; }
            string? status = rootEl.TryGetProperty("status", out var st) && st.ValueKind == JsonValueKind.String ? st.GetString() : null;
            DateTimeOffset? checkedAt = rootEl.TryGetProperty("checkedAt", out var ca) && ca.ValueKind == JsonValueKind.String && DateTimeOffset.TryParse(ca.GetString(), out var parsed) ? parsed : null;
            string? reason = rootEl.TryGetProperty("reason", out var rs) && rs.ValueKind == JsonValueKind.String ? rs.GetString() : null;
            int? interval = rootEl.TryGetProperty("intervalMinutes", out var iv) && iv.ValueKind == JsonValueKind.Number && iv.TryGetInt32(out var minutes) ? minutes : null;
            todoRefreshStatus = new TodoRefreshStatus(status, checkedAt, reason, interval);
        }
        catch { todoRefreshStatus = null; }
    }
    // 할 일 파일이 있으면 읽는다. 출처가 없거나 파일이 없으면 읽어 둔 할 일을 비워 할 일 영역을 그리지 않는다.
    // 파일이 있는데 읽지 못하면 앞서 읽은 할 일을 두고 알린다.
    void LoadSnapshot()
    {
        try
        {
            if (todoPath is null || !File.Exists(todoPath))
            {
                if (snapshot is null && readError is null) return;
                snapshot = null; readError = null; loadedHash = null; lastFileTime = default;
                expandUserActions = false; expandAgentActions = false;
                ClearSelectedTask();
                if (!preview && IsHandleCreated) WriteRuntime();
                return;
            }
            // 고친 시각이 같아도 내용이 다를 수 있어(복사, 같은 틱 안의 두 번 저장) 내용의 해시로 가린다. 파일이 작아 매번 읽어도 된다.
            var modified = File.GetLastWriteTimeUtc(todoPath);
            var text=Program.ReadShared(todoPath);
            var hash=Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(text)));
            if (hash == loadedHash && readError is null && modified == lastFileTime) return;
            var candidate = Program.Parse(text);
            if (pendingDismissKeys.Count > 0)
            {
                candidate = candidate with
                {
                    UserActions = candidate.UserActions.Where(x => !pendingDismissKeys.Contains(DismissPendingKey("내가 할 일", x.Project, x.Action))).ToArray(),
                    CodexActions = candidate.CodexActions.Where(x => !pendingDismissKeys.Contains(DismissPendingKey("에이전트가 이어갈 일", x.Project, x.Action))).ToArray(),
                };
            }
            snapshot = candidate; lastFileTime = modified; readError = null;
            if (candidate.UserActions.Length <= Program.DefaultVisibleActions) expandUserActions = false;
            if (candidate.CodexActions.Length <= Program.DefaultVisibleActions) expandAgentActions = false;
            SyncSelectedTask();
            // reviewedAt을 적지 않은 손 파일은 파일을 고친 시각을 보인다.
            snapshotTime = candidate.ReviewedAt is { } reviewed ? DateTimeOffset.Parse(reviewed,System.Globalization.CultureInfo.InvariantCulture,System.Globalization.DateTimeStyles.AssumeLocal) : new DateTimeOffset(modified);
            var previousHash=loadedHash;
            loadedHash=hash;
            if (!preview && previousHash is not null && previousHash != hash) todoCloudSync?.NotifyLocalTodoChanged();
            if (!preview && IsHandleCreated) WriteRuntime();
        }
        catch { readError = "할 일 파일을 읽지 못했습니다."; }
    }
    bool TodoShown => todoPath is not null && (snapshot is not null || readError is not null);
    void StartDataWatcher()
    {
        try
        {
            dataWatcher=new FileSystemWatcher(data,"*"){NotifyFilter=NotifyFilters.FileName|NotifyFilters.LastWrite};
            void Changed(string path){
                var name=Path.GetFileName(path);
                if(name=="paused")PostDataRefresh(pausedChanged:true);
                else if(string.Equals(name,"todo-refresh-status.json",StringComparison.OrdinalIgnoreCase))PostDataRefresh(refreshStatusChanged:true);
                else if(usageRows.Any(row=>name=="usage-"+row.Id+".json"))PostDataRefresh(usageChanged:true);
            }
            dataWatcher.Created+=(_,e)=>Changed(e.FullPath);dataWatcher.Changed+=(_,e)=>Changed(e.FullPath);dataWatcher.Deleted+=(_,e)=>Changed(e.FullPath);
            dataWatcher.Renamed+=(_,e)=>{Changed(e.FullPath);Changed(e.OldFullPath);};
            dataWatcher.Error+=(_,_)=>PostDataRefresh(snapshotChanged:true,usageChanged:true,pausedChanged:true,refreshStatusChanged:true);dataWatcher.EnableRaisingEvents=true;
        }
        catch{}
        StartTodoWatcher();
    }
    // 할 일 파일은 data 밖에 있을 수 있어 그 폴더를 따로 본다. 폴더가 아직 없으면 1분 주기의 다시 읽기가 폴더가 생긴 뒤 다시 붙인다.
    void StartTodoWatcher()
    {
        try
        {
            if(todoPath is null||Path.GetDirectoryName(todoPath) is not { } folder||!Directory.Exists(folder))return;
            todoWatcher=new FileSystemWatcher(folder,Path.GetFileName(todoPath)){NotifyFilter=NotifyFilters.FileName|NotifyFilters.LastWrite};
            todoWatcher.Created+=(_,_)=>PostDataRefresh(snapshotChanged:true);todoWatcher.Changed+=(_,_)=>PostDataRefresh(snapshotChanged:true);
            todoWatcher.Renamed+=(_,_)=>PostDataRefresh(snapshotChanged:true);todoWatcher.Deleted+=(_,_)=>PostDataRefresh(snapshotChanged:true);
            todoWatcher.Error+=(_,_)=>PostDataRefresh(snapshotChanged:true);todoWatcher.EnableRaisingEvents=true;
        }
        catch{}
    }
    [Flags] enum RefreshParts { None = 0, Snapshot = 1, Usage = 2, Paused = 4, ForceReload = 8, RefreshStatus = 16 }
    int pendingRefreshParts, refreshQueued;
    // 파일 감시기 알림은 몇 ms 사이에 여러 번 온다. 바뀐 것만 모아 두고 UI 콜백은 하나만 예약한다.
    internal void PostDataRefresh(bool snapshotChanged=false,bool usageChanged=false,bool pausedChanged=false,bool forceSnapshotReload=false,bool refreshStatusChanged=false)
    {
        if(IsDisposed||!IsHandleCreated)return;
        var parts=(snapshotChanged?RefreshParts.Snapshot:0)|(usageChanged?RefreshParts.Usage:0)|(pausedChanged?RefreshParts.Paused:0)|(forceSnapshotReload?RefreshParts.ForceReload:0)|(refreshStatusChanged?RefreshParts.RefreshStatus:0);
        Interlocked.Or(ref pendingRefreshParts,(int)parts);
        if(Interlocked.Exchange(ref refreshQueued,1)!=0)return;
        try{BeginInvoke((Action)ApplyDataRefresh);}catch(InvalidOperationException){Interlocked.Exchange(ref refreshQueued,0);}
    }
    // 검사가 콜백마다 예약 해제와 꺼내기 사이에 끼어드는 자리.
    internal Action? TestRefreshCallback;
    void ApplyDataRefresh()
    {
        // 예약 표시를 먼저 내린다. 모은 것을 먼저 꺼내면 그 사이에 온 알림이 예약된 줄 알고 지나가 빠진다.
        Interlocked.Exchange(ref refreshQueued,0);
        TestRefreshCallback?.Invoke();
        var parts=(RefreshParts)Interlocked.Exchange(ref pendingRefreshParts,0);
        if(IsDisposed||parts==RefreshParts.None)return;
        using var perf=StallProbe.Measure("PostDataRefresh");
        if(parts.HasFlag(RefreshParts.ForceReload))loadedHash=null;
        if(parts.HasFlag(RefreshParts.Snapshot))LoadSnapshot();
        if(parts.HasFlag(RefreshParts.RefreshStatus))LoadRefreshStatus();
        if(parts.HasFlag(RefreshParts.Usage))LoadUsage();
        if(parts.HasFlag(RefreshParts.Paused))LoadPaused();
        FitToContent();Invalidate();
    }
    void LoadUsage()
    {
        var texts=new List<string>();
        foreach(var row in usageRows)
        {
            var provider=row.Id;
            try {
                var path=Path.Combine(data,"usage-"+provider+".json");
                // 아직 한 번도 게시되지 않은 파일은 오류가 아니다. 읽은 적이 있는 파일이 없어졌을 때만 오류로 본다.
                if(!File.Exists(path)) { if(usage.ContainsKey(provider)) usageReadErrors.Add(provider); else usageReadErrors.Remove(provider); texts.Add(provider+":missing"); continue; }
                var text=Program.ReadShared(path); var reading=Usage.Parse(text,provider);
                usage[provider]=reading; usageReadErrors.Remove(provider); texts.Add(text);
            } catch { usageReadErrors.Add(provider); texts.Add(provider+":invalid"); }
        }
        usageHash=Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(string.Join("\n",texts))));
        taskbarBar?.UpdateUsage(usage, usageReadErrors);
    }
    internal string UsageTooltip(string provider)
    {
        var row=usageRows.FirstOrDefault(r=>r.Id==provider);var name=row?.Label??provider;
        if(!usage.TryGetValue(provider,out var reading)) return usageReadErrors.Contains(provider)?$"{name}: usage-{provider}.json을 읽지 못했습니다.":$"{name}: 사용량 파일(usage-{provider}.json)이 아직 없습니다.";
        var lines=new List<string>{name};var now=DateTimeOffset.Now;
        foreach(var window in reading.Windows) lines.Add(Usage.WindowResetPassed(window,now) ? $"{window.Label}: 초기화 지남({KoreaTime(window.ResetAt!)})"
            : $"{window.Label}: {window.UsedPercent:0.#}% 사용 · {100-window.UsedPercent:0.#}% 남음"+
            (window.ResetAt is not null ? " · 재설정 "+KoreaTime(window.ResetAt) : window.ResetLabel is not null ? " · "+window.ResetLabel : ""));
        lines.Add(Usage.Detail(reading,now));
        lines.Add("확인 "+KoreaTime(reading.ObservedAt));
        if(row?.Link is not null) lines.Add("이름 클릭: 사용량 페이지");
        if(usageReadErrors.Contains(provider)) lines.Add("파일을 읽지 못해 이전 값을 유지합니다.");
        return string.Join("\n",lines);
    }
    static string KoreaTime(string value) => KoreaTime(DateTimeOffset.Parse(value));
    static string KoreaTime(DateTimeOffset time)
    {
        var korea = TimeZoneInfo.ConvertTime(time, TimeZoneInfo.FindSystemTimeZoneById("Korea Standard Time"));
        // 지역 설정의 날짜 구분자(/ 또는 -)를 따르지 않고 늘 11-27 09:00으로 쓴다.
        return korea.ToString("MM-dd HH:mm", System.Globalization.CultureInfo.InvariantCulture);
    }
    static int LineHeight(Graphics g,Font font)
        => TextRenderer.MeasureText(g,"가나다Ag",font,new Size(int.MaxValue,int.MaxValue),TextFormatFlags.SingleLine|TextFormatFlags.NoPadding).Height;
    static GraphicsPath RoundedPathF(RectangleF r,float radius)
    {
        var path=new GraphicsPath();
        if(r.Width<=0.1f||r.Height<=0.1f)return path;
        var diameter=MathF.Min(radius*2f,MathF.Min(r.Width,r.Height));
        if(diameter<=0.2f){path.AddRectangle(r);return path;}
        path.AddArc(r.Left,r.Top,diameter,diameter,180,90);
        path.AddArc(r.Right-diameter,r.Top,diameter,diameter,270,90);
        path.AddArc(r.Right-diameter,r.Bottom-diameter,diameter,diameter,0,90);
        path.AddArc(r.Left,r.Bottom-diameter,diameter,diameter,90,90);
        path.CloseFigure();
        return path;
    }
    static void FillRounded(Graphics g,Color color,Rectangle rectangle,float radius)
    {
        if(rectangle.Width<=0||rectangle.Height<=0)return;
        var prevSmooth=g.SmoothingMode;var prevOffset=g.PixelOffsetMode;
        g.SmoothingMode=SmoothingMode.AntiAlias;g.PixelOffsetMode=PixelOffsetMode.HighQuality;
        try{
            using var path=RoundedPathF(rectangle,radius);
            using var brush=new SolidBrush(color);
            g.FillPath(brush,path);
        }finally{g.SmoothingMode=prevSmooth;g.PixelOffsetMode=prevOffset;}
    }
    static void DrawRounded(Graphics g,Color color,float width,RectangleF rectangle,float radius,float[]? dashPattern=null)
    {
        if(rectangle.Width<=1f||rectangle.Height<=1f)return;
        var prevSmooth=g.SmoothingMode;var prevOffset=g.PixelOffsetMode;
        g.SmoothingMode=SmoothingMode.AntiAlias;g.PixelOffsetMode=PixelOffsetMode.HighQuality;
        try{
            using var path=RoundedPathF(rectangle,radius);
            using var pen=new Pen(color,width);
            if(dashPattern is { Length:>0 }){pen.DashPattern=dashPattern;pen.DashCap=DashCap.Flat;}
            g.DrawPath(pen,path);
        }finally{g.SmoothingMode=prevSmooth;g.PixelOffsetMode=prevOffset;}
    }
    // HighQuality 픽셀 오프셋에서 실선은 half+0.25f 안쪽 채우기로 코너 Conflation 프린징을 막고, 점선은 0f 채우기로 틈새 가장자리를 선명히 유지한다.
    static void FillAndStrokeRounded(Graphics g,Color fill,Color borderColor,float penWidth,Rectangle outerBounds,float radius,float[]? dashPattern=null)
    {
        if(outerBounds.Width<=2||outerBounds.Height<=2)return;
        var prevSmooth=g.SmoothingMode;var prevOffset=g.PixelOffsetMode;
        g.SmoothingMode=SmoothingMode.AntiAlias;g.PixelOffsetMode=PixelOffsetMode.HighQuality;
        try{
            var half=penWidth/2f;
            var fillInset=dashPattern is null?half+0.25f:0f;
            var fillRect=new RectangleF(outerBounds.X+fillInset,outerBounds.Y+fillInset,MathF.Max(1f,outerBounds.Width-fillInset*2f),MathF.Max(1f,outerBounds.Height-fillInset*2f));
            using(var fillPath=RoundedPathF(fillRect,MathF.Max(1f,radius-fillInset)))
            using(var brush=new SolidBrush(fill))
                g.FillPath(brush,fillPath);
            var borderRect=new RectangleF(outerBounds.X+half,outerBounds.Y+half,MathF.Max(1f,outerBounds.Width-penWidth),MathF.Max(1f,outerBounds.Height-penWidth));
            using var borderPath=RoundedPathF(borderRect,MathF.Max(1f,radius-half));
            using var pen=new Pen(borderColor,penWidth);
            if(dashPattern is { Length:>0 }){pen.DashPattern=dashPattern;pen.DashCap=DashCap.Flat;}
            g.DrawPath(pen,borderPath);
        }finally{g.SmoothingMode=prevSmooth;g.PixelOffsetMode=prevOffset;}
    }
    // 수평·수직 구분선은 정수 FillRectangle로 그려 배율마다 반픽셀 번짐을 없앤다.
    internal static void FillRule(Graphics g,Color color,int x,int y,int width,int height)
    {
        if(width<=0||height<=0)return;
        var prevSmooth=g.SmoothingMode;var prevOffset=g.PixelOffsetMode;
        g.SmoothingMode=SmoothingMode.None;g.PixelOffsetMode=PixelOffsetMode.Default;
        try{using var brush=new SolidBrush(color);g.FillRectangle(brush,x,y,width,height);}
        finally{g.SmoothingMode=prevSmooth;g.PixelOffsetMode=prevOffset;}
    }

    // shortcut: Explorer's desktop host is not a stable public widget API; fall back to a normal window if unavailable.
    void AttachDesktop()
    {
        var host = Native.FindDesktopHost();
        if (host != IntPtr.Zero)
        {
            var original = Native.GetWindowLongPtr(Handle, GwlStyle);
            if ((original.ToInt64() & WsChild) == 0) popupStyle = original.ToInt64() & WsPopup;
            var style = new IntPtr((original.ToInt64() & ~WsPopup) | WsChild);
            var target = PlacementFor(WidgetScreen.Pick(monitorChoice).WorkArea, S(DesignWidth), FitPixels);
            var point = new Native.Point { X = target.Left, Y = target.Top };
            Native.SetWindowLongPtr(Handle, GwlStyle, style);
            Native.SetParent(Handle, host);
            attached = Native.GetParent(Handle) == host;
            if (attached)
            {
                attachedHost = host;
                SetToolWindow(false);
                Native.ScreenToClient(host, ref point);
                Native.SetWindowPos(Handle, IntPtr.Zero, point.X, point.Y, target.Width, target.Height, 0x0014);
            }
            else Native.SetWindowLongPtr(Handle, GwlStyle, original);
        }
        WriteRuntime();
    }
    // 위젯은 고른 모니터(기본은 주 모니터) 작업 영역의 오른쪽 끝을 차지한다. 폭은 논리 432px에 그 모니터의 배율을 곱한다.
    const int DesignWidth = 432;
    int S(int logical) => (int)Math.Round(logical * scale, MidpointRounding.AwayFromZero);
    void ApplyScale(float value)
    {
        Font[] old=[small,normal,bold,heading,titleFont,titleRegular,buttonFont,captionFont,measureSmall,measureNormal,measureBold,measureHeading,measureTitle,measureTitleRegular,measureButton,measureCaption];
        scale=value;
        // 글꼴은 픽셀 단위로 만든다. 포인트 단위면 Windows가 DPI로 한 번 더 키운다.
        // 키운 크기는 정수로 내린다. GDI가 소수 크기를 올려 잡으면 글자가 칸보다 높아진다.
        Font Make(float pixels,FontStyle style,float factor)=>new(fontFamily,MathF.Floor(pixels*factor),style,GraphicsUnit.Pixel);
        (small,normal,bold,heading,titleFont,titleRegular,buttonFont,captionFont)=(Make(13,0,scale),Make(14,0,scale),Make(14,FontStyle.Bold,scale),Make(22,FontStyle.Bold,scale),Make(16,FontStyle.Bold,scale),Make(16,0,scale),Make(13,FontStyle.Bold,scale),Make(14,0,scale));
        (measureSmall,measureNormal,measureBold,measureHeading,measureTitle,measureTitleRegular,measureButton,measureCaption)=(Make(13,0,1),Make(14,0,1),Make(14,FontStyle.Bold,1),Make(22,FontStyle.Bold,1),Make(16,FontStyle.Bold,1),Make(16,0,1),Make(13,FontStyle.Bold,1),Make(14,0,1));
        monitorButton.Font=buttonFont;
        RefreshTypographyMetrics();
        foreach(var font in old)font?.Dispose();
    }
    protected override void OnDpiChanged(DpiChangedEventArgs e)
    {
        // 최상위 창일 때만 온다. WinForms의 제안 크기 대신 EnsurePlacement가 그 모니터의 배율로 다시 놓는다.
        // 바탕화면에 붙은 자식 창은 이 알림을 받지 않으므로 2초 주기의 EnsurePlacement가 배율 변화를 잡는다.
        e.Cancel = true;
        base.OnDpiChanged(e);
        QueuePlacement();
    }
    // height가 없으면 작업 영역의 전체 높이, 있으면 그 높이(작업 영역보다 크면 작업 영역)로 위쪽에 붙인다.
    internal static Rectangle PlacementFor(Rectangle workArea, int width, int? height = null)
        => new(workArea.Right - width, workArea.Top, width, Math.Min(height ?? workArea.Height, workArea.Height));
    int? FitPixels => fitHeight is { } logical ? S(logical) : null;
    // 할 일 영역이 없으면 위젯을 내용 높이로 줄인다. 데이터가 바뀌거나 배율이 바뀔 때 다시 잰다.
    void FitToContent()
    {
        using(var bitmap=new Bitmap(1,1))using(var g=Graphics.FromImage(bitmap))fitHeight=FitHeight(g);
        if(preview){ClientSize=new Size(S(DesignWidth),FitPixels??S(previewFullHeight));return;}
        // 부르는 곳(타이머, BeginInvoke)이 모두 UI 스레드라 바로 놓는다. 새 내용을 옛 높이로 한 번 그리지 않게 한다.
        if(IsHandleCreated)EnsurePlacement();
        else{var area=WidgetScreen.Pick(monitorChoice).WorkArea;ClientSize=new Size(S(DesignWidth),Math.Min(FitPixels??area.Height,area.Height));}
    }
    void QueuePlacement()
    {
        if (IsDisposed || !IsHandleCreated) return;
        try { BeginInvoke(() => { EnsurePlacement(); taskbarBar?.TriggerProbe(resetCache: true); }); } catch (InvalidOperationException) { }
    }
    // Runs on display events and on every timer tick, so a missed event or a shell-side shift self-corrects within 2 seconds.
    void EnsurePlacement()
    {
        if (preview || IsDisposed || !IsHandleCreated) return;
        if (attached && (!Native.IsWindow(attachedHost) || Native.GetParent(Handle) != attachedHost)) attached = false;
        // 배율을 먼저 맞춘다. 부착이 풀렸다 다시 붙을 때도 그 모니터의 배율로 폭을 정한다.
        var screen = WidgetScreen.Pick(monitorChoice);
        if (Math.Abs(screen.Scale - scale) > 0.001f) { ApplyScale(screen.Scale); designRevision++; Invalidate(); }
        // 올라가 있거나 전경인 동안에는 크기와 위치만 맞춘다. 그때 붙이면 위젯은 사라지고 키보드만 남는다.
        if (place == WidgetPlace.Desktop && !attached && Visible && !IsForeground) { AttachDesktop(); if (attached) { placementRevision++; return; } }
        var target = PlacementFor(screen.WorkArea, S(DesignWidth), FitPixels);
        Native.GetWindowRect(Handle, out var now);
        if (now.Left == target.Left && now.Top == target.Top && now.Right == target.Right && now.Bottom == target.Bottom) return;
        var point = new Native.Point { X = target.Left, Y = target.Top };
        if (attached) Native.ScreenToClient(attachedHost, ref point);
        Native.SetWindowPos(Handle, IntPtr.Zero, point.X, point.Y, target.Width, target.Height, 0x0014);
        placementRevision++;
        WriteRuntime(); Invalidate();
    }
    internal void TestReloadSnapshot(){if(!preview)throw new InvalidOperationException();LoadSnapshot();FitToContent();}
    internal void TestReloadUsage(){if(!preview)throw new InvalidOperationException();LoadUsage();FitToContent();}
    internal void SaveLayout(string path)
    {
        var firstCard=drawnCards.Count>0?drawnCards[0]:Rectangle.Empty;
        var expandedSections=new List<string>();
        if(expandUserActions)expandedSections.Add("내가 할 일");
        if(expandAgentActions)expandedSections.Add("에이전트가 이어갈 일");
        var interactiveBottom=Math.Max(
            clickable.Count==0?0:clickable.Max(t=>t.Rect.Bottom),
            toggleButtons.Count==0?0:toggleButtons.Max(t=>t.Rect.Bottom));
        File.WriteAllText(path, JsonSerializer.Serialize(new {
            width=Width, height=Height,
            resolvedTheme=theme.IsDark?"dark":"light",
            titleText=paintedTitle, todoShown=TodoShown, fitHeight,
            userActionIds=snapshot?.UserActions.Select(item=>item.Id).ToArray(),
            codexActionIds=snapshot?.CodexActions.Select(item=>item.Id).ToArray(),
            selectedActionId=selectedAction?.Id,
            selectedActionTitle=selectedAction?.Action,
            selectedSection=selectedTaskKey?.Section,
            expandedSections=expandedSections.ToArray(),
            reviewBounds=new{top=reviewTimeBounds.Top,bottom=reviewTimeBounds.Bottom},
            reviewText=paintedReviewText,
            heartbeatState=paintedHeartbeatState.ToString().ToLowerInvariant(),
            pairedAgentIds=pairedAgentIds.ToArray(),
            drawnSections=drawnSections.ToArray(),
            drawnCardCount=drawnCards.Count,
            clickableCardCount=clickable.Count,
            renderedCardCount,
            firstCardBounds=new{left=firstCard.Left,top=firstCard.Top,right=firstCard.Right,bottom=firstCard.Bottom},
            taskCardsBottom=drawnCards.Count==0?0:drawnCards.Max(r=>r.Bottom),
            taskInteractiveBottom=interactiveBottom,
            taskViewport=new{top=taskViewport.Top,bottom=taskViewport.Bottom},
            taskContentHeight, taskScroll,
            usageBounds=new{top=usageBounds.Top,bottom=usageBounds.Bottom},
            usageLabels, usageGaugeBounds, usageWarned,
            // taskScroll·taskContentHeight는 논리 픽셀, 사각형은 실제 픽셀이다.
            scale, textOverflow,
            scrollTrack=new{left=scrollTrack.Left,top=scrollTrack.Top,right=scrollTrack.Right,bottom=scrollTrack.Bottom},
            scrollThumb=new{left=scrollThumb.Left,top=scrollThumb.Top,right=scrollThumb.Right,bottom=scrollThumb.Bottom},
            usageTargetBounds=usageTargets.Select(t=>new{left=t.Rect.Left,top=t.Rect.Top,right=t.Rect.Right,bottom=t.Rect.Bottom}).ToArray(),
            usageLinkBounds=usageLinks.Select(t=>new{left=t.Rect.Left,top=t.Rect.Top,right=t.Rect.Right,bottom=t.Rect.Bottom}).ToArray(),
            cardBounds=drawnCards.Select(r=>new{left=r.Left,top=r.Top,right=r.Right,bottom=r.Bottom}).ToArray(),
            clickableBounds=clickable.Select(t=>new{left=t.Rect.Left,top=t.Rect.Top,right=t.Rect.Right,bottom=t.Rect.Bottom}).ToArray(),
            cardKinds=drawnCardKinds.ToArray(),
            cardMetaTexts=drawnCardMetas.ToArray(),
            cardTitleLines=drawnCardTitles.ToArray(),
            cardReasonLines=drawnCardReasons.ToArray(),
            fadeTop=drawnFadeTop,
            fadeBottom=drawnFadeBottom,
            fadeTopHeight=drawnFadeTopPx,
            fadeBottomHeight=drawnFadeBottomPx,
            lastNotice,
            startButtonText=monitorButton.Text,
            toggleButtonBounds=toggleButtons.Select(t=>new{section=t.Section,label=t.Label,left=t.Rect.Left,top=t.Rect.Top,right=t.Rect.Right,bottom=t.Rect.Bottom}).ToArray(),
            monitorButtonBounds=new{left=monitorButton.Left,top=monitorButton.Top,right=monitorButton.Right,bottom=monitorButton.Bottom},
            themeButtonBounds=ShowThemeToggle?new{left=themeButton.Left,top=themeButton.Top,right=themeButton.Right,bottom=themeButton.Bottom,width=themeButton.Width,height=themeButton.Height}:new{left=0,top=0,right=0,bottom=0,width=0,height=0},
            reviewLeft=reviewTimeBounds.Left, reviewRight=reviewTimeBounds.Right,
            viewportLeft=taskViewport.Left, viewportRight=taskViewport.Right
        }, Program.Json));
    }
    void WriteRuntime()
    {
        using var perf = StallProbe.Measure("WriteRuntime");
        Native.GetWindowRect(Handle,out var screenBounds);
        var screen=WidgetScreen.Pick(monitorChoice);var area=screen.WorkArea;
        var tb=taskbarBar?.CurrentStatus();
        var text = JsonSerializer.Serialize(new {
            pid=Environment.ProcessId,
            window=Handle.ToInt64(),
            desktopAttached=attached,
            appliedAt=DateTimeOffset.Now.ToString("o"),
            sourceSignature=snapshot?.SourceSignature,
            controlRevision=snapshot?.ControlRevision,
            snapshotHash=loadedHash,
            paintedHash,
            usageHash,
            paintedUsageHash,
            screenBounds=new{left=screenBounds.Left,top=screenBounds.Top,right=screenBounds.Right,bottom=screenBounds.Bottom},
            workArea=new{left=area.Left,top=area.Top,right=area.Right,bottom=area.Bottom},
            screen=screen.DeviceName, scale,
            placementRevision,
            raise=RaiseStatus(),
            taskbar=tb is null?null:new{
                enabled=tb.Enabled,
                visible=tb.Visible,
                mode=tb.Mode,
                visibleProviderCount=tb.VisibleProviderCount,
                hiddenReason=tb.HiddenReason,
                bounds=new{left=tb.Bounds.Left,top=tb.Bounds.Top,right=tb.Bounds.Right,bottom=tb.Bounds.Bottom},
                taskbarBounds=new{left=tb.TaskbarBounds.Left,top=tb.TaskbarBounds.Top,right=tb.TaskbarBounds.Right,bottom=tb.TaskbarBounds.Bottom},
                obstacleCount=tb.ObstacleCount,
                obstacles=tb.Obstacles.Select(o=>new{source=o.Source,className=o.ClassName,left=o.Left,right=o.Right}).ToArray()
            }
        }, Program.Json);
        // 다른 프로그램이 읽는 중이면 이번 기록은 건너뛴다. 예외가 나가면 위젯을 올리거나 되돌리던 일이 중간에 끊긴다.
        try { File.WriteAllText(Path.Combine(data, "runtime.json"), text); } catch (IOException) { }
    }
    protected override void Dispose(bool disposing)
    {
        if (disposing) {
            // 뒤의 정리가 실패해도 알림 영역에 죽은 아이콘이 남지 않게 먼저 걷는다.
            tray.Visible = false; tray.Dispose();
            if (displayChanged is not null) Microsoft.Win32.SystemEvents.DisplaySettingsChanged -= displayChanged;
            if (preferenceChanged is not null) Microsoft.Win32.SystemEvents.UserPreferenceChanged -= preferenceChanged;
            if (sessionChanged is not null) Microsoft.Win32.SystemEvents.SessionSwitch -= sessionChanged;
            if (powerModeChanged is not null) Microsoft.Win32.SystemEvents.PowerModeChanged -= powerModeChanged;
            stallProbe?.Dispose();
            taskbarBar?.Dispose();
            usageRefresher?.Dispose();
            todoCloudSync?.Dispose();
            timer.Dispose(); refreshTimer.Dispose(); transientNoticeTimer.Dispose(); launchClearTimer.Dispose(); dataWatcher?.Dispose(); todoWatcher?.Dispose(); tip.Dispose(); foreach (var font in new[]{small,normal,bold,heading,titleFont,titleRegular,buttonFont,captionFont,measureSmall,measureNormal,measureBold,measureHeading,measureTitle,measureTitleRegular,measureButton,measureCaption}) font.Dispose(); }
        base.Dispose(disposing);
    }
}

static class Native
{
    [StructLayout(LayoutKind.Sequential)] internal struct Point { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] internal struct Rect { public int Left,Top,Right,Bottom; }
    delegate bool EnumCallback(IntPtr window, IntPtr state);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumCallback callback, IntPtr state);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string className, string? title);
    [DllImport("user32.dll", SetLastError = true)] internal static extern IntPtr SetParent(IntPtr child, IntPtr parent);
    [DllImport("user32.dll")] internal static extern IntPtr GetParent(IntPtr window);
    [DllImport("user32.dll")] internal static extern bool IsWindow(IntPtr window);
    [DllImport("user32.dll")] internal static extern bool IsChild(IntPtr parent, IntPtr window);
    [DllImport("user32.dll")] internal static extern IntPtr GetAncestor(IntPtr window, uint kind);
    [DllImport("user32.dll")] internal static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] internal static extern IntPtr GetShellWindow();
    [DllImport("user32.dll")] internal static extern bool AttachThreadInput(uint thread, uint to, bool attach);
    [DllImport("user32.dll")] internal static extern bool GetWindowRect(IntPtr window,out Rect rectangle);
    [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] internal static extern IntPtr GetWindowLongPtr(IntPtr window, int index);
    [DllImport("user32.dll", EntryPoint="SetWindowLongPtrW")] internal static extern IntPtr SetWindowLongPtr(IntPtr window, int index, IntPtr value);
    [DllImport("user32.dll")] internal static extern bool ScreenToClient(IntPtr window, ref Point point);
    [DllImport("user32.dll", SetLastError = true)] internal static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
    [DllImport("user32.dll")] internal static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("user32.dll")] internal static extern bool AllowSetForegroundWindow(int processId);
    internal static IntPtr FindDesktopHost()
    {
        var result = IntPtr.Zero;
        EnumWindows((window, _) => { var host = FindWindowEx(window, IntPtr.Zero, "SHELLDLL_DefView", null);
            if (host == IntPtr.Zero) return true; result=host; return false; }, IntPtr.Zero);
        return result;
    }
}



