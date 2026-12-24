using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Runtime.InteropServices;

namespace AdeBlue;

sealed record TaskbarRuntimeStatus(
    bool Enabled,
    bool Visible,
    string Mode,
    int VisibleProviderCount,
    string? HiddenReason,
    Rectangle Bounds,
    Rectangle TaskbarBounds,
    int ObstacleCount,
    IReadOnlyList<TaskbarObstacle> Obstacles);

enum BarPart { Name, Notice, Label, Percent, Bang, Track, Fill, Divider, Status, More }
enum BarInk { Fg, Secondary, Muted, Progress, Attention, Track, Divider }

// 막대에 놓은 요소 하나. 폭 계산, 그리기, 검사가 같은 목록을 쓴다. Box는 실제 픽셀이다.
sealed record BarElement(BarPart Part, string Provider, string Text, Rectangle Box, BarInk Ink, bool Right = false);
sealed record BarLayout(int LogicalWidth, IReadOnlyList<BarElement> Elements, IReadOnlyList<(Rectangle Rect, string Provider)> Blocks);

sealed class TaskbarUsageBar : Form
{
    internal const int WS_EX_TOPMOST = 0x00000008;
    internal const int WS_EX_TOOLWINDOW = 0x00000080;
    const int WS_EX_LAYERED = 0x00080000;
    internal const int WS_EX_NOACTIVATE = 0x08000000;
    internal const int WM_MOUSEACTIVATE = 0x0021;
    const int MA_NOACTIVATE = 3;
    const byte AC_SRC_OVER = 0x00;
    const byte AC_SRC_ALPHA = 0x01;
    const int ULW_ALPHA = 0x00000002;

    [StructLayout(LayoutKind.Sequential)]
    struct NativeSize { public int cx, cy; }

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    struct BlendFunction
    {
        public byte BlendOp;
        public byte BlendFlags;
        public byte SourceConstantAlpha;
        public byte AlphaFormat;
    }

    [DllImport("user32.dll", SetLastError = true)]
    static extern bool UpdateLayeredWindow(
        IntPtr hwnd, IntPtr hdcDst, ref Native.Point pptDst, ref NativeSize psize,
        IntPtr hdcSrc, ref Native.Point pptSrc, uint crKey, ref BlendFunction pblend, uint dwFlags);
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr GetDC(IntPtr hWnd);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
    [DllImport("gdi32.dll", SetLastError = true)] static extern IntPtr CreateCompatibleDC(IntPtr hDC);
    [DllImport("gdi32.dll", SetLastError = true)] static extern bool DeleteDC(IntPtr hDC);
    [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr hDC, IntPtr hObject);
    [DllImport("gdi32.dll", SetLastError = true)] static extern bool DeleteObject(IntPtr hObject);

    readonly bool preview;
    readonly IReadOnlyList<UsageRow> rows;
    readonly TaskbarSettings settings;
    readonly string? monitorChoice;
    readonly ThemeEngine themeEngine;
    readonly Func<ThemeTokens> getAppTheme;
    readonly string fontFamily;
    readonly ContextMenuStrip sharedMenu;
    readonly Action onRuntimeChanged;
    // 왼쪽 클릭이 할 일 위젯을 올리거나 되돌린다. 할 일 출처가 없으면 null이고 클릭이 상세 팝업을 연다.
    readonly Action? raiseWidget;
    readonly UsageRefresher refresher;
    readonly Func<DateTimeOffset> clock;
    readonly System.Windows.Forms.Timer debounceTimer = new() { Interval = 320 };
    readonly System.Windows.Forms.Timer hoverTimer = new(), leaveTimer = new() { Interval = 30 };

    // 기본 상태의 alpha=1 채움은 육안으로 완전히 투명하면서 Win32 마우스 히트 테스트(클릭·호버)를 전체 막대에 유지한다.
    static readonly Color IdleHitFill = Color.FromArgb(1, 0, 0, 0);
    bool lightTaskbar;
    Font textFont = null!, boldFont = null!, measureText = null!, measureBold = null!;
    readonly Dictionary<(Font Font, string Text), int> textWidths = [];
    float scale = 1f;

    IReadOnlyDictionary<string, UsageReading> readings;
    IReadOnlySet<string> readErrors;
    BarLayout layout = new(0, [], []);
    // 폭을 정한 시각으로 그린다. 그 사이 시간이 지나 상태 글자가 늘면 창보다 넓어진다.
    DateTimeOffset arrangedAt;
    readonly List<string> textOverflow = [];

    TaskbarProbeWorker? probeWorker;
    TaskbarHost.WinEventDelegate? winEventCallback;
    IntPtr fgEventHook, objEventHook;
    uint hookedExplorerPid;
    int consecutiveUnreliableProbes;
    uint taskbarCreatedMsg;
    bool appBarRegistered;
    bool appBarFullscreen;
    bool userHidden;
    bool hovered, pressed;
    Point hoverAt;
    // 막대를 누르거나 팝업이 닫힌 뒤에는 마우스가 막대를 떠났다 돌아올 때까지 호버로 다시 열지 않는다.
    bool hoverSpent;
    // 메뉴를 열며 막대가 전경을 잡기 직전의 창. 우리 관제 창일 수도 있어 LastOtherForeground와 따로 둔다.
    IntPtr foregroundBeforeBar;
    long leftAt;
    IntPtr lastTrayHwnd;
    TaskbarSnapshot? lastSnapshot, arrangedSnapshot;
    TaskbarPlacementResult lastPlacement = new(false, Rectangle.Empty, TaskbarRenderMode.Full, 0, "initializing");
    TaskbarUsagePopup? popup;
    long lastPopupClosedTick;
    string? lastRuntimeSignature;

