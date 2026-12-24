using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Automation;

namespace AdeBlue;

sealed record TaskbarSnapshot(
    IntPtr TaskbarHwnd,
    Rectangle TaskbarRect,
    Rectangle MonitorBounds,
    bool TaskbarVisible,
    bool FullscreenActive,
    bool ExplorerLayoutReliable,
    IReadOnlyList<TaskbarObstacle> Obstacles,
    bool HasPendingTransient);

static class TaskbarHost
{
    internal const int WM_APP_APPBAR = 0x8000 + 42;
    const uint ABM_NEW = 0x00000000;
    const uint ABM_REMOVE = 0x00000001;
    internal const int ABN_FULLSCREENAPP = 0x00000002;

    const uint GW_HWNDPREV = 3;
    const int GWL_STYLE = -16;
    const int GWL_EXSTYLE = -20;
    const long WS_CAPTION = 0x00C00000L;
    const long WS_EX_TOPMOST = 0x00000008L;
    const long WS_EX_TRANSPARENT = 0x00000020L;
    const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
    const int DWMWA_CLOAKED = 14;
    const uint SWP_NOSIZE = 0x0001;
    const uint SWP_NOMOVE = 0x0002;
    const uint SWP_NOACTIVATE = 0x0010;
    const uint SWP_SHOWWINDOW = 0x0040;
    const uint MONITOR_DEFAULTTONEAREST = 2;

    internal const uint EVENT_SYSTEM_FOREGROUND = 0x0003;
    internal const uint EVENT_OBJECT_SHOW = 0x8002;
    internal const uint EVENT_OBJECT_HIDE = 0x8003;
    internal const uint EVENT_OBJECT_REORDER = 0x8004;
    internal const uint EVENT_OBJECT_LOCATIONCHANGE = 0x800B;
    internal const uint WINEVENT_OUTOFCONTEXT = 0x0000;
    internal const uint WINEVENT_SKIPOWNPROCESS = 0x0002;

    internal delegate void WinEventDelegate(IntPtr hWinEventHook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint dwEventThread, uint dwmsEventTime);

