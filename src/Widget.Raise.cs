using System.Diagnostics;
using System.Runtime.InteropServices;

namespace AdeBlue;

// 위젯이 있는 자리. Unfocused는 맨 위에 보이지만 Windows가 활성화를 거부해 키보드를 받지 못하는 상태다.
enum WidgetPlace { Desktop, Raised, Unfocused }

// 올리고 되돌리는 단계마다 남기는 기록. Foreground인데 TopLevel이나 Visible이 거짓이면 보이지 않는 창이 키보드를 쥔 것이다.
sealed record RaiseStep(string Step, double Ms, bool Foreground, bool TopLevel, bool Visible, int Error);

sealed partial class Widget
{
    // 더블클릭으로 올렸다가 바로 내려가지 않게, 올린 직후의 클릭은 흘려보낸다.
    const int ReclickIgnoreMs = 250;
    const int UnfocusedGraceMs = 2000;

    const int GwlStyle = -16, GwlExStyle = -20;
    const long WsPopup = 0x80000000L, WsChild = 0x40000000L, WsExToolWindow = 0x00000080L;
    static readonly IntPtr HwndTopmost = new(-1), HwndNoTopmost = new(-2);
    const uint SwpNoSize = 0x0001, SwpNoMove = 0x0002, SwpNoActivate = 0x0010, SwpFrameChanged = 0x0020, SwpShowWindow = 0x0040;
    const uint GaRoot = 2;

    // 활성화된 채로 바탕화면에 붙으면 다른 창 뒤에 숨은 위젯이 켜질 때부터 키보드를 쥔다.
    protected override bool ShowWithoutActivation => true;

    WidgetPlace place = WidgetPlace.Desktop;
    // 올리거나 되돌릴 때마다 는다. 미뤄 둔 복귀가 제 회차의 것인지 가린다.
    int raiseSequence;
    long raisedAt;
    IntPtr foregroundBeforeRaise;
    bool hiddenBeforeRaise;
    // 붙일 때 지운 WS_POPUP. 떼어 낼 때 되돌린다.
    long popupStyle;
    string? restoreReason;
    // 활성 창에서 물러난 횟수. 호버 팝업이 올라간 위젯의 포커스를 건드리지 않는지 검사가 이 수로 본다.
    int deactivations;
    readonly List<RaiseStep> raiseSteps = [];
    long stepClock;

    // 태스크바 막대의 클릭 처리 안에서 바로 부른다. 미루는 사이 다른 앱이 입력을 받으면 Windows가 활성화를 거부한다.
    void ToggleRaised()
    {
        if (place == WidgetPlace.Desktop) Raise();
        else if (Environment.TickCount64 - raisedAt >= ReclickIgnoreMs) Restore("reclick", returnForeground: true);
    }

    // 올라간 채로 바로 숨기면 전경이 옮겨 가기까지 보이지 않는 위젯이 키보드를 쥔다. 전경을 돌려주는 길로 숨긴다.
    void ToggleShown()
    {
        if (!Visible) Show();
        else if (place == WidgetPlace.Desktop) Hide();
        else { hiddenBeforeRaise = true; Restore("hidden", returnForeground: true); }
    }