    // 논리 픽셀 기준 치수. 48px 작업 표시줄 안에서 위아래 4px 여유를 두어 40px 알약 형태로 앉힌다.
    const int LogicalBarHeight = 40;
    const int LogicalMargin = 8;
    const int GaugeWidth = 34;
    const int SideGap = 12;
    // 이보다 낮으면 두 줄의 행간이 4px 아래로 줄어 한 줄로 놓는다.
    const int TwoRowMinHeight = 34;
    const int LeaveCloseMs = 300;

    protected override bool ShowWithoutActivation => true;

    // 맨 위에 두는 것은 스타일로만 한다. WinForms의 TopMost 속성은 창이 보일 때마다 포커스를 줘, 우리 프로세스가 전경이면 막대가 전경을 빼앗는다.
    protected override CreateParams CreateParams
    {
        get
        {
            var cp = base.CreateParams;
            cp.ExStyle |= WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
            if (!preview) cp.ExStyle |= WS_EX_TOPMOST | WS_EX_LAYERED;
            return cp;
        }
    }

    internal bool UserHidden => userHidden;
    // 마지막으로 전경이던 다른 프로세스의 창. 훅은 우리가 일으킨 변경을 건너뛰므로, 전경을 돌려줄 때는 직접 적는다.
    internal IntPtr LastOtherForeground { get; private set; } = TaskbarHost.GetForegroundWindow();
    internal void NoteForeground(IntPtr window)
    {
        if (TaskbarHost.GetWindowThreadProcessId(window, out var pid) != 0 && pid != Environment.ProcessId) LastOtherForeground = window;
    }
    // 전경이 이 막대면 막대가 메뉴를 열기 전에 쓰던 창을 답한다. 막대는 키를 받아 쓰지 않는다. 팝업이 막 닫혔으면 전경이 아직 비어 있을 수 있다.
    internal IntPtr UsedWindow(IntPtr foreground) => foreground == Handle ? foregroundBeforeBar : foreground == IntPtr.Zero ? LastOtherForeground : foreground;
    internal TaskbarRenderMode CurrentMode => lastPlacement.Mode;
    internal int VisibleProviderCount => lastPlacement.VisibleProviderCount;
    internal IReadOnlyList<string> PreviewTextOverflow => textOverflow;
    internal BarLayout LastLayout => layout;
    internal TaskbarPlacementResult Placement => lastPlacement;

    internal TaskbarUsageBar(
        UsageRefresher refresher,
        IReadOnlyList<UsageRow> rows,
        IReadOnlyDictionary<string, UsageReading> initialReadings,
        IReadOnlySet<string> initialReadErrors,
        TaskbarSettings settings,
        string? monitorChoice,
        ThemeEngine themeEngine,
        Func<ThemeTokens> getAppTheme,
        string fontFamily,
        ContextMenuStrip sharedMenu,
        Action onRuntimeChanged,
        bool preview = false,
        float previewScale = 1f,
        TaskbarRenderMode previewMode = TaskbarRenderMode.Full,
        int? previewVisibleProviders = null,
        Func<DateTimeOffset>? clock = null,
        Action? raiseWidget = null)
    {
        this.raiseWidget = raiseWidget;
        this.clock = clock ?? (() => DateTimeOffset.Now);
        this.refresher = refresher;
        this.preview = preview;
        this.rows = rows;
        this.readings = initialReadings;
        this.readErrors = initialReadErrors;
        this.settings = settings;
        this.monitorChoice = monitorChoice;
        this.themeEngine = themeEngine;
        this.getAppTheme = getAppTheme;
        this.fontFamily = fontFamily;
        this.sharedMenu = sharedMenu;
        this.onRuntimeChanged = onRuntimeChanged;
        Text = "ADE Blue 사용량";
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        AutoScaleMode = AutoScaleMode.None;
        DoubleBuffered = true;
        BackColor = Color.Black;
        ForeColor = themeEngine.Resolve(ThemeMode.Dark).TaskbarFg;

        var screen = preview ? WidgetScreen.Pick(null) : WidgetScreen.Pick(monitorChoice);
        ApplyScale(preview ? previewScale : screen.Scale);

        if (preview)
        {
            var count = Math.Clamp(previewVisibleProviders ?? rows.Count, 1, Math.Max(1, rows.Count));
            PlacePreview(previewMode, count, LogicalBarHeight);
            return;
        }

        if (!preview) lightTaskbar = IsSystemLightTaskbar();
        taskbarCreatedMsg = TaskbarHost.RegisterWindowMessage("TaskbarCreated");
        debounceTimer.Tick += (_, _) => { debounceTimer.Stop(); TriggerProbe(); };

        MouseEnter += (_, _) => { hovered = true; Cursor = Cursors.Hand; Redraw(); };
        MouseLeave += (_, _) => { hovered = false; hoverTimer.Stop(); if (!sharedMenu.Visible) hoverSpent = false; Cursor = Cursors.Default; Redraw(); };
        // 메뉴가 막대를 덮어도 떠났다는 알림이 오고, 그 뒤 정말 떠날 때는 오지 않는다. 메뉴가 닫힐 때 마우스 자리로 가린다.
        sharedMenu.Closed += (_, _) => { if (!Bounds.Contains(Cursor.Position)) hoverSpent = false; };
        MouseMove += (_, _) => WaitForHover(Cursor.Position);
        hoverTimer.Tick += (_, _) => { hoverTimer.Stop(); if (popup is null) OpenPopup(); };
        leaveTimer.Tick += (_, _) => CloseWhenLeft();
        MouseDown += OnBarMouseDown;
        MouseUp += OnBarMouseUp;
        // 누른 채 Alt+Tab 등으로 마우스를 놓치면 떼는 알림이 오지 않는다.
        MouseCaptureChanged += (_, _) => pressed = false;

        // 숨긴 채 핸들을 만들어 AppBar 콜백과 TaskbarCreated를 수신할 수 있게 준비한다.
        CreateControl();
        appBarRegistered = TaskbarHost.RegisterAppBarCallback(Handle);
        InstallWinEventHooks();
        probeWorker = new TaskbarProbeWorker(screen, OnProbeSnapshot);
        probeWorker.RequestProbe(screen, appBarFullscreen, resetCache: true);
    }