    [StructLayout(LayoutKind.Sequential)]
    struct APPBARDATA
    {
        public int cbSize;
        public IntPtr hWnd;
        public uint uCallbackMessage;
        public uint uEdge;
        public Native.Rect rc;
        public IntPtr lParam;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct MONITORINFO
    {
        public int cbSize;
        public Native.Rect rcMonitor;
        public Native.Rect rcWork;
        public uint dwFlags;
    }

    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindow(string? className, string? windowName);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string? className, string? windowName);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumWindowsProc callback, IntPtr lParam);
    [DllImport("user32.dll")] internal static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] internal static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr hWnd);
    [DllImport("user32.dll")] internal static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hWnd, uint cmd);
    [DllImport("user32.dll")] internal static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hWnd, StringBuilder buffer, int maxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern uint RegisterWindowMessage(string lpString);
    [DllImport("user32.dll")] internal static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr hWnd, uint flags);
    [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(Native.Point pt, uint flags);
    [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO info);
    [DllImport("user32.dll")] internal static extern IntPtr SetWinEventHook(uint eventMin, uint eventMax, IntPtr hmodWinEventProc, WinEventDelegate lpfnWinEventProc, uint idProcess, uint idThread, uint dwFlags);
    [DllImport("user32.dll")] internal static extern bool UnhookWinEvent(IntPtr hWinEventHook);
    [DllImport("shell32.dll")] static extern UIntPtr SHAppBarMessage(uint dwMessage, ref APPBARDATA pData);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out Native.Rect pvAttribute, int cbAttribute);

    // 전경을 쥔 우리 창을 닫거나 바탕화면에 붙이기 전에, 쓰던 창부터 차례로 전경을 돌려준다. 모두 없어졌으면 바탕화면에 준다. 받은 창을 답한다.
    internal static IntPtr ReturnForeground(IntPtr own, params IntPtr[] before)
    {
        foreach (var window in before.Append(Native.GetShellWindow()))
        {
            if (window == IntPtr.Zero || window == own || !Native.IsWindow(window) || !IsWindowVisible(window) || IsIconic(window)) continue;
            // 그 사이 바탕화면에 붙은 할 일 위젯이면 Windows가 거절하므로 다음 창으로 넘어간다.
            SetForegroundWindow(window);
            if (GetForegroundWindow() != own) return window;
        }
        return IntPtr.Zero;
    }

    internal static bool RegisterAppBarCallback(IntPtr hwnd)
    {
        var data = new APPBARDATA { cbSize = Marshal.SizeOf<APPBARDATA>(), hWnd = hwnd, uCallbackMessage = WM_APP_APPBAR };
        return SHAppBarMessage(ABM_NEW, ref data) != UIntPtr.Zero;
    }

    internal static void UnregisterAppBarCallback(IntPtr hwnd)
    {
        var data = new APPBARDATA { cbSize = Marshal.SizeOf<APPBARDATA>(), hWnd = hwnd };
        SHAppBarMessage(ABM_REMOVE, ref data);
    }

    // 이미 트레이보다 위 Z-순서에 있으면 건드리지 않아 타 작업 표시줄 위젯과 Z-순서 싸움을 일으키지 않는다.
    static bool IsAboveWindow(IntPtr targetHwnd, IntPtr referenceHwnd)
    {
        var cursor = GetWindow(referenceHwnd, GW_HWNDPREV);
        for (var i = 0; i < 64 && cursor != IntPtr.Zero; i++)
        {
            if (cursor == targetHwnd) return true;
            cursor = GetWindow(cursor, GW_HWNDPREV);
        }
        return false;
    }

    // 작업 표시줄 창 바로 위 Z-순서에만 끼워 넣어, 다른 정당한 최상위 창(캡처·화상 키보드·팝업)을 덮지 않는다.
    internal static void PlaceAboveTaskbar(IntPtr barHwnd, IntPtr trayHwnd, Rectangle bounds, bool show)
    {
        if (barHwnd == IntPtr.Zero || trayHwnd == IntPtr.Zero || !Native.IsWindow(trayHwnd)) return;
        const uint SWP_NOZORDER = 0x0004;
        var flags = SWP_NOACTIVATE | (show ? SWP_SHOWWINDOW : 0u);
        if (IsAboveWindow(barHwnd, trayHwnd))
        {
            Native.SetWindowPos(barHwnd, IntPtr.Zero, bounds.Left, bounds.Top, bounds.Width, bounds.Height, flags | SWP_NOZORDER);
            return;
        }
        var prev = GetWindow(trayHwnd, GW_HWNDPREV);
        var insertAfter = prev == IntPtr.Zero ? new IntPtr(-1) : prev;
        Native.SetWindowPos(barHwnd, insertAfter, bounds.Left, bounds.Top, bounds.Width, bounds.Height, flags);
    }

    internal static void KeepZOrderAboveTaskbar(IntPtr barHwnd, IntPtr trayHwnd)
    {
        if (barHwnd == IntPtr.Zero || trayHwnd == IntPtr.Zero || !Native.IsWindow(trayHwnd)) return;
        if (IsAboveWindow(barHwnd, trayHwnd)) return;
        var prev = GetWindow(trayHwnd, GW_HWNDPREV);
        var insertAfter = prev == IntPtr.Zero ? new IntPtr(-1) : prev;
        Native.SetWindowPos(barHwnd, insertAfter, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    }

    internal static Rectangle MonitorBoundsFor(ScreenInfo screen)
    {
        var center = new Native.Point { X = screen.WorkArea.Left + screen.WorkArea.Width / 2, Y = screen.WorkArea.Top + screen.WorkArea.Height / 2 };
        var monitor = MonitorFromPoint(center, MONITOR_DEFAULTTONEAREST);
        var info = new MONITORINFO { cbSize = Marshal.SizeOf<MONITORINFO>() };
        if (monitor != IntPtr.Zero && GetMonitorInfo(monitor, ref info))
            return ToRect(info.rcMonitor);
        var matched = Screen.AllScreens.FirstOrDefault(s => string.Equals(s.DeviceName, screen.DeviceName, StringComparison.OrdinalIgnoreCase));
        return matched?.Bounds ?? Screen.PrimaryScreen?.Bounds ?? screen.WorkArea;
    }

    internal static IntPtr FindTaskbarForMonitor(Rectangle monitorBounds, bool isPrimary)
    {
        var primary = FindWindow("Shell_TrayWnd", null);
        if (primary != IntPtr.Zero && TryGetWindowRect(primary, out var pRect) && OverlapsMonitor(pRect, monitorBounds))
            return primary;
        if (!isPrimary)
        {
            var cur = IntPtr.Zero;
            var visited = new HashSet<IntPtr>();
            for (var i = 0; i < 64; i++)
            {
                cur = FindWindowEx(IntPtr.Zero, cur, "Shell_SecondaryTrayWnd", null);
                if (cur == IntPtr.Zero || !visited.Add(cur)) break;
                if (TryGetWindowRect(cur, out var rect) && OverlapsMonitor(rect, monitorBounds))
                    return cur;
            }
        }
        return isPrimary ? primary : IntPtr.Zero;
    }

    static bool OverlapsMonitor(Rectangle rect, Rectangle monitor)
    {
        if (rect.Width <= 0 || rect.Height <= 0) return false;
        // 자동 숨김 작업 표시줄은 화면 경계에 1~2px만 걸쳐 있을 수 있어 4px 여유로 판정한다.
        var expanded = Rectangle.Inflate(monitor, 4, 4);
        return expanded.IntersectsWith(rect);
    }

    internal static bool IsTaskbarOnScreen(Rectangle tbRect, Rectangle monitorBounds)
    {
        if (tbRect.Width <= 0 || tbRect.Height <= 0) return false;
        var intersection = Rectangle.Intersect(tbRect, monitorBounds);
        // 자동 숨김으로 화면 밖에 내려간 작업 표시줄은 겹치는 높이가 2~4px뿐이다.
        return intersection.Height >= Math.Min(20, tbRect.Height / 2) && intersection.Width >= 100;
    }

    internal static bool IsFullscreenCovering(IntPtr trayHwnd, Rectangle monitorBounds, bool appBarFullscreen)
    {
        var trayTopMost = trayHwnd != IntPtr.Zero && ((Native.GetWindowLongPtr(trayHwnd, GWL_EXSTYLE).ToInt64() & WS_EX_TOPMOST) != 0);
        // 셸이 전체 화면 앱을 알렸거나 작업 표시줄이 TOPMOST에서 내려갔을 때, 대상 모니터에 실제 전체 화면 창이 있는지 교차 확인한다.
        var fg = GetForegroundWindow();
        if (fg != IntPtr.Zero && fg != trayHwnd && IsForegroundFullscreenOnMonitor(fg, monitorBounds))
            return true;
        if (appBarFullscreen && !trayTopMost)
            return true;
        return false;
    }

    static bool IsForegroundFullscreenOnMonitor(IntPtr hwnd, Rectangle monitorBounds)
    {
        if (!IsWindowVisible(hwnd) || IsIconic(hwnd) || IsCloaked(hwnd)) return false;
        var cls = ClassOf(hwnd);
        if (cls is "Progman" or "WorkerW" or "Shell_TrayWnd" or "Shell_SecondaryTrayWnd" or "Windows.UI.Core.CoreWindow") return false;
        var style = Native.GetWindowLongPtr(hwnd, GWL_STYLE).ToInt64();
        // 자동 숨김 작업 표시줄에서는 작업 영역이 모니터 전체이므로, 제목 표시줄이 있는 일반 최대화 창은 전체 화면이 아니다.
        if (IsZoomed(hwnd) && (style & WS_CAPTION) == WS_CAPTION) return false;
        var ex = Native.GetWindowLongPtr(hwnd, GWL_EXSTYLE).ToInt64();
        if ((ex & WS_EX_TRANSPARENT) != 0) return false;
        var fgMon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        var info = new MONITORINFO { cbSize = Marshal.SizeOf<MONITORINFO>() };
        if (fgMon == IntPtr.Zero || !GetMonitorInfo(fgMon, ref info)) return false;
        var fgMonBounds = ToRect(info.rcMonitor);
        if (fgMonBounds != monitorBounds) return false;
        if (!TryGetWindowRect(hwnd, out var rect)) return false;
        // 1~2px 테두리 오차(예: 일부 게임/플레이어)를 허용하되, 작업 영역만 채우는 일반 최대화 창은 제외한다.
        return rect.Left <= monitorBounds.Left + 2 &&
               rect.Top <= monitorBounds.Top + 2 &&
               rect.Right >= monitorBounds.Right - 2 &&
               rect.Bottom >= monitorBounds.Bottom - 2;
    }

    internal static TaskbarSnapshot Probe(
        ScreenInfo screen,
        bool appBarFullscreen,
        int selfPid,
        ThirdPartyObstacleTracker? thirdPartyTracker,
        bool isFirstProbe)
    {
        var monitorBounds = MonitorBoundsFor(screen);
        var trayHwnd = FindTaskbarForMonitor(monitorBounds, screen.Primary);
        if (trayHwnd == IntPtr.Zero || !Native.IsWindow(trayHwnd))
            return new(IntPtr.Zero, Rectangle.Empty, monitorBounds, false, false, false, [], false);

        if (!TryGetWindowRect(trayHwnd, out var tbRect))
            return new(trayHwnd, Rectangle.Empty, monitorBounds, false, false, false, [], false);

        var visible = IsWindowVisible(trayHwnd) && IsTaskbarOnScreen(tbRect, monitorBounds);
        var fullscreen = IsFullscreenCovering(trayHwnd, monitorBounds, appBarFullscreen);
        if (!visible || fullscreen)
            return new(trayHwnd, tbRect, monitorBounds, visible, fullscreen, true, [], false);

        var obstacles = new List<TaskbarObstacle>();
        var uiaReliable = CollectUiaObstacles(trayHwnd, tbRect, obstacles);
        CollectWin32TrayObstacle(trayHwnd, tbRect, obstacles);
        CollectForeignChildObstacles(trayHwnd, tbRect, selfPid, obstacles);
        var hasTransient = CollectThirdPartyTopLevelObstacles(trayHwnd, tbRect, monitorBounds, selfPid, thirdPartyTracker, isFirstProbe, obstacles);

        return new(trayHwnd, tbRect, monitorBounds, visible, fullscreen, uiaReliable, obstacles, hasTransient);
    }

    static bool CollectUiaObstacles(IntPtr trayHwnd, Rectangle tbRect, List<TaskbarObstacle> obstacles)
    {
        try
        {
            var root = AutomationElement.FromHandle(trayHwnd);
            if (root is null) return false;
            var condition = new OrCondition(
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.MenuItem),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.CheckBox),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.SplitButton));
            // CacheRequest로 속성을 한 번의 크로스 프로세스 호출로 읽어 Explorer 부하를 줄인다.
            var cache = new CacheRequest { TreeScope = TreeScope.Element, AutomationElementMode = AutomationElementMode.None };
            cache.Add(AutomationElement.BoundingRectangleProperty);
            cache.Add(AutomationElement.IsOffscreenProperty);
            cache.Add(AutomationElement.AutomationIdProperty);
            cache.Add(AutomationElement.ClassNameProperty);
            AutomationElementCollection elements;
            using (cache.Activate())
                elements = root.FindAll(TreeScope.Descendants, condition);

            var maxSpan = (int)(tbRect.Width * 0.60);
            var validCount = 0;
            for (var i = 0; i < elements.Count; i++)
            {
                try
                {
                    var cur = elements[i].Cached;
                    if (cur.IsOffscreen) continue;
                    var r = cur.BoundingRectangle;
                    if (r.IsEmpty || double.IsNaN(r.Left) || double.IsInfinity(r.Left)) continue;
                    var left = (int)Math.Floor(r.Left);
                    var top = (int)Math.Floor(r.Top);
                    var right = (int)Math.Ceiling(r.Right);
                    var bottom = (int)Math.Ceiling(r.Bottom);
                    if (right - left <= 1 || bottom - top <= 1) continue;
                    if (bottom <= tbRect.Top || top >= tbRect.Bottom) continue;
                    if (right - left >= maxSpan) continue;
                    var rawId = string.IsNullOrEmpty(cur.AutomationId) ? cur.ClassName : cur.AutomationId;
                    var id = string.IsNullOrEmpty(rawId) ? "TaskbarControl"
                        : rawId.StartsWith("Appid:", StringComparison.OrdinalIgnoreCase) ? "TaskListButton"
                        : rawId;
                    obstacles.Add(new("uia", id, left, right));
                    validCount++;
                }
                catch (ElementNotAvailableException) { }
                catch (COMException) { }
            }
            return validCount >= 1;
        }
        catch
        {
            return false;
        }
    }

    static void CollectWin32TrayObstacle(IntPtr trayHwnd, Rectangle tbRect, List<TaskbarObstacle> obstacles)
    {
        var notify = FindWindowEx(trayHwnd, IntPtr.Zero, "TrayNotifyWnd", null);
        if (notify == IntPtr.Zero || !IsWindowVisible(notify)) return;
        if (!TryGetWindowRect(notify, out var rect)) return;
        if (rect.Width > 0 && rect.Width < tbRect.Width * 0.6 && rect.Bottom > tbRect.Top && rect.Top < tbRect.Bottom)
            obstacles.Add(new("win32-tray", "TrayNotifyWnd", rect.Left, rect.Right));
    }

    static void CollectForeignChildObstacles(IntPtr trayHwnd, Rectangle tbRect, int selfPid, List<TaskbarObstacle> obstacles)
    {
        GetWindowThreadProcessId(trayHwnd, out var explorerPid);
        EnumChildWindows(trayHwnd, (child, _) =>
        {
            if (!IsWindowVisible(child)) return true;
            GetWindowThreadProcessId(child, out var pid);
            if (pid == explorerPid || pid == (uint)selfPid) return true;
            if (!TryGetWindowRect(child, out var rect)) return true;
            if (rect.Width <= 4 || rect.Height <= 4) return true;
            if (rect.Bottom <= tbRect.Top || rect.Top >= tbRect.Bottom) return true;
            obstacles.Add(new("tray-child", ClassOf(child), rect.Left, rect.Right));
            return true;
        }, IntPtr.Zero);
    }

    static readonly HashSet<string> IgnoredOverlayClasses = new(StringComparer.OrdinalIgnoreCase)
    {
        "Shell_TrayWnd", "Shell_SecondaryTrayWnd", "Progman", "WorkerW",
        "tooltips_class32", "SysShadow", "IME", "MSCTFIME UI", "NarratorHelperWindow",
        "EdgeUiInputTopWndClass", "EdgeUiInputWndClass"
    };

    // Windows 11에서 MSIX 패키징 앱이나 상위 Z-밴드 창(예: SpotifyTaskbarWidget)은 EnumWindows에서 누락되므로
    // FindWindowEx(IntPtr.Zero, ...) 순회와 합집합으로 수집한다. 순회 중 Z-순서 변경으로 재방문이 나면 1회 다시 돈다.
    internal static IReadOnlyList<IntPtr> EnumerateTopLevelWindows()
    {
        var fromEnum = new List<IntPtr>();
        EnumWindows((hwnd, _) =>
        {
            if (hwnd != IntPtr.Zero) fromEnum.Add(hwnd);
            return true;
        }, IntPtr.Zero);

        var fromFind = new List<IntPtr>();
        for (var attempt = 0; attempt < 2; attempt++)
        {
            var pass = new List<IntPtr>();
            var cur = IntPtr.Zero;
            var walked = new HashSet<IntPtr>();
            var hitCycle = false;
            for (var i = 0; i < 4096; i++)
            {
                cur = FindWindowEx(IntPtr.Zero, cur, null, null);
                if (cur == IntPtr.Zero) break;
                if (!walked.Add(cur)) { hitCycle = true; break; }
                pass.Add(cur);
            }
            fromFind.AddRange(pass);
            if (!hitCycle) break;
        }
        return MergeWindowHandles(fromEnum, fromFind);
    }

    internal static IReadOnlyList<IntPtr> MergeWindowHandles(IEnumerable<IntPtr> primary, IEnumerable<IntPtr> fallback)
    {
        var seen = new HashSet<IntPtr>();
        var result = new List<IntPtr>();
        foreach (var h in primary)
            if (h != IntPtr.Zero && seen.Add(h)) result.Add(h);
        foreach (var h in fallback)
            if (h != IntPtr.Zero && seen.Add(h)) result.Add(h);
        return result;
    }

    static bool CollectThirdPartyTopLevelObstacles(
        IntPtr trayHwnd,
        Rectangle tbRect,
        Rectangle monitorBounds,
        int selfPid,
        ThirdPartyObstacleTracker? tracker,
        bool isFirstProbe,
        List<TaskbarObstacle> obstacles)
    {
        GetWindowThreadProcessId(trayHwnd, out var explorerPid);
        var observed = new List<(IntPtr Handle, TaskbarObstacle Obstacle)>();
        var maxWidgetHeight = Math.Max(tbRect.Height + 36, (int)Math.Round(tbRect.Height * 1.75));
        foreach (var hwnd in EnumerateTopLevelWindows())
        {
            if (hwnd == trayHwnd || !IsWindowVisible(hwnd) || IsIconic(hwnd) || IsCloaked(hwnd)) continue;
            GetWindowThreadProcessId(hwnd, out var pid);
            // Explorer 자신의 작업 표시줄 요소는 UIA/TrayNotifyWnd로 수집하므로, 셸 일시 팝업·툴팁 오탐을 막기 위해 제외한다.
            if (pid == (uint)selfPid || (explorerPid != 0 && pid == explorerPid)) continue;
            var cls = ClassOf(hwnd);
            if (IgnoredOverlayClasses.Contains(cls)) continue;
            var ex = Native.GetWindowLongPtr(hwnd, GWL_EXSTYLE).ToInt64();
            if (!TryGetAccurateRect(hwnd, out var rect)) continue;
            if (rect.Width < 12 || rect.Height < 12) continue;
            if (rect.Height > maxWidgetHeight) continue;
            if (rect.Bottom <= tbRect.Top || rect.Top >= tbRect.Bottom) continue;
            if (rect.Right <= tbRect.Left || rect.Left >= tbRect.Right) continue;
            // 화면 전폭에 가까운 클릭 통과 오버레이(예: 화면 효과·녹화 표시줄)는 제외한다.
            if ((ex & WS_EX_TRANSPARENT) != 0 && rect.Width >= monitorBounds.Width * 0.7) continue;

            observed.Add((hwnd, new("top-widget", cls, rect.Left, rect.Right)));
        }

        if (tracker is null)
        {
            foreach (var (_, obs) in observed) obstacles.Add(obs);
            return false;
        }
        return tracker.Update(observed, isFirstProbe, Native.IsWindow, obstacles);
    }

    static bool IsCloaked(IntPtr hwnd)
        => DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, out int cloaked, sizeof(int)) == 0 && cloaked != 0;

    static bool TryGetWindowRect(IntPtr hwnd, out Rectangle rect)
    {
        if (!Native.GetWindowRect(hwnd, out var r)) { rect = Rectangle.Empty; return false; }
        rect = ToRect(r);
        return true;
    }

    internal static Rectangle? SelectAccurateRect(Rectangle? dwmRect, Rectangle? winRect)
    {
        if (dwmRect is { Width: > 0, Height: > 0 } ext)
        {
            if (winRect is not { Width: > 0, Height: > 0 } win) return ext;
            // WS_EX_LAYERED 투명 오버레이에서 DWM 확장 프레임이 실제 창 사각형과 어긋나면 GetWindowRect를 따른다.
            if (Rectangle.Intersect(ext, win) is { Width: > 0, Height: > 0 }) return ext;
            return win;
        }
        return winRect is { Width: > 0, Height: > 0 } fallback ? fallback : null;
    }

    static bool TryGetAccurateRect(IntPtr hwnd, out Rectangle rect)
    {
        Rectangle? dwm = null;
        if (DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, out Native.Rect ext, Marshal.SizeOf<Native.Rect>()) == 0)
            dwm = ToRect(ext);
        Rectangle? win = TryGetWindowRect(hwnd, out var w) ? w : null;
        if (SelectAccurateRect(dwm, win) is { } chosen) { rect = chosen; return true; }
        rect = Rectangle.Empty;
        return false;
    }

    static Rectangle ToRect(Native.Rect r) => Rectangle.FromLTRB(r.Left, r.Top, r.Right, r.Bottom);

    static string ClassOf(IntPtr hwnd)
    {
        var sb = new StringBuilder(128);
        return GetClassName(hwnd, sb, sb.Capacity) > 0 ? sb.ToString() : "";
    }
}