    void Raise()
    {
        RememberForeground();
        hiddenBeforeRaise = !Visible;
        restoreReason = null;
        StartSteps();
        // 상태를 먼저 바꾼다. 아래 호출 도중에 배치 점검이 돌아도 위젯을 다시 붙이지 않는다.
        place = WidgetPlace.Raised;
        raiseSequence++;
        raisedAt = Environment.TickCount64;
        if (hiddenBeforeRaise) Show();
        if (!DetachDesktop())
        {
            // 붙은 채로 활성화하면 Windows는 성공이라 답하지만, 위젯은 보이지 않고 키보드만 가져간다.
            place = WidgetPlace.Desktop;
            if (hiddenBeforeRaise) Hide();
            restoreReason = "detach-failed";
            WriteRuntime();
            return;
        }
        var target = PlacementFor(WidgetScreen.Pick(monitorChoice).WorkArea, S(DesignWidth), FitPixels);
        // 최상위로 올렸다가 바로 내리면 일반 창들의 맨 위에 놓인다.
        var placed = Native.SetWindowPos(Handle, HwndTopmost, target.Left, target.Top, target.Width, target.Height, SwpNoActivate | SwpFrameChanged | SwpShowWindow);
        placed &= Native.SetWindowPos(Handle, HwndNoTopmost, 0, 0, 0, 0, SwpNoMove | SwpNoSize | SwpNoActivate);
        // '항상 위'인 창에 가렸으면 같은 층으로 올린다.
        if (!IsSeen) placed &= Native.SetWindowPos(Handle, HwndTopmost, 0, 0, 0, 0, SwpNoMove | SwpNoSize | SwpNoActivate);
        Mark("placed", placed);
        // 보이는 것을 확인한 뒤에만 활성화한다. 순서가 바뀌면 그동안 보이지 않는 위젯이 키보드를 쥔다.
        if (IsSeen) TaskbarHost.SetForegroundWindow(Handle);
        if (!IsForeground)
        {
            // 되풀이하지 않고 보이게만 둔다. 클릭하면 포커스를 얻고, 쓰지 않으면 2초 점검이 되돌린다.
            Native.SetWindowPos(Handle, HwndTopmost, 0, 0, 0, 0, SwpNoMove | SwpNoSize | SwpNoActivate);
            place = WidgetPlace.Unfocused;
        }
        Mark("raised");
        WriteRuntime();
    }

    void Restore(string reason, bool returnForeground)
    {
        restoreReason = reason;
        StartSteps();
        // 전경을 돌려주는 순간에도 Deactivate가 온다. 회차를 먼저 넘겨 그 요청이 다음 올리기를 되돌리지 않게 한다.
        raiseSequence++;
        if (scrollDragging) { scrollDragging = false; Capture = false; }
        // 전경을 쥔 채로 붙이면 보이지 않는 위젯에 키보드가 남는다. 돌려주지 못했으면 올라간 채로 둔다.
        if (returnForeground && IsForeground)
        {
            var given = TaskbarHost.ReturnForeground(Handle, foregroundBeforeRaise, taskbarBar?.LastOtherForeground ?? IntPtr.Zero);
            taskbarBar?.NoteForeground(given);
        }
        if (IsForeground)
        {
            restoreReason = reason + ": foreground-kept";
            Mark("foreground-kept");
            WriteRuntime();
            return;
        }
        Mark("released");
        place = WidgetPlace.Desktop;
        if (hiddenBeforeRaise) Hide();
        Native.SetWindowPos(Handle, HwndNoTopmost, 0, 0, 0, 0, SwpNoMove | SwpNoSize | SwpNoActivate);
        AttachDesktop();
        Mark("attached", attached);
        WriteRuntime();
    }

    // 되돌릴 때 전경을 돌려줄 창.
    void RememberForeground()
    {
        foregroundBeforeRaise = TaskbarHost.GetForegroundWindow();
        if (taskbarBar is not null) foregroundBeforeRaise = taskbarBar.UsedWindow(foregroundBeforeRaise);
    }

    bool DetachDesktop()
    {
        // 최상위 창이 되기 전에 도구 창으로 바꿔야 작업 표시줄 단추와 Alt+Tab에 잠깐이라도 나타나지 않는다.
        SetToolWindow(true);
        if (attached)
        {
            Native.SetParent(Handle, IntPtr.Zero);
            var error = Marshal.GetLastWin32Error();
            if (!IsTopLevel)
            {
                SetToolWindow(false);
                Mark("detach-failed", error: error);
                return false;
            }
            var style = Native.GetWindowLongPtr(Handle, GwlStyle).ToInt64();
            Native.SetWindowLongPtr(Handle, GwlStyle, new IntPtr((style & ~WsChild) | popupStyle));
            // 붙일 때 Windows가 묶은 Explorer와의 입력 큐는 떼어도 풀리지 않고, 붙일 때마다 하나씩 쌓인다.
            Native.AttachThreadInput(TaskbarHost.GetWindowThreadProcessId(Handle, out _), TaskbarHost.GetWindowThreadProcessId(attachedHost, out _), false);
            attached = false;
            attachedHost = IntPtr.Zero;
        }
        Mark("detached");
        return true;
    }

