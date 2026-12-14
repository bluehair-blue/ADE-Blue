using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Text.Json;

namespace AdeNext;

// 할 일 파일의 형식은 review-schema.json과 안내/할 일 형식.md에 있다. Parse를 거친 뒤에는 Status, CodexActions, Limitations가 비어 있지 않다.
record ActionItem(string Project, string Action, string? Reason, string Status, string? Confidence,
    string? Evidence, string? ProjectPath, string? ThreadId, string? Id = null);
record Snapshot(int SchemaVersion, string? ReviewedAt, string? SourceSignature, string? Summary,
    ActionItem[] UserActions, ActionItem[] CodexActions, string[] Limitations, int ControlRevision = 0, string? UpdatedAt = null);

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
        if (args.Contains("--probe-taskbar")) { ProbeTaskbar(root); return; }
        if (args.Contains("--print-settings")) { PrintSettings(root); return; }
        var dataIndex=Array.IndexOf(args,"--data-directory");
        var dataDirectory=dataIndex>=0 && dataIndex+1<args.Length ? Path.GetFullPath(args[dataIndex+1]) : null;
        if (args.Length >= 2 && args[0] == "--render")
        {
            // --scale 1.5는 150% 배율, --height는 논리 픽셀 높이(없으면 주 모니터 작업 영역 높이)로 그린다.
            string? Option(string name){var index=Array.IndexOf(args,name);return index>=0&&index+1<args.Length?args[index+1]:null;}
            var scale=Option("--scale") is { } scaleText ? float.Parse(scaleText,System.Globalization.CultureInfo.InvariantCulture) : 1f;
            int? height=Option("--height") is { } heightText ? int.Parse(heightText) : null;
            if(scale<=0||height<=0)throw new ArgumentException("--scale과 --height는 0보다 커야 합니다.");
            using var preview = new Widget(root, true, dataDirectory, height, scale);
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
            try{ack=Pipe.Open(request,dataDirectory);}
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
                item.Confidence is not (null or "high" or "medium" or "low"))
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
        rejected=false; try{Oklch.Parse("rgb(1,2,3)");}catch(FormatException){rejected=true;}
        if(!rejected) throw new Exception("Non OKLCH palette accepted");
        Usage.SelfTest();
        WidgetScreen.SelfTest();
        // Placement follows the primary work area: single monitor, taskbar on top, and a smaller remote-desktop session.
        if(Widget.PlacementFor(new(0,0,2560,1392),432)!=new Rectangle(2128,0,432,1392)) throw new Exception("Placement on single monitor failed");
        if(Widget.PlacementFor(new(0,48,1920,1032),432)!=new Rectangle(1488,48,432,1032)) throw new Exception("Placement below top taskbar failed");
        if(Widget.PlacementFor(new(0,0,1366,728),432)!=new Rectangle(934,0,432,728)) throw new Exception("Placement in remote session failed");
        if(Widget.PlacementFor(new(0,0,2560,1392),432,180)!=new Rectangle(2128,0,432,180)||Widget.PlacementFor(new(0,0,1366,728),432,900)!=new Rectangle(934,0,432,728)) throw new Exception("Content-height placement failed");
        if(!Widget.MonitorIsReachable(new(0,0,2560,1392),new(560,226,1440,940))) throw new Exception("Visible monitor window rejected");
        if(Widget.MonitorIsReachable(new(0,0,2560,1392),new(3568,329,1440,940))) throw new Exception("Off-screen monitor window accepted");
        if(Widget.MonitorIsReachable(new(0,0,1366,728),new(1300,100,1440,940))) throw new Exception("Barely visible monitor window accepted");
        Directory.CreateDirectory(Path.Combine(root, "qa"));
        File.WriteAllText(Path.Combine(root, "qa", "self-test.json"), "{\"passed\":true,\"checks\":49}");
    }
    // 설치 스크립트와 검증이 Node, PowerShell과 같은 값을 읽는지 견줄 때 쓴다.
    static void PrintSettings(string root)
    {
        var settings=WidgetSettings.Read(root);var ade=AdeIntegration.Read(root,settings);
        Console.WriteLine(JsonSerializer.Serialize(new{settings.SettingsDir,settings.RuntimeDir,settings.Port,settings.Font,fontFamily=settings.FontFamily(),settings.Monitor,settings.TodoSource,settings.TodoCloudFolder,usage=settings.UsageRows,taskbar=settings.TaskbarConfig,screens=WidgetScreen.Current(),
            ade=ade is null?null:new{ade.AppRoot,ade.Launcher,ade.MonitorUrl,ade.RuntimeDir,source=File.Exists(Path.Combine(root,"data","ade-integration.json"))?"data/ade-integration.json":"settings"}},Json));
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
    readonly NotifyIcon tray = new();
    readonly ToolTip tip = new();
    readonly Dictionary<string,string> palette;
    readonly Color background,backgroundTop,backgroundBottom,card,foreground,muted,blue,border,placeholder,attention,secondary,cardHover,progress;
    // 그리는 글꼴은 배율을 넣은 픽셀 크기다. 배치를 재는 글꼴(measure*)은 100% 크기라, 줄 바꿈과 줄 높이가 배율마다 같고 S()로 키운다.
    Font small=null!,normal=null!,bold=null!,heading=null!,titleFont=null!,captionFont=null!;
    Font measureSmall=null!,measureNormal=null!,measureBold=null!,measureHeading=null!,measureTitle=null!,measureCaption=null!;
    readonly string fontFamily;
    readonly string? monitorChoice;
    // 할 일 파일(없으면 할 일 영역을 그리지 않는다)과 보일 사용량 줄. 둘 다 설정에서 온다.
    readonly string? settingsDir;
    readonly string? todoPath;
    readonly string? todoCloudFolder;
    readonly bool isolateTodoCloud;
    readonly HashSet<string> pendingDismissKeys = new(StringComparer.OrdinalIgnoreCase);
    readonly IReadOnlyList<UsageRow> usageRows;
    readonly TaskbarSettings taskbarSettings;
    TaskbarUsageBar? taskbarBar;
    TodoCloudSync? todoCloudSync;
    ToolStripItem? taskbarMenu;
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
    readonly List<(Rectangle Rect, string Section, ActionItem Item)> clickable = [];

    // settingsOverride는 검사가 설정 파일 없이 할 일 출처와 사용량 줄을 줄 때 쓴다.
    public Widget(string root, bool preview, string? dataDirectory = null, int? previewHeight = null, float previewScale = 1, WidgetSettings? settingsOverride = null)
    {
        this.root = root; this.preview = preview; this.previewHeight = preview ? previewHeight : null; data = dataDirectory ?? Path.Combine(root, "data");
        // 설정 파일이 깨져도 위젯은 주 모니터에 뜬다. 깨진 값은 관제를 열 때 그 오류로 알린다.
        WidgetSettings? settings=settingsOverride;
        if(settings is null)try{settings=WidgetSettings.Read(root);}catch(InvalidDataException error){settings=null;settingsError=error.Message;}
        fontFamily=settings?.FontFamily()??WidgetSettings.Family(null);monitorChoice=settings?.Monitor;
        settingsDir=settings?.SettingsDir;
        // --data-directory를 주면(렌더와 검사) 그 폴더의 priorities.json이 설정의 출처보다 먼저고 클라우드/Worker 내보내기도 차단한다.
        isolateTodoCloud=settingsOverride is null&&dataDirectory is not null;
        todoPath=isolateTodoCloud?Path.Combine(data,"priorities.json"):settings?.TodoSource;
        todoCloudFolder=isolateTodoCloud?null:settings?.TodoCloudFolder;
        usageRows=settings?.UsageRows??[];
        taskbarSettings=settings?.TaskbarConfig??new();
        var screen=preview?WidgetScreen.Pick(null):WidgetScreen.Pick(monitorChoice);
        ApplyScale(preview?previewScale:screen.Scale);
        palette=JsonSerializer.Deserialize<Dictionary<string,string>>(File.ReadAllText(Path.Combine(root,"theme.json"))) ?? throw new InvalidDataException("Missing theme");
        background=Oklch.Parse(palette["background"]); backgroundTop=Oklch.Parse(palette["backgroundTop"]); backgroundBottom=Oklch.Parse(palette["backgroundBottom"]);
        card=Oklch.Parse(palette["card"]); foreground=Oklch.Parse(palette["foreground"]); muted=Oklch.Parse(palette["muted"]);
        blue=Oklch.Parse(palette["accent"]); border=Oklch.Parse(palette["border"]); placeholder=Oklch.Parse(palette["placeholder"]); attention=Oklch.Parse(palette["attention"]);
        secondary=Oklch.Parse(palette["secondary"]);cardHover=Oklch.Parse(palette["cardHover"]);progress=Oklch.Parse(palette["progress"]);
        Text = "ADE Next"; FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false; TopMost = false; StartPosition = FormStartPosition.Manual;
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
        var moveProjectMenu=menu.Items.Add("프로젝트로 이동");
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
            completeMenu.Tag=item is not null?(hit.Section,item):null;completeMenu.Visible=item is not null;
            projectMenu.Tag=item;projectMenu.Visible=item?.ProjectPath is not null;
            folderMenu.Tag=item;folderMenu.Visible=item?.ProjectPath is not null;
            cardSeparator.Visible=item is not null;
            pauseMenu.Visible=todoPath is not null;
            PopulateRestoreMenu();
            if(taskbarMenu is not null)taskbarMenu.Visible=taskbarBar is not null;
        };
        menu.Items.Add("관제 열기", null, (_, _) => OpenMonitor());
        recentMenu.Enabled=false;menu.Items.Add(recentMenu);
        menu.Items.Add("작업 시작", null, (_, _) => TriggerStartWork(useSelection: menuOpenedFromWidget));
        pauseMenu=menu.Items.Add("할 일 갱신 일시정지 / 재개", null, (_, _) => TogglePause());
        restoreMenu=new ToolStripMenuItem("숨긴 할 일 복원"){Visible=false};
        menu.Items.Add(restoreMenu);
        menu.Items.Add("위젯 보이기 / 숨기기", null, (_, _) => { if (Visible) Hide(); else Show(); });
        taskbarMenu=menu.Items.Add("작업 표시줄 위젯 보이기 / 숨기기", null, (_, _) => taskbarBar?.ToggleUserVisible());
        menu.Items.Add("폴더 열기", null, (_, _) => Process.Start(new ProcessStartInfo(root) { UseShellExecute = true }));
        menu.Items.Add("위젯 종료", null, (_, _) => Close());
        ContextMenuStrip = menu;
        tip.SetToolTip(this, "오른쪽 클릭: 메뉴");
        if (!preview)
        {
            tray.Icon = SystemIcons.Information; tray.Text = "ADE Next";
            tray.ContextMenuStrip = menu; tray.Visible = true;
            tray.MouseUp += (_, e) => { if (e.Button == MouseButtons.Right) menuFromTray = true; };
            tray.DoubleClick += (_, _) => { Show(); Invalidate(); };
            Shown += (_, _) => { AttachDesktop(); StartDataWatcher(); todoCloudSync?.Start(); };
            timer.Tick += (_, _) => EnsurePlacement();
            timer.Start();
            refreshTimer.Tick += (_, _) => { if (todoWatcher is null) StartTodoWatcher(); LoadSnapshot(); LoadUsage(); LoadPaused(); todoCloudSync?.EnsureWatchersAndFallbackSync(); FitToContent(); Invalidate(); };
            refreshTimer.Start();
            // Monitor, resolution, taskbar and remote-session changes all move the primary work area.
            displayChanged = (_, _) => QueuePlacement();
            preferenceChanged = (_, _) => QueuePlacement();
            sessionChanged = (_, _) => QueuePlacement();
            Microsoft.Win32.SystemEvents.DisplaySettingsChanged += displayChanged;
            Microsoft.Win32.SystemEvents.UserPreferenceChanged += preferenceChanged;
            Microsoft.Win32.SystemEvents.SessionSwitch += sessionChanged;
        }
        LoadSnapshot();
        LoadUsage();
        LoadPaused();
        InitializeDesign();
        InitializeMonitor();
        if (!preview && todoPath is not null)
        {
            todoCloudSync = new TodoCloudSync(
                root, data, settingsDir, todoPath, todoCloudFolder, isolateTodoCloud,
                forceReload => PostDataRefresh(snapshotChanged: true, forceSnapshotReload: forceReload),
                notice => { if (!IsDisposed && IsHandleCreated) try { BeginInvoke((Action)(() => { if (!IsDisposed) tip.Show(notice, this, new Point(16, 16), 5000); })); } catch (InvalidOperationException) { } });
        }
        FitToContent();
        if (!preview && usageRows.Count > 0 && taskbarSettings.Enabled)
        {
            taskbarBar = new TaskbarUsageBar(
                root, data, usageRows, usage, usageReadErrors, taskbarSettings, monitorChoice,
                palette, fontFamily, menu, UsageTooltip,
                () => { LoadUsage(); FitToContent(); Invalidate(); },
                () => { if (!IsDisposed && IsHandleCreated) try { WriteRuntime(); } catch (IOException) { } });
        }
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
    static string DismissPendingKey(string section, string project, string action)
        => $"{(section == "에이전트가 이어갈 일" ? "agent" : "user")}::{project.Trim()}::{action.Trim()}";
    void DismissCard(string section, ActionItem item)
    {
        var pendingKey = DismissPendingKey(section, item.Project, item.Action);
        pendingDismissKeys.Add(pendingKey);
        // 백그라운드 파일 반영 전에 메모리 스냅샷에서 즉시 제거해 0ms 반응성을 확보한다.
        if (snapshot is not null)
        {
            var nextUser = section == "내가 할 일" ? snapshot.UserActions.Where(x => !ReferenceEquals(x, item)).ToArray() : snapshot.UserActions;
            var nextAgent = section == "에이전트가 이어갈 일" ? snapshot.CodexActions.Where(x => !ReferenceEquals(x, item)).ToArray() : snapshot.CodexActions;
            snapshot = snapshot with { UserActions = nextUser, CodexActions = nextAgent };
            if (snapshot.UserActions.Length <= Program.DefaultVisibleActions) expandUserActions = false;
            if (snapshot.CodexActions.Length <= Program.DefaultVisibleActions) expandAgentActions = false;
            SyncSelectedTask();
            designRevision++;
            FitToContent();
            Invalidate();
        }
        todoCloudSync?.QueueDismiss(section, item, () =>
        {
            if (!IsDisposed && IsHandleCreated)
            {
                try { BeginInvoke((Action)(() => pendingDismissKeys.Remove(pendingKey))); } catch (InvalidOperationException) { }
            }
        });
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
                else if(usageRows.Any(row=>name=="usage-"+row.Id+".json"))PostDataRefresh(usageChanged:true);
            }
            dataWatcher.Created+=(_,e)=>Changed(e.FullPath);dataWatcher.Changed+=(_,e)=>Changed(e.FullPath);dataWatcher.Deleted+=(_,e)=>Changed(e.FullPath);
            dataWatcher.Renamed+=(_,e)=>{Changed(e.FullPath);Changed(e.OldFullPath);};
            dataWatcher.Error+=(_,_)=>PostDataRefresh(snapshotChanged:true,usageChanged:true,pausedChanged:true);dataWatcher.EnableRaisingEvents=true;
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
    void PostDataRefresh(bool snapshotChanged=false,bool usageChanged=false,bool pausedChanged=false,bool forceSnapshotReload=false)
    {
        if(IsDisposed||!IsHandleCreated)return;
        try{BeginInvoke((Action)(()=>{if(IsDisposed)return;if(forceSnapshotReload)loadedHash=null;if(snapshotChanged)LoadSnapshot();if(usageChanged)LoadUsage();if(pausedChanged)LoadPaused();FitToContent();Invalidate();}));}catch(InvalidOperationException){}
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
    string UsageTooltip(string provider)
    {
        var row=usageRows.FirstOrDefault(r=>r.Id==provider);var name=row?.Label??provider;
        if(!usage.TryGetValue(provider,out var reading)) return usageReadErrors.Contains(provider)?$"{name}: usage-{provider}.json을 읽지 못했습니다.":$"{name}: 사용량 파일(usage-{provider}.json)이 아직 없습니다.";
        var lines=new List<string>{name};
        foreach(var window in reading.Windows) lines.Add($"{window.Label}: {window.UsedPercent:0.#}% 사용 · {100-window.UsedPercent:0.#}% 남음"+
            (window.ResetAt is not null ? " · 재설정 "+KoreaTime(window.ResetAt) : window.ResetLabel is not null ? " · "+window.ResetLabel : ""));
        lines.Add(Usage.Detail(reading,DateTimeOffset.Now));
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
    static void FillRounded(Graphics g,Color color,Rectangle rectangle,int radius)
    {
        var diameter=radius*2; using var path=new GraphicsPath();
        path.AddArc(rectangle.Left,rectangle.Top,diameter,diameter,180,90);
        path.AddArc(rectangle.Right-diameter,rectangle.Top,diameter,diameter,270,90);
        path.AddArc(rectangle.Right-diameter,rectangle.Bottom-diameter,diameter,diameter,0,90);
        path.AddArc(rectangle.Left,rectangle.Bottom-diameter,diameter,diameter,90,90); path.CloseFigure();
        using var brush=new SolidBrush(color); g.FillPath(brush,path);
    }
    static void DrawRounded(Graphics g,Color color,float width,Rectangle rectangle,int radius)
    {
        if(rectangle.Width<=2||rectangle.Height<=2)return;
        var diameter=Math.Min(radius*2,Math.Min(rectangle.Width,rectangle.Height)); using var path=new GraphicsPath();
        path.AddArc(rectangle.Left,rectangle.Top,diameter,diameter,180,90);
        path.AddArc(rectangle.Right-diameter,rectangle.Top,diameter,diameter,270,90);
        path.AddArc(rectangle.Right-diameter,rectangle.Bottom-diameter,diameter,diameter,0,90);
        path.AddArc(rectangle.Left,rectangle.Bottom-diameter,diameter,diameter,90,90); path.CloseFigure();
        using var pen=new Pen(color,width); g.DrawPath(pen,path);
    }

    // shortcut: Explorer's desktop host is not a stable public widget API; fall back to a normal window if unavailable.
    void AttachDesktop()
    {
        var host = Native.FindDesktopHost();
        if (host != IntPtr.Zero)
        {
            var original = Native.GetWindowLongPtr(Handle, -16);
            var style = new IntPtr((original.ToInt64() & ~0x80000000L) | 0x40000000L);
            var target = PlacementFor(WidgetScreen.Pick(monitorChoice).WorkArea, S(DesignWidth), FitPixels);
            var point = new Native.Point { X = target.Left, Y = target.Top };
            Native.SetWindowLongPtr(Handle, -16, style);
            Native.SetParent(Handle, host);
            attached = Native.GetParent(Handle) == host;
            if (attached)
            {
                attachedHost = host;
                Native.ScreenToClient(host, ref point);
                Native.SetWindowPos(Handle, IntPtr.Zero, point.X, point.Y, target.Width, target.Height, 0x0014);
            }
            else Native.SetWindowLongPtr(Handle, -16, original);
        }
        WriteRuntime();
    }
    // 위젯은 고른 모니터(기본은 주 모니터) 작업 영역의 오른쪽 끝을 차지한다. 폭은 논리 432px에 그 모니터의 배율을 곱한다.
    const int DesignWidth = 432;
    int S(int logical) => (int)Math.Round(logical * scale, MidpointRounding.AwayFromZero);
    void ApplyScale(float value)
    {
        Font[] old=[small,normal,bold,heading,titleFont,captionFont,measureSmall,measureNormal,measureBold,measureHeading,measureTitle,measureCaption];
        scale=value;
        // 글꼴은 픽셀 단위로 만든다. 포인트 단위면 Windows가 DPI로 한 번 더 키운다. 100%의 크기는 예전의 10.5·13.5·24·12.75·12pt와 같다.
        // 키운 크기는 정수로 내린다. GDI가 소수 크기를 올려 잡으면 글자가 칸보다 높아진다(125%의 굵은 18px → 22.5px).
        Font Make(float pixels,FontStyle style,float factor)=>new(fontFamily,MathF.Floor(pixels*factor),style,GraphicsUnit.Pixel);
        (small,normal,bold,heading,titleFont,captionFont)=(Make(14,0,scale),Make(18,0,scale),Make(18,FontStyle.Bold,scale),Make(32,FontStyle.Bold,scale),Make(17,FontStyle.Bold,scale),Make(16,0,scale));
        (measureSmall,measureNormal,measureBold,measureHeading,measureTitle,measureCaption)=(Make(14,0,1),Make(18,0,1),Make(18,FontStyle.Bold,1),Make(32,FontStyle.Bold,1),Make(17,FontStyle.Bold,1),Make(16,0,1));
        monitorButton.Font=small;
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
        if (!attached && Visible) { AttachDesktop(); if (attached) { placementRevision++; return; } }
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
        var firstCard=clickable.Count>0?clickable[0].Rect:Rectangle.Empty;
        var expandedSections=new List<string>();
        if(expandUserActions)expandedSections.Add("내가 할 일");
        if(expandAgentActions)expandedSections.Add("에이전트가 이어갈 일");
        var interactiveBottom=Math.Max(
            clickable.Count==0?0:clickable.Max(t=>t.Rect.Bottom),
            toggleButtons.Count==0?0:toggleButtons.Max(t=>t.Rect.Bottom));
        File.WriteAllText(path, JsonSerializer.Serialize(new {
            width=Width, height=Height,
            titleText=paintedTitle, todoShown=TodoShown, fitHeight,
            userActionIds=snapshot?.UserActions.Select(item=>item.Id).ToArray(),
            codexActionIds=snapshot?.CodexActions.Select(item=>item.Id).ToArray(),
            selectedActionId=selectedAction?.Id,
            selectedActionTitle=selectedAction?.Action,
            selectedSection=selectedTaskKey?.Section,
            expandedSections=expandedSections.ToArray(),
            reviewBounds=new{top=reviewTimeBounds.Top,bottom=reviewTimeBounds.Bottom},
            reviewText=paintedReviewText,
            drawnSections=drawnSections.ToArray(),
            drawnCardCount=clickable.Count,
            renderedCardCount,
            firstCardBounds=new{left=firstCard.Left,top=firstCard.Top,right=firstCard.Right,bottom=firstCard.Bottom},
            taskCardsBottom=clickable.Count==0?0:clickable.Max(t=>t.Rect.Bottom),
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
            cardBounds=clickable.Select(t=>new{left=t.Rect.Left,top=t.Rect.Top,right=t.Rect.Right,bottom=t.Rect.Bottom}).ToArray(),
            toggleButtonBounds=toggleButtons.Select(t=>new{section=t.Section,label=t.Label,left=t.Rect.Left,top=t.Rect.Top,right=t.Rect.Right,bottom=t.Rect.Bottom}).ToArray(),
            monitorButtonBounds=new{left=monitorButton.Left,top=monitorButton.Top,right=monitorButton.Right,bottom=monitorButton.Bottom},
            reviewLeft=reviewTimeBounds.Left, reviewRight=reviewTimeBounds.Right,
            viewportLeft=taskViewport.Left, viewportRight=taskViewport.Right
        }, Program.Json));
    }
    void WriteRuntime()
    {
        Native.GetWindowRect(Handle,out var screenBounds);
        var screen=WidgetScreen.Pick(monitorChoice);var area=screen.WorkArea;
        var tb=taskbarBar?.CurrentStatus();
        File.WriteAllText(Path.Combine(data, "runtime.json"), JsonSerializer.Serialize(new {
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
        }, Program.Json));
    }
    protected override void Dispose(bool disposing)
    {
        if (disposing) {
            if (displayChanged is not null) Microsoft.Win32.SystemEvents.DisplaySettingsChanged -= displayChanged;
            if (preferenceChanged is not null) Microsoft.Win32.SystemEvents.UserPreferenceChanged -= preferenceChanged;
            if (sessionChanged is not null) Microsoft.Win32.SystemEvents.SessionSwitch -= sessionChanged;
            taskbarBar?.Dispose();
            todoCloudSync?.Dispose();
            timer.Dispose(); refreshTimer.Dispose(); dataWatcher?.Dispose(); todoWatcher?.Dispose(); tray.Dispose(); tip.Dispose(); foreach (var font in new[]{small,normal,bold,heading,titleFont,captionFont,measureSmall,measureNormal,measureBold,measureHeading,measureTitle,measureCaption}) font.Dispose(); }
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
    [DllImport("user32.dll")] internal static extern IntPtr SetParent(IntPtr child, IntPtr parent);
    [DllImport("user32.dll")] internal static extern IntPtr GetParent(IntPtr window);
    [DllImport("user32.dll")] internal static extern bool IsWindow(IntPtr window);
    [DllImport("user32.dll")] internal static extern bool GetWindowRect(IntPtr window,out Rect rectangle);
    [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] internal static extern IntPtr GetWindowLongPtr(IntPtr window, int index);
    [DllImport("user32.dll", EntryPoint="SetWindowLongPtrW")] internal static extern IntPtr SetWindowLongPtr(IntPtr window, int index, IntPtr value);
    [DllImport("user32.dll")] internal static extern bool ScreenToClient(IntPtr window, ref Point point);
    [DllImport("user32.dll")] internal static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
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