// 새로 나타난 타사 창은 2회 연속 관측 시 확정하고, 확정된 창이 살아 있는 채로 1회 누락되면
// 다음 확인 프로브까지 이전 구간을 유지해 순간 숨김·Z-순서 재정렬로 인한 겹침을 막는다.
sealed class ThirdPartyObstacleTracker
{
    readonly Dictionary<IntPtr, (TaskbarObstacle Obstacle, int Missed)> confirmed = [];
    readonly HashSet<IntPtr> pending = [];

    internal void Reset() { confirmed.Clear(); pending.Clear(); }

    internal bool Update(
        IReadOnlyList<(IntPtr Handle, TaskbarObstacle Obstacle)> observed,
        bool isFirstProbe,
        Func<IntPtr, bool> isWindowAlive,
        List<TaskbarObstacle> output)
    {
        var seenNow = new Dictionary<IntPtr, TaskbarObstacle>(observed.Count);
        foreach (var (h, obs) in observed)
            seenNow[h] = obs;

        var needsConfirm = false;
        var nextPending = new HashSet<IntPtr>();

        foreach (var (h, obs) in seenNow)
        {
            if (isFirstProbe || confirmed.ContainsKey(h) || pending.Contains(h))
            {
                confirmed[h] = (obs, 0);
                output.Add(obs);
            }
            else
            {
                nextPending.Add(h);
                needsConfirm = true;
            }
        }

        List<IntPtr>? toRemove = null;
        List<(IntPtr Handle, TaskbarObstacle Obstacle, int Missed)>? toHold = null;
        foreach (var kv in confirmed)
        {
            if (seenNow.ContainsKey(kv.Key)) continue;
            if (!isWindowAlive(kv.Key) || kv.Value.Missed >= 1)
                (toRemove ??= []).Add(kv.Key);
            else
            {
                (toHold ??= []).Add((kv.Key, kv.Value.Obstacle, kv.Value.Missed + 1));
                output.Add(kv.Value.Obstacle);
                needsConfirm = true;
            }
        }
        if (toHold is not null)
            foreach (var (h, obs, missed) in toHold) confirmed[h] = (obs, missed);
        if (toRemove is not null)
            foreach (var h in toRemove) confirmed.Remove(h);

        pending.Clear();
        foreach (var h in nextPending) pending.Add(h);
        return needsConfirm;
    }
}