    // 2초 점검에서 부른다. 포커스 없이 올라온 채 쓰지 않는 위젯을 되돌린다.
    void CheckRaised()
    {
        if (place == WidgetPlace.Desktop || IsForeground) return;
        if (place == WidgetPlace.Unfocused && (Environment.TickCount64 - raisedAt < UnfocusedGraceMs || new Rectangle(PointToScreen(Point.Empty), Size).Contains(Cursor.Position))) return;
        Restore("check", returnForeground: false);
    }

    protected override void OnActivated(EventArgs e)
    {
        base.OnActivated(e);
        if (place == WidgetPlace.Desktop) return;
        // WinForms는 창을 활성화할 때 첫 버튼에 포커스를 준다. 그대로 두면 Enter가 '작업 시작'을 누른다.
        ActiveControl = null;
    }

    // 포커스 없이 올라와 있던 위젯이 클릭으로 전경이 되었다. 최상위 고정은 되돌릴 때 푼다. 지금 풀면 '항상 위'인 창 뒤로 숨을 수 있다.
    void TakeFocus()
    {
        if (place != WidgetPlace.Unfocused || !IsForeground) return;
        place = WidgetPlace.Raised;
        // 거부된 사이 다른 앱을 썼으면 그 앱이 돌아갈 곳이다.
        if (taskbarBar is not null && taskbarBar.LastOtherForeground != IntPtr.Zero) foregroundBeforeRaise = taskbarBar.LastOtherForeground;
        WriteRuntime();
    }

    protected override void OnDeactivate(EventArgs e)
    {
        base.OnDeactivate(e);
        deactivations++;
        if (place == WidgetPlace.Desktop || IsDisposed || !IsHandleCreated) return;
        // 활성화가 아직 옮겨 가는 중이라 여기서 바로 붙이지 않는다.
        var sequence = raiseSequence;
        try
        {
            BeginInvoke(() =>
            {
                // Windows가 활성화를 거부해도 Deactivate는 온다. 포커스를 가졌던 회차만 되돌리고, 거부된 회차는 2초 점검에 맡긴다.
                if (sequence == raiseSequence && place == WidgetPlace.Raised && !IsForeground) Restore("focus-lost", returnForeground: false);
            });
        }
        catch (InvalidOperationException) { }
    }

    bool IsForeground => TaskbarHost.GetForegroundWindow() == Handle;
    bool IsTopLevel => Native.GetAncestor(Handle, GaRoot) == Handle;
    // 위젯의 한가운데에 있는 창이 위젯인지.
    bool IsSeen
    {
        get
        {
            Native.GetWindowRect(Handle, out var r);
            var at = Native.WindowFromPoint(new Native.Point { X = (r.Left + r.Right) / 2, Y = (r.Top + r.Bottom) / 2 });
            return at == Handle || Native.IsChild(Handle, at);
        }
    }

    void SetToolWindow(bool on)
    {
        var style = Native.GetWindowLongPtr(Handle, GwlExStyle).ToInt64();
        Native.SetWindowLongPtr(Handle, GwlExStyle, new IntPtr(on ? style | WsExToolWindow : style & ~WsExToolWindow));
    }

    void StartSteps()
    {
        raiseSteps.Clear();
        stepClock = Stopwatch.GetTimestamp();
    }

    void Mark(string step, bool ok = true, int error = 0)
    {
        if (!ok && error == 0) error = Marshal.GetLastWin32Error();
        raiseSteps.Add(new(step, Math.Round(Stopwatch.GetElapsedTime(stepClock).TotalMilliseconds, 1), IsForeground, IsTopLevel, IsSeen, error));
    }

    object RaiseStatus() => new
    {
        state = place.ToString().ToLowerInvariant(),
        sequence = raiseSequence,
        restoreReason,
        deactivations,
        steps = raiseSteps
    };
}