    internal void PlacePreview(TaskbarRenderMode mode, int count, int logicalH)
    {
        arrangedAt = clock();
        lastPlacement = new(true, new Rectangle(0, 0, S(Compose(mode, count, logicalH, arrangedAt).LogicalWidth), S(logicalH)), mode, count, null);
        ClientSize = lastPlacement.Bounds.Size;
    }

    int S(int logical) => (int)Math.Round(logical * scale, MidpointRounding.AwayFromZero);

    void ApplyScale(float factor)
    {
        Font[] old = [textFont, boldFont, measureText, measureBold];
        scale = factor;
        Font Make(FontStyle style, float f) => new(fontFamily, MathF.Floor(12 * f), style, GraphicsUnit.Pixel);
        textFont = Make(FontStyle.Regular, scale);
        boldFont = Make(FontStyle.Bold, scale);
        measureText = Make(FontStyle.Regular, 1f);
        measureBold = Make(FontStyle.Bold, 1f);
        textWidths.Clear();
        foreach (var f in old) f?.Dispose();
    }

    void InstallWinEventHooks()
    {
        winEventCallback = OnWinEvent;
        fgEventHook = TaskbarHost.SetWinEventHook(
            TaskbarHost.EVENT_SYSTEM_FOREGROUND, TaskbarHost.EVENT_SYSTEM_FOREGROUND,
            IntPtr.Zero, winEventCallback, 0, 0,
            TaskbarHost.WINEVENT_OUTOFCONTEXT | TaskbarHost.WINEVENT_SKIPOWNPROCESS);
    }

    // 작업 표시줄 오브젝트 훅은 Explorer 프로세스에만 한정해 타 앱 커서·스크롤 이벤트 부하를 없앤다.
    void EnsureExplorerHook(IntPtr trayHwnd)
    {
        if (trayHwnd == IntPtr.Zero || winEventCallback is null) return;
        TaskbarHost.GetWindowThreadProcessId(trayHwnd, out var pid);
        if (pid == 0 || pid == hookedExplorerPid) return;
        if (objEventHook != IntPtr.Zero) { TaskbarHost.UnhookWinEvent(objEventHook); objEventHook = IntPtr.Zero; }
        hookedExplorerPid = pid;
        objEventHook = TaskbarHost.SetWinEventHook(
            TaskbarHost.EVENT_OBJECT_SHOW, TaskbarHost.EVENT_OBJECT_LOCATIONCHANGE,
            IntPtr.Zero, winEventCallback, pid, 0,
            TaskbarHost.WINEVENT_OUTOFCONTEXT | TaskbarHost.WINEVENT_SKIPOWNPROCESS);
    }

    void OnWinEvent(IntPtr hook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint thread, uint time)
    {
        if (IsDisposed || !IsHandleCreated) return;
        // 창 수준 이벤트(OBJID_WINDOW = 0)만 받아 크로스 프로세스 노이즈를 최소화한다.
        if (eventType != TaskbarHost.EVENT_SYSTEM_FOREGROUND && idObject != 0) return;

        if (eventType == TaskbarHost.EVENT_SYSTEM_FOREGROUND)
        {
            // 위젯을 떼고 붙이는 동안 바탕화면이 잠깐 전경이었다는 알림도 온다. 지금도 전경인 창만 기억한다.
            if (hwnd == TaskbarHost.GetForegroundWindow()) LastOtherForeground = hwnd;
            if (Visible && lastTrayHwnd != IntPtr.Zero && !appBarFullscreen && lastPlacement.Visible)
                TaskbarHost.KeepZOrderAboveTaskbar(Handle, lastTrayHwnd);
            ScheduleDebouncedProbe();
            return;
        }
        if (eventType is TaskbarHost.EVENT_OBJECT_SHOW or TaskbarHost.EVENT_OBJECT_HIDE or TaskbarHost.EVENT_OBJECT_REORDER or TaskbarHost.EVENT_OBJECT_LOCATIONCHANGE)
        {
            if (hwnd == lastTrayHwnd && Visible && !appBarFullscreen && lastPlacement.Visible)
                TaskbarHost.KeepZOrderAboveTaskbar(Handle, lastTrayHwnd);
            ScheduleDebouncedProbe();
        }
    }

    void ScheduleDebouncedProbe()
    {
        if (IsDisposed || !IsHandleCreated) return;
        debounceTimer.Stop();
        debounceTimer.Start();
    }

    internal void TriggerProbe(bool resetCache = false)
    {
        if (preview || IsDisposed) return;
        var screen = WidgetScreen.Pick(monitorChoice);
        probeWorker?.RequestProbe(screen, appBarFullscreen, resetCache);
    }

    internal void ToggleUserVisible()
    {
        userHidden = !userHidden;
        if (userHidden) ClosePopup();
        if (arrangedSnapshot is not null) Arrange(arrangedSnapshot);
        // 마지막 결과가 실패였으면 다시 켜도 숨은 채라, 다음 주기를 기다리지 않고 바로 확인한다.
        if (!userHidden && !lastPlacement.Visible) TriggerProbe();
    }

    internal void UpdateUsage(IReadOnlyDictionary<string, UsageReading> nextReadings, IReadOnlySet<string> nextErrors)
    {
        readings = nextReadings;
        readErrors = nextErrors;
        popup?.UpdateUsage(nextReadings, nextErrors);
        // 새 프로브가 아니므로 실패 횟수를 세지 않고, 마지막 배치에 쓴 결과로 다시 놓는다.
        if (arrangedSnapshot is not null) Arrange(arrangedSnapshot);
        if (preview) { Invalidate(); return; }
        ScheduleDebouncedProbe();
        Redraw();
    }