// UIA 호출을 UI 스레드와 분리된 전용 MTA 스레드 1개에서 직렬 실행해 Explorer 교착과 UI 멈춤을 막는다.
sealed class TaskbarProbeWorker : IDisposable
{
    readonly AutoResetEvent signal = new(false);
    readonly Thread thread;
    readonly Action<TaskbarSnapshot> onSnapshot;
    readonly ThirdPartyObstacleTracker thirdPartyTracker = new();
    volatile bool disposed;
    volatile bool appBarFullscreen;
    volatile ScreenInfo currentScreen;
    int firstProbeFlag = 1;
    int resetTrackerFlag;

    internal TaskbarProbeWorker(ScreenInfo initialScreen, Action<TaskbarSnapshot> onSnapshot)
    {
        currentScreen = initialScreen;
        this.onSnapshot = onSnapshot;
        thread = new Thread(Loop) { IsBackground = true, Name = "AdeBlue-TaskbarProbe" };
        thread.SetApartmentState(ApartmentState.MTA);
        thread.Start();
    }

    internal void RequestProbe(ScreenInfo screen, bool fullscreen, bool resetCache = false)
    {
        if (disposed) return;
        currentScreen = screen;
        appBarFullscreen = fullscreen;
        if (resetCache)
        {
            Interlocked.Exchange(ref firstProbeFlag, 1);
            Interlocked.Exchange(ref resetTrackerFlag, 1);
        }
        try { signal.Set(); } catch (ObjectDisposedException) { }
    }

    void Loop()
    {
        var selfPid = Environment.ProcessId;
        while (!disposed)
        {
            signal.WaitOne(3000);
            if (disposed) break;
            try
            {
                if (Interlocked.Exchange(ref resetTrackerFlag, 0) == 1)
                    thirdPartyTracker.Reset();
                var isFirst = Volatile.Read(ref firstProbeFlag) == 1;
                var snap = TaskbarHost.Probe(currentScreen, appBarFullscreen, selfPid, thirdPartyTracker, isFirst);
                // 트레이가 아직 준비되지 않았거나 숨은 상태의 조기 반환에서는 firstProbe를 소모하지 않는다.
                if (isFirst && snap.TaskbarVisible && !snap.FullscreenActive && snap.ExplorerLayoutReliable)
                    Interlocked.CompareExchange(ref firstProbeFlag, 0, 1);
                if (!disposed) onSnapshot(snap);
                if (snap.HasPendingTransient && !disposed)
                {
                    // 새로 포착되었거나 일시 누락된 창을 400ms 뒤 한 번 더 확인한다.
                    Thread.Sleep(400);
                    if (!disposed)
                    {
                        var confirm = TaskbarHost.Probe(currentScreen, appBarFullscreen, selfPid, thirdPartyTracker, false);
                        if (!disposed) onSnapshot(confirm);
                    }
                }
            }
            catch { }
        }
    }

    public void Dispose()
    {
        disposed = true;
        try { signal.Set(); } catch { }
        try { thread.Join(500); } catch { }
        signal.Dispose();
    }
}