    internal TaskbarRuntimeStatus CurrentStatus()
    {
        var obs = lastSnapshot is not null
            ? TaskbarLayout.FilterReliableObstacles(lastSnapshot.Obstacles, lastSnapshot.TaskbarRect)
            : [];
        return new(
            settings.Enabled && !userHidden,
            lastPlacement.Visible && Visible,
            lastPlacement.Mode.ToString().ToLowerInvariant(),
            lastPlacement.VisibleProviderCount,
            lastPlacement.HiddenReason,
            lastPlacement.Bounds,
            lastSnapshot?.TaskbarRect ?? Rectangle.Empty,
            obs.Count,
            obs);
    }

    void OnProbeSnapshot(TaskbarSnapshot snapshot)
    {
        if (IsDisposed || !IsHandleCreated) return;
        try { BeginInvoke((Action)(() => { if (!IsDisposed) ApplySnapshot(snapshot); })); }
        catch (InvalidOperationException) { }
    }

    internal void ApplySnapshot(TaskbarSnapshot snapshot)
    {
        using var perf = StallProbe.Measure("ApplySnapshot");
        lastSnapshot = snapshot;
        lastTrayHwnd = snapshot.TaskbarHwnd;
        EnsureExplorerHook(snapshot.TaskbarHwnd);

        // UIA 일시 실패 1회에는 이전 정상 배치를 유지하고, 2회 연속 실패할 때만 숨긴다.
        if (snapshot.TaskbarVisible && !snapshot.FullscreenActive && !snapshot.ExplorerLayoutReliable)
        {
            if (++consecutiveUnreliableProbes < 2 && lastPlacement.Visible) return;
        }
        else consecutiveUnreliableProbes = 0;
        Arrange(snapshot);
    }

    void Arrange(TaskbarSnapshot snapshot)
    {
        arrangedSnapshot = snapshot;
        var nextScale = preview ? scale : WidgetScreen.Pick(monitorChoice).Scale;
        var scaleChanged = Math.Abs(nextScale - scale) > 0.001f;
        if (scaleChanged) ApplyScale(nextScale);
        var nextLightTaskbar = preview ? lightTaskbar : IsSystemLightTaskbar();
        var themeChanged = nextLightTaskbar != lightTaskbar;
        lightTaskbar = nextLightTaskbar;

        var barHeightPx = Math.Min(S(LogicalBarHeight), Math.Max(20, snapshot.TaskbarRect.Height - S(6)));
        var logicalH = (int)Math.Round(barHeightPx / scale);
        arrangedAt = clock();
        int WidthPx(TaskbarRenderMode mode, int count) => S(Compose(mode, count, logicalH, arrangedAt).LogicalWidth);

        var request = new TaskbarPlacementRequest(
            TaskbarRect: snapshot.TaskbarRect,
            Enabled: settings.Enabled,
            UserHidden: userHidden,
            FullscreenActive: snapshot.FullscreenActive,
            TaskbarVisible: snapshot.TaskbarVisible,
            ProviderCount: rows.Count,
            PreferredSide: settings.Position,
            OffsetPx: S(settings.Offset),
            MarginPx: S(LogicalMargin),
            BarHeightPx: barHeightPx,
            FullWidthPx: WidthPx(TaskbarRenderMode.Full, rows.Count),
            CompactWidthsByCount: Enumerable.Range(1, rows.Count).Select(count => WidthPx(TaskbarRenderMode.Compact, count)).ToArray(),
            Obstacles: snapshot.Obstacles,
            ExplorerLayoutReliable: snapshot.ExplorerLayoutReliable,
            CurrentBounds: lastPlacement.Visible ? (preview ? lastPlacement.Bounds : Bounds) : null,
            CurrentMode: lastPlacement.Visible ? lastPlacement.Mode : null,
            CurrentVisibleCount: lastPlacement.Visible ? lastPlacement.VisibleProviderCount : 0,
            MinimalWidthPx: logicalH < TwoRowMinHeight ? 0 : WidthPx(TaskbarRenderMode.Minimal, 1));

        var result = TaskbarLayout.Solve(request);
        var boundsChanged = Bounds != result.Bounds || result.Visible != lastPlacement.Visible ||
            result.Mode != lastPlacement.Mode || result.VisibleProviderCount != lastPlacement.VisibleProviderCount;
        lastPlacement = result;
        if (preview) return;

        if (!result.Visible)
        {
            hovered = false;
            hoverTimer.Stop();
            // 이미 숨은 막대의 주기 점검은 메뉴로 연 팝업을 건드리지 않는다. 자동 숨김 작업 표시줄은 마우스가 팝업으로 옮겨 가면 내려가므로 그때도 남긴다.
            if (Visible && result.HiddenReason != "taskbar-hidden") ClosePopup();
            if (Visible) { ReturnForeground(Handle, foregroundBeforeBar); Hide(); }
            hoverSpent = false;
        }
        else
        {
            if (!Visible)
            {
                Bounds = result.Bounds;
                Show();
                TaskbarHost.PlaceAboveTaskbar(Handle, snapshot.TaskbarHwnd, result.Bounds, show: true);
                PresentLayered(result.Bounds);
            }
            else if (boundsChanged || scaleChanged || themeChanged)
            {
                TaskbarHost.PlaceAboveTaskbar(Handle, snapshot.TaskbarHwnd, result.Bounds, show: false);
                PresentLayered(result.Bounds);
            }
            else
            {
                TaskbarHost.KeepZOrderAboveTaskbar(Handle, snapshot.TaskbarHwnd);
            }
            popup?.Follow(scale, result.Bounds, WidgetScreen.Pick(monitorChoice).WorkArea);
        }

        // runtime.json은 실제 배치·표시 상태나 장애물 구간이 바뀔 때만 갱신한다.
        var obstacleSig = string.Join(",", snapshot.Obstacles
            .OrderBy(o => o.Source, StringComparer.Ordinal)
            .ThenBy(o => o.Left)
            .ThenBy(o => o.Right)
            .Select(o => $"{o.Source}:{o.Left}-{o.Right}"));
        var sig = $"{result.Visible}|{result.Mode}|{result.HiddenReason}|{result.Bounds}|{snapshot.TaskbarRect}|{obstacleSig}";
        if (sig != lastRuntimeSignature)
        {
            lastRuntimeSignature = sig;
            onRuntimeChanged();
        }
    }

    void OnBarMouseDown(object? sender, MouseEventArgs e)
    {
        hoverTimer.Stop();
        hoverSpent = true;
        if (e.Button == MouseButtons.Right)
        {
            ClosePopup();
            if (TaskbarHost.GetForegroundWindow() is var before && before != Handle) foregroundBeforeBar = before;
            // 컨텍스트 메뉴는 명시적 우클릭 시에만 포그라운드를 잡아 바깥 클릭 닫힘이 정상 동작하게 한다.
            TaskbarHost.SetForegroundWindow(Handle);
            sharedMenu.Show(Cursor.Position);
            return;
        }
        if (e.Button != MouseButtons.Left) return;
        if (raiseWidget is not null) { pressed = true; return; }
        if (popup is { Pinned: true })
        {
            ClosePopup();
            return;
        }
        // 팝업이 방금 Deactivate로 닫힌 직후(250ms 이내)의 막대 클릭은 닫기 의도로 보고 다시 열지 않는다.
        if (popup is null && Environment.TickCount64 - lastPopupClosedTick < 250) return;
        ShowDetail();
    }

    // 뗄 때 처리해 누른 채 막대를 벗어나면 취소되게 한다. 뗀 뒤에도 마지막 입력은 우리 것이라 활성화가 허용된다.
    void OnBarMouseUp(object? sender, MouseEventArgs e)
    {
        if (e.Button != MouseButtons.Left || !pressed) return;
        pressed = false;
        if (!ClientRectangle.Contains(e.Location)) return;
        // 팝업을 먼저 닫아 쓰던 창에 전경을 돌려준다. 그래야 위젯이 되돌아갈 창을 바로 기억한다.
        ClosePopup();
        raiseWidget?.Invoke();
    }

    // 메뉴나 클릭으로 연 팝업은 포커스를 줘서 고정한다. 호버로 이미 열려 있으면 그 팝업을 고정한다.
    internal void ShowDetail()
    {
        if (popup is null) OpenPopup();
        popup?.Pin();
    }

    void OpenPopup()
    {
        if (rows.Count == 0) return;
        var screen = WidgetScreen.Pick(monitorChoice);
        popup = new TaskbarUsagePopup(
            rows, readings, readErrors, refresher, OnPopupClosing,
            getAppTheme(), fontFamily, scale, Bounds, screen.WorkArea, clock: clock);
        popup.Show();
        leftAt = 0;
        leaveTimer.Start();
    }

    // 마우스가 Windows 호버 시간만큼 한자리에 머물면 연다. WinForms의 MouseHover는 그 설정을 따르지 않고 100ms쯤에 온다.
    void WaitForHover(Point at)
    {
        if (popup is not null || pressed || hoverSpent) return;
        var still = SystemInformation.MouseHoverSize;
        if (hoverTimer.Enabled && Math.Abs(at.X - hoverAt.X) <= still.Width / 2 && Math.Abs(at.Y - hoverAt.Y) <= still.Height / 2) return;
        hoverAt = at;
        hoverTimer.Stop();
        hoverTimer.Interval = Math.Max(1, SystemInformation.MouseHoverTime);
        hoverTimer.Start();
    }

    // 막대와 팝업 사이의 틈에는 우리 창이 없어 떠났다는 알림을 믿을 수 없다. 호버로 연 동안에만 마우스 자리를 직접 읽는다.
    void CloseWhenLeft()
    {
        if (popup is null || popup.Pinned) { leaveTimer.Stop(); return; }
        if (TaskbarLayout.InHoverZone(Cursor.Position, Bounds, popup.Bounds)) { leftAt = 0; return; }
        if (leftAt == 0) leftAt = Environment.TickCount64;
        else if (Environment.TickCount64 - leftAt >= LeaveCloseMs) ClosePopup();
    }

    internal void NotifyAppThemeChanged(ThemeTokens next)
    {
        if (IsDisposed) return;
        // 작업 표시줄 막대는 SystemUsesLightTheme을 유지(Mode Source Decoupling)하되,
        // 열린 상세 팝업은 앱 테마를 즉시 동기화하고 작업 표시줄 시스템 테마 변동도 함께 재점검한다.
        if (popup is not null && !popup.IsDisposed) popup.ApplyTheme(next);
        if (!preview)
        {
            var nextLightTaskbar = IsSystemLightTaskbar();
            if (nextLightTaskbar != lightTaskbar)
            {
                lightTaskbar = nextLightTaskbar;
                Redraw();
            }
        }
    }

    void ClosePopup() => popup?.Close();

    void OnPopupClosing()
    {
        if (popup is not { } closing) return;
        popup = null;
        leaveTimer.Stop();
        lastPopupClosedTick = Environment.TickCount64;
        hoverSpent = Bounds.Contains(Cursor.Position);
        ReturnForeground(closing.Handle, UsedWindow(closing.ForegroundBefore));
    }

    // 전경인 우리 창을 닫거나 숨기기 전에 부른다. 그대로 닫으면 Windows가 같은 입력 큐의 앞선 창에 전경을 주는데,
    // 바탕화면에 붙은 위젯이 그 큐에 있어 보이지 않는 위젯이 키보드를 쥔다.
    internal void ReturnForeground(IntPtr own, IntPtr before = default)
    {
        if (TaskbarHost.GetForegroundWindow() == own) NoteForeground(TaskbarHost.ReturnForeground(own, before, LastOtherForeground));
    }

    protected override void OnDpiChanged(DpiChangedEventArgs e)
    {
        e.Cancel = true;
        base.OnDpiChanged(e);
        TriggerProbe(resetCache: true);
    }

    static bool IsSystemLightTaskbar() => ThemeEngine.IsSystemTaskbarLight();

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WM_MOUSEACTIVATE)
        {
            m.Result = (IntPtr)MA_NOACTIVATE;
            return;
        }
        if (m.Msg == TaskbarHost.WM_APP_APPBAR && (int)m.WParam == TaskbarHost.ABN_FULLSCREENAPP)
        {
            appBarFullscreen = m.LParam != IntPtr.Zero;
            // 어느 모니터의 전체 화면인지 교차 확인하기 위해 즉시 프로브를 돌린다.
            TriggerProbe();
            return;
        }
        if (taskbarCreatedMsg != 0 && m.Msg == taskbarCreatedMsg)
        {
            hookedExplorerPid = 0;
            if (appBarRegistered) TaskbarHost.UnregisterAppBarCallback(Handle);
            appBarRegistered = TaskbarHost.RegisterAppBarCallback(Handle);
            appBarFullscreen = false;
            TriggerProbe(resetCache: true);
            return;
        }
        base.WndProc(ref m);
    }

    // 요소의 자리를 논리 픽셀로 정하고 P()로 한 번만 키운다.
    internal BarLayout Compose(TaskbarRenderMode mode, int visibleCount, int logicalH, DateTimeOffset now)
    {
        var elements = new List<BarElement>();
        var blocks = new List<(Rectangle, string)>();
        var showCount = Math.Clamp(visibleCount, 0, rows.Count);
        if (showCount == 0) return new(0, elements, blocks);
        var oneRow = logicalH < TwoRowMinHeight;
        var showSide = mode == TaskbarRenderMode.Full || (mode == TaskbarRenderMode.Compact && !oneRow);
        var pitch = (logicalH - 6) / 2;
        var numberW = TextWidth("100%", measureBold);
        var hidden = rows.Count - showCount;
        var hiddenUrgent = rows.Skip(showCount).Any(row => IsUrgent(row, now));
        var x = 3;

        for (var i = 0; i < showCount; i++)
        {
            var row = rows[i];
            var start = x;
            readings.TryGetValue(row.Id, out var reading);
            var readError = readErrors.Contains(row.Id);
            var hasWindows = reading is { Windows.Length: > 0 };
            var notice = hasWindows ? UsageState.NoticeOf(reading, readError, now) : UsageNotice.None;

            void Add(BarPart part, string text, int ex, int ey, int ew, int eh, BarInk ink, bool right = false)
                => elements.Add(new(part, row.Id, text, P(ex, ey, ew, eh), ink, right));
            // 경고는 20% 미만이라 "9.5%"까지도 "100%"보다 좁다. 느낌표가 칸의 남는 자리에 들어간다.
            void AddPercent(UsageWindow? window, int ex, int ey, int ew, int eh, bool right)
            {
                var tone = window is null ? UsageTone.Reset : UsageState.ToneOf(reading!, window, now);
                var text = tone == UsageTone.Reset ? UsageState.UnknownText : TaskbarLayout.FormatPercent(TaskbarLayout.RemainingPercent(window!.UsedPercent));
                Add(BarPart.Percent, text, ex, ey, ew, eh, tone switch { UsageTone.Low => BarInk.Attention, UsageTone.Normal => BarInk.Fg, _ => BarInk.Muted }, right);
                if (tone != UsageTone.Low) return;
                var textW = TextWidth(text, measureBold);
                Add(BarPart.Bang, "!", right ? ex + ew - textW - 6 : ex + textW + 2, ey, 6, eh, BarInk.Attention);
            }
            void AddGauge(UsageWindow? window, int gx, int gy)
            {
                var track = P(gx, gy, GaugeWidth, 4);
                elements.Add(new(BarPart.Track, row.Id, "", track, BarInk.Track));
                if (window is null) return;
                var tone = UsageState.ToneOf(reading!, window, now);
                var fillW = UsageState.GaugeFill(track.Width, TaskbarLayout.RemainingPercent(window.UsedPercent), tone);
                if (fillW > 0) elements.Add(new(BarPart.Fill, row.Id, "", track with { Width = fillW }, tone switch { UsageTone.Low => BarInk.Attention, UsageTone.Normal => BarInk.Progress, _ => BarInk.Muted }));
            }

            var word = UsageState.NoticeWord(notice);
            var wordInk = UsageState.NeedsAction(notice) ? BarInk.Attention : BarInk.Muted;
            var nameW = TextWidth(row.Label, measureBold);
            var wordW = Enum.GetValues<UsageNotice>().Max(kind => TextWidth(UsageState.NoticeWord(kind), measureText));
            x += 8;
            if (oneRow)
            {
                Add(BarPart.Name, row.Label, x, 0, nameW + 2, logicalH, BarInk.Secondary);
                x += nameW;
                if (word.Length > 0) { Add(BarPart.Notice, word, x + 5, 0, wordW + 2, logicalH, wordInk); x += 5 + wordW; }
            }
            else
            {
                // 상태 글자가 붙어도 폭이 변하지 않게 두 글자 자리를 늘 확보한다.
                nameW = Math.Max(nameW, wordW);
                Add(BarPart.Name, row.Label, x, word.Length > 0 ? 3 : 2, nameW + 2, word.Length > 0 ? pitch : logicalH - 4, BarInk.Secondary);
                if (word.Length > 0) Add(BarPart.Notice, word, x, 3 + pitch, nameW + 2, pitch, wordInk);
                x += nameW;
            }
            x += 7;

            if (!hasWindows)
            {
                var status = TaskbarLayout.EmptyStatusText(reading, readError);
                var statusW = TextWidth(status, measureText);
                Add(BarPart.Status, status, x, 0, statusW + 2, logicalH, UsageState.EmptyNeedsAction(reading, readError) ? BarInk.Attention : BarInk.Muted);
                var usualW = Math.Max(TextWidth("5h", measureText), TextWidth("주", measureText)) + 4 + numberW + (mode == TaskbarRenderMode.Full ? 5 + GaugeWidth : 0);
                x += oneRow ? statusW : Math.Max(statusW, usualW);
            }
            else
            {
                var slots = UsageState.SlotsOf(reading!, now);
                var side = slots.Side;
                var unseen = !showSide && side is not null ? [side.Window!, .. slots.Extra] : slots.Extra;
                if (!showSide) side = null;
                hidden += unseen.Count;
                hiddenUrgent |= unseen.Any(window => UsageState.ToneOf(reading!, window, now) == UsageTone.Low);
                if (oneRow)
                {
                    foreach (var slot in side is null ? slots.Rows : [.. slots.Rows, side])
                    {
                        var labelW = TextWidth(slot.Label, measureText);
                        Add(BarPart.Label, slot.Label, x, 0, labelW + 2, logicalH, BarInk.Muted);
                        AddPercent(slot.Window, x + labelW + 3, 0, numberW + 2, logicalH, right: false);
                        x += labelW + 3 + numberW + 6;
                    }
                    x -= 6;
                }
                else
                {
                    var labelW = slots.Rows.Max(slot => TextWidth(slot.Label, measureText));
                    var rowH = slots.Rows.Count == 1 ? logicalH - 6 : pitch;
                    for (var r = 0; r < slots.Rows.Count; r++)
                    {
                        var y = 3 + r * rowH;
                        Add(BarPart.Label, slots.Rows[r].Label, x, y, labelW + 2, rowH, BarInk.Muted);
                        AddPercent(slots.Rows[r].Window, x + labelW + 4, y, numberW + 2, rowH, right: true);
                        if (mode == TaskbarRenderMode.Full) AddGauge(slots.Rows[r].Window, x + labelW + 4 + numberW + 5, y + Math.Max(2, (rowH - 4) / 2 + 1));
                    }
                    x += labelW + 4 + numberW + (mode == TaskbarRenderMode.Full ? 5 + GaugeWidth : 0);
                    if (side is not null)
                    {
                        x += SideGap;
                        var sideW = Math.Max(TextWidth(side.Label, measureText), numberW);
                        Add(BarPart.Label, side.Label, x, 3, sideW + 2, pitch, BarInk.Muted);
                        AddPercent(side.Window, x, 3 + pitch, sideW + 2, pitch, right: false);
                        x += sideW;
                    }
                }
            }
            x += 8;
            blocks.Add((P(start, 0, x - start, logicalH), row.Id));
            if (i < showCount - 1)
            {
                Add(BarPart.Divider, "", x + 4, 8, 1, Math.Max(8, logicalH - 16), BarInk.Divider);
                x += 9;
            }
        }

        if (hidden > 0)
        {
            var more = $"+{hidden}";
            var moreW = TextWidth(more, measureText);
            elements.Add(new(BarPart.More, "", more, P(x + 6, 0, moreW + 2, logicalH), hiddenUrgent ? BarInk.Attention : BarInk.Muted));
            x += 6 + moreW + 6;
        }
        return new(x + 3, elements, blocks);
    }

    // 막대에 보였다면 주황으로 그렸을 것이 있는지.
    bool IsUrgent(UsageRow row, DateTimeOffset now)
    {
        readings.TryGetValue(row.Id, out var reading);
        var readError = readErrors.Contains(row.Id);
        if (reading is not { Windows.Length: > 0 }) return UsageState.EmptyNeedsAction(reading, readError);
        return UsageState.NeedsAction(UsageState.NoticeOf(reading, readError, now)) ||
            reading.Windows.Any(window => UsageState.ToneOf(reading, window, now) == UsageTone.Low);
    }

    void Redraw()
    {
        if (preview) { Invalidate(); return; }
        if (!Visible || !lastPlacement.Visible || lastPlacement.Bounds.Width <= 0 || lastPlacement.Bounds.Height <= 0) return;
        PresentLayered(lastPlacement.Bounds);
    }

    static StringFormat CreateTextFormat(bool right) => new(StringFormat.GenericTypographic)
    {
        Alignment = right ? StringAlignment.Far : StringAlignment.Near,
        LineAlignment = StringAlignment.Center,
        // 글자 칸이 행보다 조금 높아도 잉크는 행 안에 들어간다. 잘라 내면 받침과 획이 사라진다.
        FormatFlags = StringFormatFlags.NoWrap | StringFormatFlags.MeasureTrailingSpaces | StringFormatFlags.NoClip
    };

    int TextWidth(string text, Font font)
    {
        if (textWidths.TryGetValue((font, text), out var known)) return known;
        using var bmp = new Bitmap(1, 1);
        using var g = Graphics.FromImage(bmp);
        g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
        using var fmt = CreateTextFormat(right: false);
        return textWidths[(font, text)] = (int)Math.Ceiling(g.MeasureString(text, font, int.MaxValue, fmt).Width);
    }

    internal Bitmap RenderSurface(int width, int height, bool? hoverOverride = null, bool? lightTaskbarOverride = null)
    {
        var bmp = new Bitmap(Math.Max(1, width), Math.Max(1, height), PixelFormat.Format32bppPArgb);
        using var g = Graphics.FromImage(bmp);
        g.Clear(Color.Transparent);
        RenderContent(g, bmp.Width, bmp.Height, hoverOverride ?? hovered, lightTaskbarOverride ?? lightTaskbar);
        return bmp;
    }

    void PresentLayered(Rectangle bounds)
    {
        if (preview || IsDisposed || !IsHandleCreated || bounds.Width <= 0 || bounds.Height <= 0) return;
        using var bmp = RenderSurface(bounds.Width, bounds.Height);
        var screenDc = GetDC(IntPtr.Zero);
        if (screenDc == IntPtr.Zero) return;
        var memDc = IntPtr.Zero;
        var hBitmap = IntPtr.Zero;
        var oldBitmap = IntPtr.Zero;
        try
        {
            memDc = CreateCompatibleDC(screenDc);
            if (memDc == IntPtr.Zero) return;
            hBitmap = bmp.GetHbitmap(Color.FromArgb(0));
            oldBitmap = SelectObject(memDc, hBitmap);
            var size = new NativeSize { cx = bounds.Width, cy = bounds.Height };
            var src = new Native.Point { X = 0, Y = 0 };
            var dst = new Native.Point { X = bounds.Left, Y = bounds.Top };
            var blend = new BlendFunction
            {
                BlendOp = AC_SRC_OVER,
                BlendFlags = 0,
                SourceConstantAlpha = 255,
                AlphaFormat = AC_SRC_ALPHA
            };
            UpdateLayeredWindow(Handle, screenDc, ref dst, ref size, memDc, ref src, 0, ref blend, ULW_ALPHA);
        }
        finally
        {
            if (oldBitmap != IntPtr.Zero && memDc != IntPtr.Zero) SelectObject(memDc, oldBitmap);
            if (hBitmap != IntPtr.Zero) DeleteObject(hBitmap);
            if (memDc != IntPtr.Zero) DeleteDC(memDc);
            ReleaseDC(IntPtr.Zero, screenDc);
        }
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        if (!preview) return;
        RenderContent(e.Graphics, Width, Height, hovered, lightTaskbar);
    }

    void RenderContent(Graphics g, int width, int height, bool isHovered, bool isLightTaskbar)
    {
        g.SmoothingMode = SmoothingMode.AntiAlias;
        textOverflow.Clear();

        var tbTokens = themeEngine.Resolve(isLightTaskbar ? ThemeMode.Light : ThemeMode.Dark);
        var curHoverFill = tbTokens.TaskbarHoverFill;
        var curHoverBorder = tbTokens.TaskbarHoverBorder;

        var pillRect = new Rectangle(0, 0, width - 1, height - 1);
        using (var bgBrush = new SolidBrush(isHovered ? curHoverFill : IdleHitFill))
        using (var bgPath = RoundedPath(pillRect, S(6)))
            g.FillPath(bgBrush, bgPath);
        if (isHovered)
        {
            using var pen = new Pen(curHoverBorder, Math.Max(1, S(1)));
            using var borderPath = RoundedPath(pillRect, S(6));
            g.DrawPath(pen, borderPath);
        }

        var showCount = lastPlacement.VisibleProviderCount > 0 ? lastPlacement.VisibleProviderCount : rows.Count;
        layout = Compose(lastPlacement.Mode, showCount, (int)Math.Round(height / scale), arrangedAt);
        foreach (var element in layout.Elements) DrawElement(g, element, tbTokens);
    }

    internal static Color InkColor(BarInk ink, ThemeTokens tokens) => ink switch
    {
        BarInk.Fg => tokens.TaskbarFg,
        BarInk.Secondary => tokens.TaskbarSecondary,
        BarInk.Muted => tokens.TaskbarMuted,
        BarInk.Progress => tokens.TaskbarProgress,
        BarInk.Attention => tokens.TaskbarAttention,
        BarInk.Track => tokens.TaskbarTrack,
        _ => tokens.TaskbarDivider
    };

    internal void DrawElement(Graphics g, BarElement element, ThemeTokens tokens)
    {
        var color = InkColor(element.Ink, tokens);
        var box = element.Box;
        if (element.Part is BarPart.Track or BarPart.Fill or BarPart.Divider)
        {
            Widget.FillRule(g, color, box.X, box.Y, box.Width, box.Height);
            return;
        }
        var font = element.Part is BarPart.Name or BarPart.Percent or BarPart.Bang ? boldFont : textFont;
        g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
        using var fmt = CreateTextFormat(element.Right);
        if (preview && g.MeasureString(element.Text, font, int.MaxValue, fmt).Width is var drawn && drawn > box.Width + 1)
            textOverflow.Add($"폭 {drawn:0.#}>{box.Width}: {element.Text}");
        using var brush = new SolidBrush(color);
        g.DrawString(element.Text, font, brush, box, fmt);
    }

    Rectangle P(int x, int y, int w, int h) => new(S(x), S(y), S(x + w) - S(x), S(y + h) - S(y));

    static GraphicsPath RoundedPath(Rectangle rect, int radius)
    {
        var path = new GraphicsPath();
        var d = Math.Max(2, radius * 2);
        path.AddArc(rect.Left, rect.Top, d, d, 180, 90);
        path.AddArc(rect.Right - d, rect.Top, d, d, 270, 90);
        path.AddArc(rect.Right - d, rect.Bottom - d, d, d, 0, 90);
        path.AddArc(rect.Left, rect.Bottom - d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            ClosePopup();
            debounceTimer.Dispose();
            hoverTimer.Dispose();
            leaveTimer.Dispose();
            probeWorker?.Dispose();
            if (fgEventHook != IntPtr.Zero) { TaskbarHost.UnhookWinEvent(fgEventHook); fgEventHook = IntPtr.Zero; }
            if (objEventHook != IntPtr.Zero) { TaskbarHost.UnhookWinEvent(objEventHook); objEventHook = IntPtr.Zero; }
            if (appBarRegistered && IsHandleCreated) { TaskbarHost.UnregisterAppBarCallback(Handle); appBarRegistered = false; }
            foreach (var f in new[] { textFont, boldFont, measureText, measureBold }) f?.Dispose();
        }
        base.Dispose(disposing);
    }
}
