using System.Diagnostics;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Windows.Automation;

namespace AdeBlue;

// 실제 위젯을 임시 폴더에 따로 띄우고 마우스와 키보드를 넣어, 태스크바 클릭으로 올리고 되돌리는 동작과 호버 팝업을 잰다(RFC의 F1~F7).
// 입력은 위젯과 다른 프로세스인 이 검사가 넣는다. 위젯이 제 입력을 넣으면 활성화 권한이 따라와 늘 통과한다.
// 창이 뜨고 마우스와 포커스가 움직인다. 화면이 잠겼거나 사용자가 쓰는 중이면 통과가 아니라 '실행 안 함'(종료 코드 3)이다.
static class WidgetRaiseTest
{
    const int LimitMs = 200, MaxHandleGrowth = 5, NotRun = 3;

    sealed class Interrupted(string message) : Exception(message);

    [StructLayout(LayoutKind.Sequential)] struct MouseInput { public int X, Y; public uint Data, Flags, Time; public IntPtr Extra; }
    [StructLayout(LayoutKind.Sequential)] struct KeyInput { public ushort Key, Scan; public uint Flags, Time; public IntPtr Extra; }
    [StructLayout(LayoutKind.Explicit)] struct InputUnion { [FieldOffset(0)] public MouseInput Mouse; [FieldOffset(0)] public KeyInput Key; }
    [StructLayout(LayoutKind.Sequential)] struct Input { public uint Type; public InputUnion Data; }
    [StructLayout(LayoutKind.Sequential)] struct GuiThreadInfo { public int Size, Flags; public IntPtr Active, Focus, Capture, MenuOwner, MoveSize, Caret; public Native.Rect CaretRect; }
    [StructLayout(LayoutKind.Sequential)] struct LastInput { public uint Size, Tick; }
    delegate bool EnumProc(IntPtr window, IntPtr state);
    delegate IntPtr HookProc(int code, IntPtr message, IntPtr data);

    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, Input[] inputs, int size);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out Native.Point point);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GuiThreadInfo info);
    [DllImport("user32.dll")] static extern int GetGuiResources(IntPtr process, uint kind);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window, uint message, IntPtr w, IntPtr l);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr w, StringBuilder text);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr window, int command);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback, IntPtr state);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumProc callback, IntPtr state);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder text, int size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInput info);
    [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int kind, HookProc callback, IntPtr module, uint thread);
    [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hook);
    [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr message, IntPtr data);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string? name);
    [StructLayout(LayoutKind.Sequential)] struct ThumbnailLook { public uint Flags; public Native.Rect Target, Source; public byte Opacity; public int Visible, ClientOnly; }
    [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);
    [DllImport("dwmapi.dll")] static extern int DwmRegisterThumbnail(IntPtr target, IntPtr source, out IntPtr thumbnail);
    [DllImport("dwmapi.dll")] static extern int DwmUpdateThumbnailProperties(IntPtr thumbnail, ref ThumbnailLook look);
    [DllImport("dwmapi.dll")] static extern int DwmUnregisterThumbnail(IntPtr thumbnail);
    [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint period);
    [DllImport("winmm.dll")] static extern uint timeEndPeriod(uint period);

    static string ClassOf(IntPtr window) { var text = new StringBuilder(200); GetClassName(window, text, 200); return text.ToString(); }
    static string TextOf(IntPtr window) { var text = new StringBuilder(200); SendMessage(window, 0x000D, 200, text); return text.ToString(); }
    static bool Within(IntPtr parent, IntPtr window) => window == parent || (window != IntPtr.Zero && Native.IsChild(parent, window));
    static IntPtr At(Point p) => Native.WindowFromPoint(new Native.Point { X = p.X, Y = p.Y });
    static bool Topmost(IntPtr window) => (Native.GetWindowLongPtr(window, -20).ToInt64() & 8) != 0;
    static Point Center(Rectangle r) => new(r.Left + r.Width / 2, r.Top + r.Height / 2);
    static Rectangle RectOf(IntPtr window) { Native.GetWindowRect(window, out var r); return Rectangle.FromLTRB(r.Left, r.Top, r.Right, r.Bottom); }
    // 창에 메시지를 보내지 않고 제목을 읽는다. 되풀이해 물어도 위젯의 타이머를 늦추지 않는다.
    static string TitleOf(IntPtr window) { var text = new StringBuilder(200); GetWindowText(window, text, 200); return text.ToString(); }
    static Bitmap Capture(Rectangle area) { var image = new Bitmap(area.Width, area.Height, PixelFormat.Format32bppRgb); using var g = Graphics.FromImage(image); g.CopyFromScreen(area.Location, Point.Empty, area.Size); return image; }
    static int[] PixelsOf(Bitmap image, Rectangle part)
    {
        var bits = image.LockBits(part, ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb); var all = new int[part.Width * part.Height];
        for (var y = 0; y < part.Height; y++) Marshal.Copy(bits.Scan0 + y * bits.Stride, all, y * part.Width, part.Width);
        image.UnlockBits(bits); return all;
    }
    static int[] PixelsAt(Rectangle area) { using var image = Capture(area); return PixelsOf(image, new(Point.Empty, area.Size)); }
    static double Same(int[] a, int[] b) => a.Zip(b).Count(p => ((p.First ^ p.Second) & 0xF8F8F8) == 0) / (double)a.Length;

    // 검사가 누르는 '다른 앱'. 단색 창이라 위젯이 덮고 걷히는 화면을 픽셀로 가릴 수 있다.
    sealed class OtherApp : IDisposable
    {
        internal static readonly Color Fill = Color.FromArgb(70, 130, 180);
        internal IntPtr Handle;
        internal int Keys, UserInputs;
        readonly Thread thread;
        Form? form;
        HookProc? hook;

        // 작업 표시줄에 끼어드는 다른 위젯처럼 포커스를 가져가지 않는 창.
        sealed class Overlay : Form
        {
            protected override bool ShowWithoutActivation => true;
            protected override CreateParams CreateParams { get { var cp = base.CreateParams; cp.ExStyle |= 0x08000088; return cp; } }
        }

        internal OtherApp(Rectangle bounds, bool watchUser, bool overlay = false)
        {
            using var ready = new ManualResetEventSlim();
            thread = new Thread(() =>
            {
                form = overlay ? new Overlay() : new Form();
                (form.Text, form.StartPosition, form.BackColor, form.KeyPreview, form.FormBorderStyle, form.MaximizeBox, form.ShowInTaskbar, form.AutoScaleMode, form.Bounds) = ("ADE Blue 검사용 창", FormStartPosition.Manual, Fill, true, overlay ? FormBorderStyle.None : FormBorderStyle.FixedSingle, false, !overlay, AutoScaleMode.None, bounds);
                form.KeyDown += (_, _) => Interlocked.Increment(ref Keys);
                form.Shown += (_, _) => { Handle = form.Handle; ready.Set(); };
                // 이 창이 열리는 애니메이션이 위젯을 찍은 화면에 섞이지 않게 끈다.
                var still = 1; DwmSetWindowAttribute(form.Handle, 3, ref still, sizeof(int));
                var hooks = new List<IntPtr>();
                if (watchUser)
                {
                    // 사용자가 실제로 누른 입력만 센다. 무엇을 눌렀는지는 보지 않는다.
                    hook = (code, message, data) =>
                    {
                        if (code >= 0 && (int)message != 0x0200)
                        {
                            var keyboard = (int)message is >= 0x0100 and <= 0x0109;
                            if ((Marshal.ReadInt32(data, keyboard ? 8 : 12) & (keyboard ? 0x10 : 0x01)) == 0) Interlocked.Increment(ref UserInputs);
                        }
                        return CallNextHookEx(IntPtr.Zero, code, message, data);
                    };
                    foreach (var kind in new[] { 13, 14 }) hooks.Add(SetWindowsHookEx(kind, hook, GetModuleHandle(null), 0));
                }
                Application.Run(form);
                foreach (var h in hooks) UnhookWindowsHookEx(h);
            }) { IsBackground = true };
            thread.SetApartmentState(ApartmentState.STA);
            thread.Start();
            if (!ready.Wait(5000)) throw new Exception("검사용 창이 뜨지 않음");
        }
        public void Dispose()
        {
            try { form?.BeginInvoke(form.Close); } catch (InvalidOperationException) { }
            thread.Join(2000);
        }
    }

    // 전경이 바뀌었다는 Windows의 알림을 모두 센다. 표본과 표본 사이에 스쳐 간 변경도 놓치지 않는다.
    sealed class ForegroundEvents
    {
        readonly List<IntPtr> all = [];
        readonly TaskbarHost.WinEventDelegate heard;
        internal ForegroundEvents()
        {
            heard = (_, _, window, _, _, _, _) => { lock (all) all.Add(window); };
            using var ready = new ManualResetEventSlim();
            new Thread(() => { TaskbarHost.SetWinEventHook(TaskbarHost.EVENT_SYSTEM_FOREGROUND, TaskbarHost.EVENT_SYSTEM_FOREGROUND, IntPtr.Zero, heard, 0, 0, TaskbarHost.WINEVENT_OUTOFCONTEXT); ready.Set(); Application.Run(); }) { IsBackground = true }.Start();
            ready.Wait(5000);
        }
        internal IntPtr[] Take() { lock (all) { var taken = all.ToArray(); all.Clear(); return taken; } }
    }

    // 전경, 키보드 포커스, 최상위 여부, 한가운데에 보이는지를 1ms보다 촘촘히 읽어 바뀔 때마다 적는다.
    sealed class Watcher : IDisposable
    {
        readonly IntPtr widget;
        readonly Point center;
        readonly Func<IntPtr, string> name;
        readonly Stopwatch clock;
        readonly Thread thread;
        volatile bool stop;
        internal readonly List<string> Lines = [];
        internal long Samples;
        internal int Changes { get { lock (Lines) return Lines.Count; } }
        // 전경인데 보이지 않는 표본과, 키보드 포커스를 쥐었는데 보이지 않는 표본.
        internal long HiddenForeground, HiddenKeyboard;
        // 앞에 나온 우리 관제 창이 아직 올라가 있는 위젯을 덮었고 키보드만 넘어오지 않은 순간. 둘은 같은 스레드라 그동안 키가 배달되지 않는다(swap 단계가 확인한다).
        // 실패와 따로 세되, 그 단계 밖에서 나오거나 길어지면 실패다.
        internal long Handover; internal double LongestHandover;
        // 검사가 위젯을 일부러 떼어 상황을 만드는 동안에는 적기만 하고 세지 않는다.
        internal volatile bool Paused;

        internal Watcher(IntPtr widget, Point center, Func<IntPtr, string> name, Stopwatch clock)
        {
            (this.widget, this.center, this.name, this.clock) = (widget, center, name, clock);
            thread = new Thread(Loop) { IsBackground = true, Priority = ThreadPriority.AboveNormal };
            thread.Start();
        }
        static (IntPtr Foreground, IntPtr Focus) Holder()
        {
            var info = new GuiThreadInfo { Size = Marshal.SizeOf<GuiThreadInfo>() };
            return (TaskbarHost.GetForegroundWindow(), GetGUIThreadInfo(0, ref info) ? info.Focus : IntPtr.Zero);
        }
        void Loop()
        {
            var last = ""; var clear = Stopwatch.GetTimestamp(); var thread = TaskbarHost.GetWindowThreadProcessId(widget, out _);
            while (!stop)
            {
                // 앞뒤로 같은 값을 읽은 표본만 센다. 바뀌는 도중에 걸쳐 읽은 것을 실패로 세지 않기 위해서다.
                var before = Holder();
                var top = Native.GetAncestor(widget, 2) == widget;
                var at = At(center); var seen = Within(widget, at);
                if (before == Holder())
                {
                    Samples++;
                    var foreground = before.Foreground == widget;
                    var keyboard = Within(widget, before.Focus);
                    if (!Paused && foreground && !(top && seen)) HiddenForeground++;
                    var handover = !Paused && keyboard && !seen && !foreground && top && before.Foreground == Native.GetAncestor(at, 2) && TaskbarHost.GetWindowThreadProcessId(before.Foreground, out _) == thread;
                    // 길이는 마지막으로 멀쩡했던 표본부터 잰다. 한 표본에만 걸려도 0이 되지 않는다.
                    if (!handover) clear = Stopwatch.GetTimestamp();
                    else { Handover++; LongestHandover = Math.Max(LongestHandover, Stopwatch.GetElapsedTime(clear).TotalMilliseconds); }
                    if (!Paused && keyboard && !seen && !handover) HiddenKeyboard++;
                    var state = $"전경={name(before.Foreground)} 키보드={name(before.Focus)} 최상위={(top ? 1 : 0)} 보임={(seen ? 1 : 0)}{(handover ? "  <- 덮은 창이 키보드를 넘겨받는 중" : foreground && !(top && seen) || keyboard && !seen ? "  <- 보이지 않는 창이 쥠" : "")}";
                    if (state != last) { last = state; lock (Lines) Lines.Add($"{clock.Elapsed.TotalMilliseconds,10:0.0}ms  {state}"); }
                }
                Thread.Sleep(0);
                Thread.SpinWait(2000);
            }
        }
        public void Dispose() { stop = true; thread.Join(1000); }
    }

    internal static int Run(string root, string[] args)
    {
        string? Option(string name) { var i = Array.IndexOf(args, name); return i >= 0 && i + 1 < args.Length ? args[i + 1] : null; }
        var rounds = int.Parse(Option("--rounds") ?? "50");
        var only = Option("--only")?.Split(',');
        if (WaitForQuietDesk() is { } busy) { Console.WriteLine("실행 안 함: " + busy); return NotRun; }

        var qa = Path.Combine(root, "qa"); Directory.CreateDirectory(qa);
        var fixture = Path.Combine(Path.GetTempPath(), "adeblue-raise-test-" + Guid.NewGuid().ToString("N"));
        var log = new StringBuilder(); var checks = new List<string>(); var problems = new List<string>();
        var clock = Stopwatch.StartNew();
        void Say(string line) { log.AppendLine($"{clock.Elapsed.TotalMilliseconds,10:0.0}ms  {line}"); }
        void Check(bool ok, string message) { (ok ? checks : problems).Add(message); Say((ok ? "통과 " : "실패 ") + message); }
        bool Wants(string phase) => only is null || only.Contains(phase);

        var before = TaskbarHost.GetForegroundWindow(); GetCursorPos(out var cursor);
        Process process = null!; OtherApp? other = null; Watcher? watcher = null;
        timeBeginPeriod(1);
        try
        {
            var data = Install(root, fixture);
            foreach (var name in new[] { "ADE_PORT", "ADE_RUNTIME_DIR", "ADE_SETTINGS_DIR" }) Environment.SetEnvironmentVariable(name, null);
            // 셸을 거쳐 띄운다. 탐색기나 Start-Process로 켤 때처럼 새 프로세스가 전경이 될 권한을 받아, 켜질 때 전경을 가져가는지 볼 수 있다.
            var start = new ProcessStartInfo(Path.Combine(fixture, "app", "AdeBlue.exe")) { UseShellExecute = true };
            start.ArgumentList.Add("--data-directory"); start.ArgumentList.Add(data);
            var operating = Process.GetProcessesByName("AdeBlue").Select(p => p.Id).Where(id => id != Environment.ProcessId).ToHashSet();
            var runtime = Path.Combine(data, "runtime.json");
            JsonElement? Status() { try { return JsonDocument.Parse(Program.ReadShared(runtime)).RootElement.Clone(); } catch (Exception e) when (e is IOException or JsonException) { return null; } }
            // 위젯이 쓰는 도중이면 읽히지 않으므로 읽힐 때까지 되풀이한다.
            JsonElement Current() { JsonElement? found = null; Until(() => (found = Status()) is not null, 2000); return found ?? throw new Exception("runtime.json을 읽지 못함"); }
            Rectangle Box(JsonElement b) => Rectangle.FromLTRB(b.GetProperty("left").GetInt32(), b.GetProperty("top").GetInt32(), b.GetProperty("right").GetInt32(), b.GetProperty("bottom").GetInt32());
            // 활성화된 채로 바탕화면에 붙으면 켜질 때부터 숨은 위젯이 키보드를 쥔다. 사용량을 설정하지 않아 막대가 없는 설치에서만 그랬다.
            if (Wants("start"))
            {
                Configure(fixture, usage: false); process = Process.Start(start)!;
                if (Until(() => Status() is { } s && s.GetProperty("desktopAttached").GetBoolean(), 15000) < 0) throw new Exception("막대 없는 위젯이 바탕화면에 붙기까지 15초를 넘김");
                Thread.Sleep(500); var alone = new IntPtr(Current().GetProperty("window").GetInt64());
                var info = new GuiThreadInfo { Size = Marshal.SizeOf<GuiThreadInfo>() }; GetGUIThreadInfo(0, ref info);
                Check(TaskbarHost.GetForegroundWindow() != alone && !Within(alone, info.Focus), "막대 없는 위젯이 켜질 때 쓰던 앱에서 전경과 키보드를 가져가지 않는다");
                PostMessage(alone, 0x0010, 0, 0); if (!process.WaitForExit(5000)) process.Kill(entireProcessTree: true);
                File.Delete(runtime); if (Native.IsWindow(before)) TaskbarHost.SetForegroundWindow(before);
            }
            IntPtr widget = default, bar = default, desktop = default;
            Rectangle Launch()
            {
                process = Process.Start(start)!;
                if (Until(() => Status() is { } s && s.GetProperty("desktopAttached").GetBoolean() && s.GetProperty("taskbar").ValueKind == JsonValueKind.Object && s.GetProperty("taskbar").GetProperty("visible").GetBoolean(), 15000) < 0)
                    throw new Exception("위젯이 바탕화면에 붙거나 막대가 보이기까지 15초를 넘김");
                Thread.Sleep(700);
                var ready = Current();
                widget = new IntPtr(ready.GetProperty("window").GetInt64()); desktop = Native.GetAncestor(widget, 1);
                bar = WindowsOf(process.Id).FirstOrDefault(w => TextOf(w) == "ADE Blue 사용량");
                Say($"위젯 0x{widget:X} 부모={ClassOf(desktop)} 자리={RectOf(widget)}, 막대 0x{bar:X}");
                return Box(ready.GetProperty("screenBounds"));
            }
            Configure(fixture, usage: true); var home = Launch(); var center = Center(home);

            other = new(new Rectangle(home.Left - 500, home.Top + 150, 500 + home.Width - 30, Math.Min(1000, home.Height - 200)), watchUser: true);
            var otherAt = new Point(home.Left - 250, home.Top + 400);
            // 진짜 클릭으로 전경을 준다. 누를 때까지만 최상위로 두고, 그 뒤에는 위젯이 덮을 수 있게 일반 창으로 내린다.
            // 이 검사를 숨김으로 실행하면 Windows가 첫 창을 숨긴 채 열므로 보이게 하는 표시(0x40)를 함께 준다.
            Native.SetWindowPos(other.Handle, new IntPtr(-1), 0, 0, 0, 0, 0x0053);

            void Guard() { if (other.UserInputs > 0) throw new Interrupted("검사 도중 사용자의 클릭이나 키 입력이 들어옴"); }
            string Name(IntPtr w)
            {
                if (w == IntPtr.Zero) return "없음";
                if (Within(widget, w)) return "위젯";
                if (Within(other.Handle, w)) return "다른앱";
                if (Within(bar, w)) return "막대";
                TaskbarHost.GetWindowThreadProcessId(w, out var pid);
                return pid == process.Id ? $"위젯의 다른 창({ClassOf(w)})" : operating.Contains((int)pid) ? "운영 위젯의 창" : ClassOf(w);
            }
            bool Up() => TaskbarHost.GetForegroundWindow() == widget && Native.GetAncestor(widget, 2) == widget && Within(widget, At(center));
            bool Down() => Native.GetAncestor(widget, 1) == desktop && ClassOf(desktop) == "SHELLDLL_DefView" && TaskbarHost.GetForegroundWindow() != widget;
            void ClickAt(Point p, IntPtr target, bool right = false, int times = 1)
            {
                Guard();
                if (!Within(target, At(p))) throw new Exception($"누를 자리 {p}에 대상이 아니라 {Name(At(p))}이(가) 있음");
                Send(Mouse(p, right, times));
            }
            // 막대는 작업 표시줄이 바뀌면 자리를 옮기므로 누를 때마다 읽는다.
            Point BarAt() => Center(RectOf(bar));
            // 위젯의 빈 곳. 여기서 메뉴를 열면 위젯 한가운데를 가리지 않는다.
            var blank = new Point(home.Left + 8, center.Y + 150);
            double Raise() { ClickAt(BarAt(), bar); return Until(Up, 1000); }
            double BackTo(OtherApp app) => Until(() => Down() && TaskbarHost.GetForegroundWindow() == app.Handle, 1000);
            void UseOther() { ClickAt(otherAt, other.Handle); Until(() => TaskbarHost.GetForegroundWindow() == other.Handle, 1000); }
            IntPtr FocusOf(uint thread) { var info = new GuiThreadInfo { Size = Marshal.SizeOf<GuiThreadInfo>() }; return GetGUIThreadInfo(thread, ref info) ? info.Focus : IntPtr.Zero; }
            // 눌린 키를 '다른 앱'이 실제로 받는지. 전경 값만으로는 키보드가 어디로 가는지 알 수 없다.
            bool KeyReaches(OtherApp app) { var had = app.Keys; Send(Key(0x7C)); return Until(() => app.Keys > had, 300) >= 0; }
            bool KeyReachesOther() => KeyReaches(other);
            JsonElement? RaiseState(string state) { JsonElement? found = null; Until(() => { if (Status() is { } s && s.GetProperty("raise") is var r && r.GetProperty("state").GetString() == state) { found = r; return true; } return false; }, 1000); return found; }
            string StepsOf(JsonElement? raise) => raise is null ? "기록 없음" : (raise.Value.GetProperty("restoreReason").GetString() is { } reason ? reason + " " : "") + string.Join(" ", raise.Value.GetProperty("steps").EnumerateArray().Select(s => $"{s.GetProperty("step").GetString()}@{s.GetProperty("ms").GetDouble():0.0}[{(s.GetProperty("foreground").GetBoolean() ? 1 : 0)}{(s.GetProperty("topLevel").GetBoolean() ? 1 : 0)}{(s.GetProperty("visible").GetBoolean() ? 1 : 0)}{(s.GetProperty("error").GetInt32() is not 0 and var e ? " 오류" + e : "")}]"));
            var steps = 0; var badSteps = new List<string>(); var win32Errors = new List<string>();
            void Collect(JsonElement? raise)
            {
                if (raise is null) { badSteps.Add("runtime.json에 단계 기록이 없음"); return; }
                foreach (var s in raise.Value.GetProperty("steps").EnumerateArray())
                {
                    steps++;
                    if (s.GetProperty("foreground").GetBoolean() && !(s.GetProperty("topLevel").GetBoolean() && s.GetProperty("visible").GetBoolean())) badSteps.Add(s.GetRawText());
                    if (s.GetProperty("error").GetInt32() != 0) win32Errors.Add(s.GetRawText());
                }
            }

            bool PickMenu(string name)
            {
                AutomationElement? item = null;
                Until(() => (item = WindowsOf(process.Id).Where(w => w != widget && w != bar).Select(w => FindItem(w, name)).FirstOrDefault(e => e is not null)) is not null, 1500);
                if (item is null) return false;
                var r = item.Current.BoundingRectangle; Guard(); Send(Mouse(new Point((int)(r.X + r.Width / 2), (int)(r.Y + r.Height / 2)), false, 1));
                return true;
            }

            // 진짜 입력이 아닌 메시지만 막대에 보낸다.
            void PostToBar() { var r = RectOf(bar); var at = new IntPtr((r.Height / 2 << 16) | (r.Width / 2)); PostMessage(bar, 0x0201, 1, at); PostMessage(bar, 0x0202, 0, at); }

            bool OpenBarMenu() { var known = WindowsOf(process.Id).ToHashSet(); ClickAt(BarAt(), bar, right: true); return Until(() => WindowsOf(process.Id).Any(w => !known.Contains(w)), 1000) >= 0; }
            bool ToggleShown() { var was = TaskbarHost.IsWindowVisible(widget); var ok = OpenBarMenu() && PickMenu("위젯 보이기 / 숨기기") && Until(() => TaskbarHost.IsWindowVisible(widget) != was, 1000) >= 0; UseOther(); return ok; }

            ClickAt(otherAt, other.Handle);
            if (Until(() => TaskbarHost.GetForegroundWindow() == other.Handle, 1000) < 0) throw new Exception("검사용 창이 전경이 되지 않음");
            if (!KeyReachesOther()) throw new Exception("검사용 창이 키를 받지 않음");
            // 활성화되는 도중에 고정을 풀면 풀리지 않을 때가 있어 확인하며 푼다.
            bool Pin(IntPtr window, bool on) => Until(() => { Native.SetWindowPos(window, new IntPtr(on ? -1 : -2), 0, 0, 0, 0, 0x0013); Thread.Sleep(30); return Topmost(window) == on; }, 2000) >= 0;
            if (!Pin(other.Handle, false)) throw new Exception("검사용 창의 '항상 위'를 풀지 못함");
            // 위젯의 시작 버튼 글자. 카드를 고르면 '새 콘솔 시작'으로 바뀐다.
            string Button() { var text = ""; EnumChildWindows(widget, (w, _) => { var t = TextOf(w); if (t.Length > 0) text = t; return true; }, IntPtr.Zero); return text; }
            void MoveTo(Point p) { Guard(); Send([MouseAt(p, 0)]); }
            // 막대의 상세 팝업. 창이 있는 것만으로는 부족해, 한가운데를 누르면 그 팝업에 닿는지까지 본다.
            IntPtr Detail() => WindowsOf(process.Id).FirstOrDefault(w => TitleOf(w) == "ADE Blue 사용량 상세" && Within(w, At(Center(RectOf(w)))));
            IntPtr popup = default;
            double Hover() { MoveTo(BarAt()); return Until(() => (popup = Detail()) != IntPtr.Zero, 1500); }
            double Gone(int limitMs) => Until(() => !TaskbarHost.IsWindowVisible(popup), limitMs);
            bool Held(IntPtr window) => TaskbarHost.GetForegroundWindow() == window;
            watcher = new(widget, center, Name, clock);

            // F1, F3, F4, F7: 세 가지 방법으로 되돌리며 왕복한다.
            if (Wants("rounds"))
            {
                var raises = new List<double>(); var restores = new Dictionary<string, List<double>> { ["Esc"] = [], ["재클릭"] = [], ["다른 앱 클릭"] = [] };
                var wrong = new List<string>(); (int Gdi, int User) first = default;
                for (var i = 0; i < rounds; i++)
                {
                    var kind = restores.Keys.ElementAt(i % 3);
                    var up = Raise(); raises.Add(up);
                    var raised = up < 0 ? null : RaiseState("raised"); Collect(raised);
                    if (up is < 0 or > LimitMs) wrong.Add($"{i + 1}회 올리기 {up:0.0}ms");
                    // 올린 직후의 재클릭은 위젯이 흘려보내므로 그보다 오래 둔다.
                    Thread.Sleep(320);
                    if (!Up()) wrong.Add($"{i + 1}회 올라간 채로 있지 않음(전경 {Name(TaskbarHost.GetForegroundWindow())})");
                    Guard();
                    if (kind == "Esc") Send(Key(0x1B)); else if (kind == "재클릭") ClickAt(BarAt(), bar); else ClickAt(otherAt, other.Handle);
                    var down = Until(() => Down() && TaskbarHost.GetForegroundWindow() == other.Handle, 1000); restores[kind].Add(down);
                    if (down is < 0 or > LimitMs) wrong.Add($"{i + 1}회 {kind} 복귀 {down:0.0}ms(전경 {Name(TaskbarHost.GetForegroundWindow())}, 붙음 {Native.GetAncestor(widget, 1) == desktop})");
                    if (!KeyReachesOther()) wrong.Add($"{i + 1}회 {kind} 복귀 뒤 키가 다른 앱에 닿지 않음");
                    var restored = RaiseState("desktop"); Collect(restored);
                    if (Status() is { } s && s.GetProperty("window").GetInt64() != widget.ToInt64()) wrong.Add($"{i + 1}회 창 핸들이 바뀜");
                    Say($"왕복 {i + 1,2} {kind}: 올리기 {up:0.0}ms {StepsOf(raised)} | 되돌리기 {down:0.0}ms {StepsOf(restored)}");
                    // 글꼴, 툴팁처럼 처음 한 번 만드는 것을 뺀 뒤부터 센다.
                    if (i == 0) first = (GetGuiResources(process.Handle, 0), GetGuiResources(process.Handle, 1));
                }
                (int Gdi, int User) last = (GetGuiResources(process.Handle, 0), GetGuiResources(process.Handle, 1));
                string Spread(List<double> v) => v.Count == 0 ? "-" : $"중앙값 {v.Order().ElementAt(v.Count / 2):0.0}ms, 최대 {v.Max():0.0}ms";
                Check(!wrong.Any(w => w.Contains("올리기") || w.Contains("올라간")), $"F1 클릭 뒤 {LimitMs}ms 안에 전경·최상위·한가운데 보임이 모두 참 ({raises.Count}회, {Spread(raises)}) {string.Join(" / ", wrong.Take(3))}");
                Check(!wrong.Any(w => w.Contains("다른 앱 클릭")), $"F3 다른 앱을 누르면 바탕화면으로 돌아가고 누른 앱이 전경이며 키를 받는다 ({restores["다른 앱 클릭"].Count}회, {Spread(restores["다른 앱 클릭"])}) {string.Join(" / ", wrong.Where(w => w.Contains("다른 앱 클릭")).Take(3))}");
                Check(!wrong.Any(w => w.Contains("Esc") || w.Contains("재클릭")), $"F4 Esc와 재클릭으로 돌아가면 올리기 직전의 창이 전경이고 키를 받는다 (Esc {restores["Esc"].Count}회 {Spread(restores["Esc"])}, 재클릭 {restores["재클릭"].Count}회 {Spread(restores["재클릭"])}) {string.Join(" / ", wrong.Where(w => w.Contains("Esc") || w.Contains("재클릭")).Take(3))}");
                Check(!wrong.Any(w => w.Contains("핸들")) && last.Gdi - first.Gdi <= MaxHandleGrowth && last.User - first.User <= MaxHandleGrowth, $"F7 {rounds}회 왕복 뒤 창 핸들이 같고 GDI {first.Gdi}→{last.Gdi}, USER {first.User}→{last.User}");
            }

            // F2: 2초 점검 세 번과 파일 갱신을 거친다.
            if (Wants("stay"))
            {
                var up = Raise(); var at = Stopwatch.StartNew(); var lost = new List<string>();
                var hashes = (Todo: Current().GetProperty("snapshotHash").GetString(), Usage: Current().GetProperty("usageHash").GetString());
                var wroteUsage = false; var wroteTodo = false;
                while (at.ElapsedMilliseconds < 6500)
                {
                    if (!Up()) { lost.Add($"{at.ElapsedMilliseconds}ms 전경 {Name(TaskbarHost.GetForegroundWindow())}, 최상위 {Native.GetAncestor(widget, 2) == widget}, 보임 {Within(widget, At(center))}"); if (lost.Count > 3) break; }
                    if (!wroteUsage && at.ElapsedMilliseconds > 1000) { wroteUsage = true; WriteUsage(data, 30); }
                    if (!wroteTodo && at.ElapsedMilliseconds > 3000) { wroteTodo = true; WriteTodo(data, fixture, 5); }
                    Guard(); Thread.Sleep(5);
                }
                var now = Current();
                var reread = now.GetProperty("snapshotHash").GetString() != hashes.Todo && now.GetProperty("usageHash").GetString() != hashes.Usage;
                Check(up >= 0 && lost.Count == 0 && reread, $"F2 6.5초 동안 2초 점검 세 번과 사용량·할 일 파일 갱신을 거쳐도 맨 위에 남는다 (갱신을 읽음={reread}) {string.Join(" / ", lost)}");
                Send(Key(0x1B)); Until(Down, 1000);
            }

            // Enter와 Space가 첫 버튼 '작업 시작'을 누르지 않고, 화살표로 카드를 고를 수 있다.
            if (Wants("enter"))
            {
                var known = WindowsOf(process.Id).ToHashSet();
                var up = Raise(); Thread.Sleep(100); var focus = FocusOf(TaskbarHost.GetWindowThreadProcessId(widget, out _)); var label = Button();
                Send(Key(0x0D)); Thread.Sleep(150); Send(Key(0x20));
                var opened = Until(() => WindowsOf(process.Id).Any(w => !known.Contains(w) && w != widget), 1500) >= 0;
                Check(up >= 0 && focus == widget && label == "작업 시작" && !opened && Up() && Button() == "작업 시작", $"올린 직후 Enter와 Space가 '작업 시작'을 누르지 않는다 (포커스={(focus == widget ? "위젯 본체" : $"'{TextOf(focus)}' 버튼")}, 열린 창={(opened ? "있음" : "없음")})");
                if (Up())
                {
                    Send(Key(0x28)); var picked = Until(() => Button() is "새 콘솔 시작" or "이어서 시작", 500) >= 0;
                    Send(Key(0x1B)); var cleared = Until(() => Button() == "작업 시작", 500) >= 0; var stayed = Up();
                    Send(Key(0x1B)); var down = Until(Down, 500) >= 0;
                    Check(picked && cleared && stayed && down, $"아래 화살표로 카드를 고르고, 첫 Esc는 선택만 풀고 다음 Esc가 되돌린다 (고름={picked}, 풀림={cleared}, 남음={stayed}, 복귀={down})");
                }
                Raise(); Send(Key(0x09)); var tabbed = Until(() => TextOf(FocusOf(TaskbarHost.GetWindowThreadProcessId(widget, out _))) == "작업 시작", 500) >= 0;
                Check(tabbed, "Tab을 누르면 '작업 시작' 버튼에 갈 수 있다"); Send(Key(0x1B)); Until(Down, 500);
                foreach (var w in WindowsOf(process.Id).Where(w => !known.Contains(w) && w != widget)) PostMessage(w, 0x0010, 0, 0);
                if (!Down()) { ClickAt(otherAt, other.Handle); Until(Down, 1000); }
                // 카드를 고른 채 다른 앱으로 옮겨 간다. 숨은 위젯이 키보드를 쥐었다면 Delete가 그 할 일을 완료 처리한다.
                UseOther(); Raise(); Send(Key(0x28)); var chosen = Until(() => Button() == "새 콘솔 시작", 500) >= 0;
                UseOther(); Until(Down, 1000); var had = other.Keys; Send(Key(0x2E)); var heard = Until(() => other.Keys > had, 300) >= 0; Thread.Sleep(300);
                Check(chosen && heard && Button() == "새 콘솔 시작", $"카드를 고른 채 다른 앱으로 옮겨 가 Delete를 눌러도 할 일이 지워지지 않는다 (고름={chosen}, 앱이 받음={heard}, 고른 카드 남음={Button() == "새 콘솔 시작"})");
                Raise(); Send(Key(0x1B)); Thread.Sleep(100); Send(Key(0x1B)); Until(Down, 1000);
            }

            // Windows가 활성화를 거부한 경우. 마지막 입력을 다른 앱에 준 뒤, 진짜 입력이 아닌 메시지만 막대에 보내 만든다.
            if (Wants("denied"))
            {
                void Post() { KeyReachesOther(); PostToBar(); }
                Post(); var state = RaiseState("unfocused");
                var shown = Within(widget, At(center)); var kept = TaskbarHost.GetForegroundWindow() == other.Handle && KeyReachesOther();
                var gone = Until(Down, 6000); Collect(state);
                Check(state is not null && shown && kept && gone >= 0 && TaskbarHost.GetForegroundWindow() == other.Handle, $"활성화를 거부당하면 보이기만 하고 포커스는 쓰던 앱에 남으며, 2초 점검이 되돌린다 (보임={shown}, 앱이 키를 받음={kept}, {gone:0}ms 뒤 복귀)");
                foreach (var way in new[] { "Esc", "다른 앱 클릭" })
                {
                    Post(); state = RaiseState("unfocused"); Collect(state); Thread.Sleep(100); var waits = Within(widget, At(center));
                    if (!waits) { Check(false, $"활성화를 거부당한 위젯이 2초를 기다리지 않고 내려감 ({StepsOf(Status()?.GetProperty("raise"))})"); break; }
                    ClickAt(blank, widget);
                    var taken = Until(Up, 1000) >= 0 && RaiseState("raised") is not null && FocusOf(TaskbarHost.GetWindowThreadProcessId(widget, out _)) == widget;
                    Thread.Sleep(2300); var stays = Up();
                    if (way == "Esc") Send(Key(0x1B)); else ClickAt(otherAt, other.Handle);
                    var back = BackTo(other); var typed = KeyReachesOther();
                    Check(taken && stays && back is >= 0 and <= LimitMs && typed && !Topmost(widget), $"그 상태의 위젯을 누르면 포커스를 얻고, {way} 뒤 되돌아간다 (포커스={taken}, 점검 뒤에도 남음={stays}, 복귀 {back:0.0}ms, 최상위 고정 풀림={!Topmost(widget)})");
                }
                using var second = new OtherApp(new Rectangle(home.Left - 480, home.Top + 760, 300, 200), watchUser: false);
                Native.SetWindowPos(second.Handle, new IntPtr(-1), 0, 0, 0, 0, 0x0053);
                // 둘째 앱은 뜨면서 전경을 가져간다. 첫째 앱을 쓰던 중에 거부되게 한다.
                UseOther(); Post(); RaiseState("unfocused"); ClickAt(new Point(home.Left - 330, home.Top + 880), second.Handle); Until(() => TaskbarHost.GetForegroundWindow() == second.Handle, 1000);
                ClickAt(blank, widget); var got = Until(Up, 1000) >= 0; Thread.Sleep(100); Send(Key(0x1B)); var toSecond = BackTo(second);
                Check(got && toSecond >= 0 && KeyReaches(second), $"거부된 사이 다른 앱을 썼으면 처음 앱이 아니라 그 앱으로 돌아간다 (전경={(TaskbarHost.GetForegroundWindow() == second.Handle ? "둘째 앱" : Name(TaskbarHost.GetForegroundWindow()))})");
                UseOther();
            }

            // '항상 위'인 앱이 위젯 자리를 덮고 있다. 보이기 전에 활성화하면 그동안 보이지 않는 위젯이 키보드를 쥔다.
            if (Wants("covered"))
            {
                var hiddenBefore = watcher.HiddenForeground + watcher.HiddenKeyboard; var pinned = Pin(other.Handle, true); var slow = new List<string>();
                for (var i = 0; i < 5; i++)
                {
                    var up = Raise(); Collect(RaiseState("raised")); Thread.Sleep(300);
                    if (up is < 0 or > LimitMs || !Up()) slow.Add($"올리기 {up:0.0}ms");
                    Send(Key(0x1B)); var down = BackTo(other);
                    if (down is < 0 or > LimitMs || !KeyReachesOther() || Topmost(widget)) slow.Add($"복귀 {down:0.0}ms, 고정 풀림={!Topmost(widget)}");
                }
                var hidden = watcher.HiddenForeground + watcher.HiddenKeyboard - hiddenBefore; Pin(other.Handle, false);
                Check(pinned && slow.Count == 0 && hidden == 0, $"'항상 위'인 앱이 덮고 있어도 보인 뒤에 포커스를 얻고, 되돌리면 고정이 풀린다 (5회, 보이지 않는데 쥔 표본 {hidden}개) {string.Join(" / ", slow)}");
            }

            if (Wants("edges"))
            {
                // 더블클릭
                ClickAt(BarAt(), bar, times: 2); Until(Up, 1000); Thread.Sleep(600); var once = Up();
                Send(Key(0x1B)); Until(Down, 1000);
                Check(once, "막대를 더블클릭해도 올라간 채로 있다");
                // 누른 채 막대를 벗어나면 취소
                var press = BarAt(); Guard(); Send([.. Press(press)]); Thread.Sleep(60); Send([.. Release(center)]); Thread.Sleep(200);
                Check(Down(), "막대를 누른 채 벗어나서 떼면 올리지 않는다");
                // 숨겨 둔 위젯
                var hidFirst = ToggleShown(); var up = Raise(); var visible = TaskbarHost.IsWindowVisible(widget); Thread.Sleep(300);
                // SetParent는 창을 잠깐 숨겼다가 다시 보이므로 다 끝난 뒤에 본다.
                Send(Key(0x1B)); Until(Down, 1000); Thread.Sleep(250); var hiddenAgain = !TaskbarHost.IsWindowVisible(widget);
                var shownAgain = ToggleShown();
                Check(hidFirst && up >= 0 && visible && hiddenAgain && shownAgain, $"숨겨 둔 위젯도 올라오고, 되돌리면 다시 숨으며, 메뉴로 다시 보인다 (숨김={hidFirst}, 올라와 보임={visible}, 다시 숨음={hiddenAgain}, 다시 보임={shownAgain})");
                // 되돌려 줄 앱이 그 사이 닫힘
                using (var brief = new OtherApp(new Rectangle(home.Left - 480, home.Top + 300, 300, 200), watchUser: false))
                {
                    Native.SetWindowPos(brief.Handle, new IntPtr(-1), 0, 0, 0, 0, 0x0013);
                    ClickAt(new Point(home.Left - 330, home.Top + 420), brief.Handle); Until(() => TaskbarHost.GetForegroundWindow() == brief.Handle, 1000);
                    Raise(); Thread.Sleep(100);
                }
                var stillUp = Up(); Send(Key(0x1B)); var fell = Until(Down, 1000); Thread.Sleep(150);
                Check(stillUp && fell >= 0 && !Within(widget, FocusOf(0)), $"되돌려 줄 앱이 닫혔으면 바탕화면이 전경을 받고 키보드가 숨은 위젯에 남지 않는다 (전경={Name(TaskbarHost.GetForegroundWindow())}, 키보드={Name(FocusOf(0))})");
                UseOther();
                // 위젯의 오른쪽 클릭 메뉴
                Raise(); Thread.Sleep(100); var known = WindowsOf(process.Id).ToHashSet();
                ClickAt(blank, widget, right: true);
                var menu = Until(() => WindowsOf(process.Id).Any(w => !known.Contains(w)), 1000) >= 0;
                Thread.Sleep(2300); var held = Native.GetAncestor(widget, 2) == widget && TaskbarHost.GetForegroundWindow() == widget;
                Send(Key(0x1B)); Until(() => !WindowsOf(process.Id).Any(w => !known.Contains(w)), 1000); Thread.Sleep(100); var after = Up();
                // 올라간 채로 메뉴에서 숨기면 숨은 채로 바탕화면에 돌아간다.
                ClickAt(blank, widget, right: true); var chose = PickMenu("위젯 보이기 / 숨기기"); Until(Down, 1000); Thread.Sleep(250);
                // 그냥 숨기면 전경이 옮겨 가기까지 1ms쯤 숨은 위젯이 키보드를 쥔다. 표본이 놓칠 수 있어 지나온 길로 확인한다.
                var why = RaiseState("desktop")?.GetProperty("restoreReason").GetString(); var hid = !TaskbarHost.IsWindowVisible(widget) && TaskbarHost.GetForegroundWindow() == other.Handle;
                Check(chose && hid && why == "hidden" && ToggleShown(), $"올라간 위젯을 메뉴에서 숨기면 쓰던 앱에 전경을 먼저 돌려주고, 숨은 채로 바탕화면에 돌아간다 (숨음={hid}, 지나온 길={why})");
                Check(menu && held && after, $"올라간 위젯의 오른쪽 클릭 메뉴를 열어도 내려가지 않는다 (메뉴={menu}, 점검 뒤 남음={held}, 닫은 뒤 남음={after})");
                // 올라간 채로 막대를 오른쪽 클릭하면 막대가 전경을 잡으므로 되돌아간다.
                Raise(); Thread.Sleep(100); var opened = OpenBarMenu();
                Check(opened && Until(Down, LimitMs) >= 0, "올라간 채로 막대의 오른쪽 클릭 메뉴를 열면 되돌아간다");
                // 메뉴를 닫으면 전경이 막대에 남는다. 그때 올렸다 되돌리면 막대가 아니라 그 전에 쓰던 앱으로 간다.
                Send(Key(0x1B)); Thread.Sleep(150); var barHeld = TaskbarHost.GetForegroundWindow() == bar;
                Raise(); Thread.Sleep(100); Send(Key(0x1B)); var fromBar = BackTo(other);
                Check(barHeld && fromBar >= 0 && KeyReachesOther(), $"막대가 전경일 때 올렸다 되돌리면 그 전에 쓰던 앱으로 돌아간다 (막대가 전경이었음={barHeld}, 전경={Name(TaskbarHost.GetForegroundWindow())})");
                // 메뉴에서 상세 팝업을 열고, 연 채로 막대를 누른다.
                known = WindowsOf(process.Id).ToHashSet(); popup = IntPtr.Zero;
                OpenBarMenu(); var listed = PickMenu("사용량 상세·새로고침");
                Until(() => (popup = WindowsOf(process.Id).FirstOrDefault(w => !known.Contains(w) && w == TaskbarHost.GetForegroundWindow())) != IntPtr.Zero, 1500);
                Check(listed && popup != IntPtr.Zero, "막대의 메뉴 '사용량 상세·새로고침'이 상세 팝업을 연다");
                var overPopup = Raise(); Thread.Sleep(150); var focused = Up(); var shut = !TaskbarHost.IsWindowVisible(popup); Send(Key(0x1B)); var fromPopup = BackTo(other);
                Check(overPopup >= 0 && focused && shut && fromPopup >= 0 && KeyReachesOther(), $"상세 팝업이 열려 있을 때 눌러도 위젯이 포커스를 얻고, 되돌리면 그 전에 쓰던 앱으로 돌아간다 (올리기 {overPopup:0.0}ms, 포커스={focused}, 팝업 닫힘={shut}, 복귀 {fromPopup:0.0}ms)");
                UseOther();
            }

            // 올라간 위젯은 포커스를 가진 최상위 창이라 창 단축키를 받는다.
            if (Wants("keys"))
            {
                Input Half(ushort key, bool up) => new() { Type = 1, Data = new() { Key = new() { Key = key, Flags = up ? 2u : 0u } } };
                void Chord(ushort hold, ushort key) { Guard(); Send([Half(hold, false), Half(key, false), Half(key, true), Half(hold, true)]); }
                Raise(); Thread.Sleep(200); Chord(0x5B, 0x26); Thread.Sleep(1200);
                var grown = (Native.GetWindowLongPtr(widget, -16).ToInt64() & 0x01000000) != 0; var stays = Up();
                Check(!grown && stays, $"올라간 위젯은 Win+위쪽 화살표로 최대화되지 않고 그대로 있다 (최대화={grown}, 전경={Name(TaskbarHost.GetForegroundWindow())})");
                if (!stays) { UseOther(); Until(Down, 3000); Raise(); }
                var sent = Held(widget); if (sent) Chord(0x12, 0x73); var back = BackTo(other); Thread.Sleep(300);
                Check(sent && !process.HasExited && back >= 0 && KeyReachesOther(), $"올라간 위젯에 Alt+F4를 누르면 끝나지 않고 되돌아간다 (살아 있음={!process.HasExited}, {back:0.0}ms)");
                if (process.HasExited) throw new Exception("위젯이 끝나 이후 검사를 할 수 없음");
            }

            // F6: 호버로 연 팝업이 정말 보이는 것을 확인한 뒤, 열리고 닫히는 동안 전경과 키보드가 그대로인지 본다.
            if (Wants("hover"))
            {
                var foregrounds = new ForegroundEvents(); int hoverMs = SystemInformation.MouseHoverTime, cycles = Math.Max(3, rounds / 5);
                var opens = new List<double>(); var closes = new List<double>(); var handles = new List<string>(); var grew = 0;
                int Deactivations()
                {
                    var had = Current().GetProperty("snapshotHash").GetString(); WriteTodo(data, fixture, 3);
                    Until(() => Status() is { } s && s.GetProperty("snapshotHash").GetString() != had, 2000); return Current().GetProperty("raise").GetProperty("deactivations").GetInt32();
                }
                UseOther(); MoveTo(otherAt); Thread.Sleep(100);
                foreach (var raised in new[] { false, true })
                {
                    if (raised) { Raise(); Thread.Sleep(320); MoveTo(otherAt); Thread.Sleep(100); }
                    var holder = raised ? widget : other.Handle; var who = raised ? "올라간 위젯" : "다른 앱"; var lost = Deactivations();
                    foregrounds.Take(); var was = watcher.Changes; var wrong = new List<string>(); var counts = new List<(int Gdi, int User)>();
                    for (var i = 0; i < cycles; i++)
                    {
                        var open = Hover(); if (open < 0) { wrong.Add($"{i + 1}회 팝업이 보이지 않음"); break; }
                        opens.Add(open); Thread.Sleep(120); if (!Held(holder)) wrong.Add($"{i + 1}회 열린 뒤 전경 {Name(TaskbarHost.GetForegroundWindow())}");
                        if (!raised && i == 0 && !KeyReachesOther()) wrong.Add("팝업이 떠 있는 동안 쓰던 앱이 키를 받지 못함");
                        MoveTo(otherAt); var close = Gone(1500); closes.Add(close); if (close < 0) { wrong.Add($"{i + 1}회 닫히지 않음"); break; }
                        if (!Held(holder)) wrong.Add($"{i + 1}회 닫힌 뒤 전경 {Name(TaskbarHost.GetForegroundWindow())}");
                        counts.Add((GetGuiResources(process.Handle, 0), GetGuiResources(process.Handle, 1)));
                        Say($"호버 {who} {i + 1,2}: 열림 {open:0.0}ms, 닫힘 {close:0.0}ms, GDI {counts[^1].Gdi}, USER {counts[^1].User}");
                    }
                    // 글꼴처럼 처음 한 번 만드는 것을 뺀 두 번째부터 센다.
                    if (counts.Count > 2) { var (a, b) = (counts[1], counts[^1]); handles.Add($"GDI {a.Gdi}→{b.Gdi}, USER {a.User}→{b.User}"); grew = Math.Max(grew, Math.Max(b.Gdi - a.Gdi, b.User - a.User)); }
                    Thread.Sleep(100); var heard = foregrounds.Take(); var changes = watcher.Changes - was; var left = Deactivations() - lost;
                    Check(wrong.Count == 0 && heard.Length == 0 && changes == 0 && left == 0, $"F6 {who}이 전경일 때 호버 팝업이 실제로 보이고, 열리고 닫히는 {cycles}회 동안 전경 변화 알림 {heard.Length}회, 전경·키보드 표본의 변화 {changes}회, 올라간 위젯의 Deactivate {left}회 {string.Join(" / ", wrong.Take(3))}{string.Join(" ", heard.Take(3).Select(Name))}");
                }
                Send(Key(0x1B)); Until(Down, 1000); UseOther(); MoveTo(otherAt);
                string Spread(List<double> v) => v.Count == 0 ? "-" : $"{v.Min():0}~{v.Max():0}ms, 중앙값 {v.Order().ElementAt(v.Count / 2):0}ms";
                Check(opens.Count > 0 && opens.Min() >= hoverMs - 20 && opens.Max() <= hoverMs + 200, $"호버 팝업은 마우스가 Windows 호버 시간({hoverMs}ms)만큼 머문 뒤에 열린다 ({opens.Count}회, {Spread(opens)})");
                Check(closes.Count > 0 && closes.Min() >= 280 && closes.Max() <= 450, $"막대와 팝업을 벗어나고 300ms 뒤에 닫힌다 ({closes.Count}회, {Spread(closes)})");
                Check(handles.Count == 2 && grew <= MaxHandleGrowth, $"호버로 {opens.Count}번 여닫아도 핸들이 늘지 않는다 ({string.Join(" / ", handles)})");
                // 멈추지 않고 지나간다.
                var lane = RectOf(bar); var pass = Stopwatch.StartNew();
                for (var x = lane.Left + 4; x < lane.Right - 4; x += 6) { MoveTo(new(x, Center(lane).Y)); Thread.Sleep(12); }
                var passed = pass.ElapsedMilliseconds; var popped = Detail() != IntPtr.Zero; MoveTo(otherAt); popped |= Until(() => Detail() != IntPtr.Zero, 600) >= 0;
                Check(!popped && passed > hoverMs, $"막대 위를 멈추지 않고 지나가면 열리지 않는다 ({passed}ms 동안 지나감)");
                // 막대에서 틈을 지나 팝업으로, 다시 막대로. 틈에는 우리 창이 없다.
                Hover(); var card = RectOf(popup); lane = RectOf(bar); var gap = new Point(lane.Right - 6, (card.Bottom + lane.Top) / 2);
                bool Stays(Point p, int ms) { MoveTo(p); return Until(() => !TaskbarHost.IsWindowVisible(popup), ms) < 0; }
                var overGap = At(gap); var bridge = Stays(gap, 700); var inside = Stays(Center(card), 700); var back = Stays(gap, 200) && Stays(BarAt(), 500);
                var brief = Stays(otherAt, 150) && Stays(BarAt(), 600); MoveTo(otherAt); var gone = Gone(1000);
                Check(bridge && inside && back && gone >= 0, $"막대와 팝업 사이 {lane.Top - card.Bottom}px 틈에 0.7초 머물러도 닫히지 않고 팝업으로 옮겨 갈 수 있다 (틈의 창={Name(overGap)}, 틈={bridge}, 팝업 안={inside}, 되돌아감={back}, 벗어나면 {gone:0}ms 뒤 닫힘)");
                Check(brief, "150ms 동안 벗어났다 돌아오면 닫히지 않는다");
                // 뒤에 '항상 위'인 단색 창을 깔고 찍는다. 팝업이 그 위에 그려지면 단색이 사라진다.
                using (var under = new OtherApp(new Rectangle(card.Left - 12, card.Top - 50, card.Width + 24, card.Height + 56), watchUser: false))
                {
                    Pin(under.Handle, true); UseOther(); MoveTo(otherAt); Thread.Sleep(200);
                    // 뜨는 동안의 화면을 되풀이해 찍는다. 덜 그려진 팝업이 보이면 호버할 때마다 번쩍인다.
                    var bare = PixelsAt(card); var shots = new List<(double Ms, int[] Look)>(); var at = Stopwatch.StartNew(); MoveTo(BarAt());
                    while (at.ElapsedMilliseconds < hoverMs + 300) { var look = PixelsAt(card); shots.Add((at.Elapsed.TotalMilliseconds, look)); }
                    popup = Detail(); MoveTo(otherAt); Gone(1000); var done = shots[^1].Look; var fill = Enumerable.Repeat(OtherApp.Fill.ToArgb(), bare.Length).ToArray();
                    double without = Same(bare, fill), with = Same(done, fill); var half = shots.Where(shot => Same(shot.Look, bare) < 0.99 && Same(shot.Look, done) < 0.99).Select(shot => shot.Ms).ToArray();
                    Check(popup != IntPtr.Zero && without > 0.99 && with < 0.01, $"'항상 위'인 창이 깔린 자리에도 팝업이 그 위에 그려진다 (단색 픽셀 {without:P0}→{with:P1})");
                    Check(half.Length == 0, $"팝업은 다 그려진 채로 나타난다 (찍은 화면 {shots.Count}장 가운데 덜 그려진 것 {half.Length}장{(half.Length > 0 ? $", {half[0]:0}~{half[^1]:0}ms" : "")}, 완성 {shots.First(shot => Same(shot.Look, done) >= 0.99).Ms:0}ms)");
                }
                UseOther();
            }

            // 팝업 안을 누르면 그때 포커스를 얻어 고정된다.
            Point Corner() { var c = RectOf(popup); return new(c.Left + 8, c.Top + c.Height / 2); }
            double PinPopup() { if (popup == IntPtr.Zero) return -1; ClickAt(Corner(), popup); return Until(() => Held(popup), 1000); }
            bool PopupStays(int ms) { MoveTo(otherAt); return Until(() => !TaskbarHost.IsWindowVisible(popup), ms) < 0; }
            bool Reopens(int ms) => Until(() => Detail() != IntPtr.Zero, ms) >= 0;
            // Esc로 닫은 뒤 쓰던 앱이 전경이고 키를 실제로 받는지.
            bool EscReturns() { Send(Key(0x1B)); return Gone(500) >= 0 && Until(() => Held(other.Handle), 500) >= 0 && KeyReachesOther(); }
            // 관제 창은 최대화된 채로 열린다. 다른 창을 함께 누르는 검사에서는 작게 줄여 맨 앞에 놓는다.
            IntPtr OpenMonitor()
            {
                IntPtr found = default; UseOther(); OpenBarMenu(); PickMenu("관제 열기");
                if (Until(() => (found = WindowsOf(process.Id).FirstOrDefault(w => TitleOf(w) == "ADE Blue · 관제")) != IntPtr.Zero, 5000) < 0) throw new Exception("관제 창이 열리지 않음");
                Thread.Sleep(700); return found;
            }
            void Shrink(IntPtr window)
            {
                ShowWindowAsync(window, 9); Thread.Sleep(400);
                Native.SetWindowPos(window, new IntPtr(-1), Math.Max(20, home.Left - 1500), home.Top + 200, 800, 620, 0x0010); Native.SetWindowPos(window, new IntPtr(-2), 0, 0, 0, 0, 0x0013); Thread.Sleep(100);
            }
            void UseWindow(IntPtr window) { var r = RectOf(window); ClickAt(new Point(r.Left + 200, r.Top + 14), window); Until(() => Held(window), 500); }
            if (Wants("pin"))
            {
                UseOther(); Hover(); var style = Native.GetWindowLongPtr(popup, -20).ToInt64() & 0x08000088;
                Check(style == 0x08000088, $"팝업은 최상위·비활성·도구 창 스타일로 뜬다 (0x{style:X8})");
                var got = PinPopup(); var kept = PopupStays(1200) && Held(popup); var returned = EscReturns();
                Check(got is >= 0 and <= LimitMs && kept && returned, $"팝업 안을 누르면 포커스를 얻고 마우스가 떠나도 남으며, Esc로 닫으면 쓰던 앱이 키를 받는다 (전경 {got:0.0}ms, 1.2초 남음={kept}, 앱이 받음={returned})");
                Hover(); PinPopup(); Input Half(ushort key, bool up) => new() { Type = 1, Data = new() { Key = new() { Key = key, Flags = up ? 2u : 0u } } };
                // 팝업이 전경이 아니면 보내지 않는다. 다른 앱이 닫힌다.
                Guard(); var sent = Held(popup); if (sent) Send([Half(0x12, false), Half(0x73, false), Half(0x73, true), Half(0x12, true)]); var shutBy = Gone(500); Thread.Sleep(100); returned = Held(other.Handle) && KeyReachesOther();
                Check(sent && !process.HasExited && shutBy >= 0 && returned, $"고정된 팝업에 Alt+F4를 누르면 팝업만 닫히고 쓰던 앱이 키를 받는다 (살아 있음={!process.HasExited}, 앱이 받음={returned})");
                // 새로고침은 첫 클릭에 눌린다. 가짜 스크립트가 남기는 파일로 확인한다. 갱신하는 동안 단추가 꺼져 포커스를 잃어도 Esc는 들어야 한다.
                File.WriteAllText(Path.Combine(fixture, "Refresh-ClaudeUsage.ps1"), "param([string]$DataDirectory) Set-Content -LiteralPath (Join-Path $DataDirectory 'refreshed.txt') -Value ok");
                Hover(); var c = RectOf(popup); var zoom = c.Width / 340.0; ClickAt(new Point(c.Right - (int)(52 * zoom), c.Top + (int)(27 * zoom)), popup); got = Until(() => Held(popup), 1000); Thread.Sleep(60); returned = EscReturns();
                var ran = Until(() => File.Exists(Path.Combine(data, "refreshed.txt")), 10000);
                Check(got >= 0 && returned && ran >= 0, $"호버 팝업의 새로고침이 첫 클릭에 실행되고, 갱신하는 동안에도 Esc로 닫힌다 (포커스={got >= 0}, 닫힌 뒤 앱이 키를 받음={returned}, 실행됨={ran >= 0})");
                // 다른 창으로 옮겨 가면 누른 창이 포커스를 얻는다. 처음 쓰던 앱도, 팝업이 닫히며 Windows가 고르는 창도 아니다.
                using (var second = new OtherApp(new Rectangle(home.Left - 480, home.Top + 760, 300, 200), watchUser: false))
                {
                    Native.SetWindowPos(second.Handle, new IntPtr(-1), 0, 0, 0, 0, 0x0053); UseOther(); Hover(); PinPopup();
                    ClickAt(new Point(home.Left - 330, home.Top + 880), second.Handle); var shut = Gone(500); Thread.Sleep(100);
                    Check(shut is >= 0 and <= LimitMs && Held(second.Handle) && KeyReaches(second), $"고정된 팝업에서 둘째 앱을 누르면 팝업이 닫히고, 처음 앱이 아니라 누른 앱이 포커스를 얻는다 (닫힘 {shut:0.0}ms, 전경={(Held(second.Handle) ? "둘째 앱" : Name(TaskbarHost.GetForegroundWindow()))})");
                }
                var monitor = OpenMonitor(); Shrink(monitor);
                UseOther(); Hover(); got = PinPopup(); ClickAt(new Point(RectOf(monitor).Left + 200, RectOf(monitor).Top + 14), monitor); var closed = Gone(500); Thread.Sleep(150); var front = TaskbarHost.GetForegroundWindow();
                // 관제 창을 쓰던 중에 팝업을 눌렀다 닫으면 관제 창으로 돌아간다. 우리 프로세스의 창이라 '다른 앱' 기록에는 없다.
                MoveTo(otherAt); Thread.Sleep(60); Hover(); PinPopup(); Send(Key(0x1B)); Gone(500); Thread.Sleep(100); var again = TaskbarHost.GetForegroundWindow();
                MoveTo(otherAt); Thread.Sleep(60); Hover(); PinPopup(); var over = Raise(); Thread.Sleep(320); Send(Key(0x1B)); Until(Down, 1000); Thread.Sleep(100); var third = TaskbarHost.GetForegroundWindow();
                // 관제 창을 쓰다 막대의 메뉴로 팝업을 열었다 닫아도 관제 창으로 돌아간다. 그 사이 막대가 전경을 잡는다.
                MoveTo(otherAt); UseWindow(monitor); OpenBarMenu(); PickMenu("사용량 상세·새로고침"); Until(() => (popup = Detail()) != IntPtr.Zero && Held(popup), 1500); Send(Key(0x1B)); Gone(500); Thread.Sleep(100); var viaMenu = TaskbarHost.GetForegroundWindow();
                // 최소화해도 전경을 쥔 창이 사라지는 것은 같다. 최소화 단추의 메시지를 거치지 않는 가장 까다로운 길로 최소화한다.
                Raise(); Thread.Sleep(320); Send(Key(0x1B)); Until(Down, 1000); Thread.Sleep(100); ShowWindowAsync(monitor, 6); var small = Until(() => TaskbarHost.IsIconic(monitor), 1000) >= 0; Thread.Sleep(400); var smallTo = Name(TaskbarHost.GetForegroundWindow()); var fromSmall = small && Held(other.Handle) && KeyReachesOther();
                Shrink(monitor); UseWindow(monitor); Raise(); Thread.Sleep(320); Send(Key(0x1B)); Until(Down, 1000); Thread.Sleep(100); var ready2 = Held(monitor);
                // 위젯을 올렸다 되돌린 뒤라, 관제 창이 전경인 채로 숨으면 Windows는 보이지 않는 위젯에 키보드를 준다.
                PostMessage(monitor, 0x0112, 0xF060, 0); var hid = Until(() => !TaskbarHost.IsWindowVisible(monitor), 1000) >= 0; Thread.Sleep(400); var closedTo = Name(TaskbarHost.GetForegroundWindow()); returned = ready2 && hid && Held(other.Handle) && KeyReachesOther();
                Check(monitor != IntPtr.Zero && got >= 0 && closed >= 0 && front == monitor, $"고정된 팝업에서 우리 관제 창을 누르면 관제 창이 포커스를 얻는다 (닫힘 {closed:0.0}ms, 전경={(front == monitor ? "관제 창" : Name(front))})");
                Check(again == monitor, $"관제 창을 쓰던 중에 팝업을 눌렀다 Esc로 닫으면 관제 창으로 돌아간다 (전경={(again == monitor ? "관제 창" : Name(again))})");
                Check(over >= 0 && third == monitor, $"그 팝업에서 막대를 눌러 위젯을 올렸다 되돌려도 관제 창으로 돌아간다 (올리기 {over:0.0}ms, 전경={(third == monitor ? "관제 창" : Name(third))})");
                Check(viaMenu == monitor, $"관제 창을 쓰다 막대의 메뉴로 연 팝업을 Esc로 닫으면 관제 창으로 돌아간다 (전경={(viaMenu == monitor ? "관제 창" : Name(viaMenu))})");
                Check(fromSmall, $"쓰던 관제 창을 최소화하면 그 전에 쓰던 앱이 키를 받는다 (최소화됨={small}, 전경={smallTo})");
                Check(returned, $"쓰던 관제 창을 닫으면 그 전에 쓰던 앱이 키를 받는다 (전경={closedTo})");
                UseOther(); OpenBarMenu(); var listed = PickMenu("사용량 상세·새로고침"); Until(() => (popup = Detail()) != IntPtr.Zero && Held(popup), 1500); kept = PopupStays(900); returned = EscReturns();
                Check(listed && kept && returned, $"메뉴로 연 팝업은 마우스가 없어도 남고, Esc 뒤 쓰던 앱이 키를 받는다 (남음={kept}, 전경={Name(TaskbarHost.GetForegroundWindow())})");
                UseOther();
            }

            // 최대화된 관제 창은 앞에 나오는 순간 위젯을 덮고, 키보드는 2ms쯤 뒤에 넘어온다. 그 순간에 누른 Delete가 고른 할 일을 지우면 안 된다.
            var swapped = 0L;
            if (Wants("swap"))
            {
                var from = watcher.Handover;
                var monitor = OpenMonitor(); ShowWindowAsync(monitor, 3); Thread.Sleep(400); var front = new Point(home.Left - 1300, home.Top + 500); var bad = new List<string>();
                foreach (var way in new[] { "막대 재클릭", "관제 창 클릭", "막대 재클릭", "관제 창 클릭" })
                {
                    ClickAt(front, monitor); Until(() => Held(monitor), 500); Raise(); Thread.Sleep(320); if (Button() == "작업 시작") Send(Key(0x28)); var chosen = Until(() => Button() == "새 콘솔 시작", 500) >= 0;
                    // 전환을 일으키는 클릭과 Delete를 한 번에 넣는다.
                    Guard(); Send([.. Mouse(way[0] == '막' ? BarAt() : front, false, 1), .. Key(0x2E)]); var lowered = Until(Down, 1000) >= 0; Thread.Sleep(300);
                    if (!(chosen && lowered && Held(monitor) && Button() == "새 콘솔 시작")) bad.Add($"{way}: 고름={chosen}, 내려감={lowered}, 전경={Name(TaskbarHost.GetForegroundWindow())}, 버튼={Button()}");
                }
                // Delete가 원래 듣는 상황인지도 본다. 지운 할 일은 Ctrl+Z로 되돌린다.
                Raise(); Thread.Sleep(320); Send(Key(0x2E)); var works = Until(() => Button() == "작업 시작", 1000) >= 0; Send([new() { Type = 1, Data = new() { Key = new() { Key = 0x11 } } }, .. Key(0x5A), new() { Type = 1, Data = new() { Key = new() { Key = 0x11, Flags = 2 } } }]); Thread.Sleep(200);
                Send(Key(0x1B)); Thread.Sleep(100); Send(Key(0x1B)); Until(Down, 1000); PostMessage(monitor, 0x0112, 0xF060, 0); Until(() => !TaskbarHost.IsWindowVisible(monitor), 1000);
                Check(works && bad.Count == 0, $"위젯에서 최대화된 관제 창으로 넘어가는 순간에 누른 Delete가 고른 할 일을 지우지 않는다 (막대 재클릭과 관제 창 클릭 두 번씩, 위젯에 있을 때는 지움={works}) {string.Join(" / ", bad)}"); swapped = watcher.Handover - from;
                UseOther();
            }

            // 올라간 위젯, 막대 클릭, 메뉴와 섞일 때.
            if (Wants("mix"))
            {
                // 위젯이 올라간 채로 팝업 안을 누르면 위젯은 비켜난다. 팝업을 닫을 때 Windows에 맡기면 숨은 위젯이 키보드를 쥔다.
                UseOther(); var up = Raise(); Thread.Sleep(320); MoveTo(otherAt); Thread.Sleep(60); Hover(); var both = Up(); var got = PinPopup(); var stepped = Until(Down, 1000); Thread.Sleep(100); var kept = Held(popup); var returned = EscReturns(); Thread.Sleep(100);
                Check(up >= 0 && both && got >= 0 && stepped >= 0 && kept && returned && Held(other.Handle), $"올라간 위젯 옆에서 팝업 안을 누르면 위젯은 돌아가고 팝업이 포커스를 가지며, Esc 뒤 쓰던 앱이 키를 받는다 (함께 떠 있음={both}, 위젯 복귀={stepped >= 0}, 팝업 유지={kept}, 전경={Name(TaskbarHost.GetForegroundWindow())}, 앱이 받음={returned})");
                // 그렇게 고정한 팝업에서 다시 막대를 눌러 올렸다 되돌린다.
                UseOther(); Raise(); Thread.Sleep(320); MoveTo(otherAt); Thread.Sleep(60); Hover(); PinPopup(); Until(Down, 1000); up = Raise(); var shut = Gone(200); Thread.Sleep(320); both = Up(); Send(Key(0x1B)); var home2 = BackTo(other);
                Check(up is >= 0 and <= LimitMs && shut >= 0 && both && home2 >= 0 && KeyReachesOther(), $"고정된 팝업에서 막대를 눌러 위젯을 올렸다 되돌려도 쓰던 앱으로 간다 (올리기 {up:0.0}ms, 복귀 {home2:0.0}ms, 전경={Name(TaskbarHost.GetForegroundWindow())})");
                // 막대를 누르면 호버 팝업은 닫히고 위젯이 올라온다. 마우스가 막대에 남아 움직여도 다시 열리지 않는다.
                UseOther(); MoveTo(otherAt); Thread.Sleep(60); Hover(); up = Raise(); shut = Gone(200); var again = Reopens(700); MoveTo(new(BarAt().X + 40, BarAt().Y)); again |= Reopens(700); var stays = Up();
                MoveTo(otherAt); Thread.Sleep(100); var rearmed = Hover() >= 0; MoveTo(otherAt); Gone(1000); Send(Key(0x1B)); Until(Down, 1000);
                Check(up is >= 0 and <= LimitMs && shut >= 0 && !again && stays && rearmed, $"팝업이 열린 채 막대를 누르면 팝업이 닫히고 위젯이 올라오며, 마우스가 막대를 떠났다 돌아와야 다시 열린다 (올리기 {up:0.0}ms, 다시 열림={again}, 떠났다 오면 열림={rearmed})");
                UseOther(); Hover(); var menu = OpenBarMenu(); shut = Gone(200); MoveTo(new(BarAt().X - 60, BarAt().Y)); again = Reopens(700); Send(Key(0x1B)); Thread.Sleep(80); MoveTo(new(BarAt().X - 90, BarAt().Y)); again |= Reopens(700);
                Check(menu && shut >= 0 && !again, $"막대를 오른쪽 클릭하면 팝업이 닫히고, 메뉴를 닫은 뒤에도 마우스가 막대를 떠나지 않았으면 움직여도 열리지 않는다 (메뉴={menu}, 다시 열림={again})");
                UseOther(); MoveTo(otherAt); Thread.Sleep(60); menu = OpenBarMenu(); MoveTo(otherAt); Thread.Sleep(80); MoveTo(new(BarAt().X - 60, BarAt().Y)); again = Reopens(700); Send(Key(0x1B));
                Check(menu && !again, $"메뉴가 떠 있는 동안에는 막대를 떠났다 돌아와도 호버로 열리지 않는다 (메뉴={menu}, 열림={again})");
                // 누른 막대를 다른 창이 덮은 사이 마우스가 떠났다. 막대에는 떠났다는 알림이 덮일 때 한 번만 온다.
                UseOther(); Raise(); Thread.Sleep(320); Send(Key(0x1B)); Until(Down, 1000); var lane = RectOf(bar);
                using (new OtherApp(new Rectangle(Center(lane).X - 40, lane.Top - 6, 80, lane.Height + 6), watchUser: false, overlay: true)) { Thread.Sleep(200); MoveTo(new(Center(lane).X + 4, Center(lane).Y)); Thread.Sleep(60); MoveTo(otherAt); Thread.Sleep(60); }
                Thread.Sleep(120); var alive = Hover(); MoveTo(otherAt); Gone(1000);
                Check(alive >= 0, $"누른 막대를 다른 창이 덮었다 사라져도 다음 호버가 열린다 ({alive:0}ms)");
                UseOther();
            }

            // D10: 마우스를 올린 채 값이 바뀌면 바로 새 값을 보인다. 옛 값을 보이던 툴팁은 없다. 막대가 옮겨 가면 열린 팝업도 따라간다.
            if (Wants("fresh"))
            {
                static int Differs(int[] a, int[] b) => a.Zip(b).Count(p => p.First != p.Second);
                UseOther(); MoveTo(otherAt); Thread.Sleep(60); var open = Hover(); Thread.Sleep(80); var old = PixelsAt(RectOf(popup)); WriteUsage(data, 47); Thread.Sleep(900);
                var fresh = PixelsAt(RectOf(popup)); var still = PixelsAt(RectOf(popup)); var tips = WindowsOf(process.Id, tooltips: true).Count(w => ClassOf(w).Contains("tooltips")); MoveTo(otherAt); Gone(1000);
                Check(open >= 0 && Differs(old, fresh) > 200 && Differs(fresh, still) == 0 && tips == 0, $"D10 마우스를 올린 채 값이 바뀌면 열린 팝업이 바로 새 값을 그리고, 막대 툴팁은 뜨지 않는다 (바뀐 픽셀 {Differs(old, fresh)}개, 툴팁 {tips}개)");
                UseOther(); MoveTo(otherAt); Thread.Sleep(60); Hover(); PinPopup(); MoveTo(otherAt); Rectangle barWas = RectOf(bar), popupWas = RectOf(popup); double moved, back;
                // 막대의 오른쪽 끝에 걸친다. 왼쪽 옆에 있는 운영 위젯의 막대는 비켜날 일이 없다.
                using (new OtherApp(new Rectangle(barWas.Right - 40, barWas.Top + 2, 100, barWas.Height - 4), watchUser: false, overlay: true)) { moved = Until(() => Math.Abs(RectOf(bar).Left - barWas.Left) > 60 && RectOf(popup).Left - popupWas.Left == RectOf(bar).Left - barWas.Left, 8000); Say($"끼어든 창 옆의 막대={RectOf(bar)}, 팝업={RectOf(popup)}, 앞서 막대={barWas}, 팝업={popupWas}"); }
                var pinned = Held(popup); back = Until(() => RectOf(bar) == barWas && RectOf(popup) == popupWas, 10000); Send(Key(0x1B)); Gone(500);
                Check(moved >= 0 && back >= 0 && pinned, $"다른 위젯을 피해 막대가 옮겨 가면 열린 팝업도 따라가고, 돌아오면 함께 돌아온다 (따라감 {moved:0}ms, 돌아옴 {back:0}ms, 포커스 유지={pinned})");
            }

            // 올라간 위젯의 메뉴로 막대를 껐다 켠다. WinForms의 TopMost 속성이 있으면 다시 보이는 막대가 전경을 가져간다.
            if (Wants("toggle"))
            {
                bool Toggle(bool show) { ClickAt(blank, widget, right: true); return PickMenu("작업 표시줄 위젯 보이기 / 숨기기") && Until(() => TaskbarHost.IsWindowVisible(bar) == show, 3000) >= 0; }
                UseOther(); Raise(); Thread.Sleep(320); var off = Toggle(false); Thread.Sleep(300); var stayed = Up(); var on = Toggle(true); Thread.Sleep(700); var still = Up(); var focus = FocusOf(0);
                Check(off && stayed && on && still && Within(widget, focus), $"올라간 위젯의 메뉴로 막대를 껐다 켜도 위젯이 전경과 키보드를 지킨다 (끔={off}, 켬={on}, 올라간 채={still}, 전경={Name(TaskbarHost.GetForegroundWindow())}, 키보드={Name(focus)})");
                Send(Key(0x1B)); var back = BackTo(other); Check(back >= 0 && KeyReachesOther(), $"그 뒤 되돌리면 쓰던 앱이 키를 받는다 (전경={Name(TaskbarHost.GetForegroundWindow())})");
                // 위젯이 올라간 채로 막대의 메뉴를 열어 막대를 숨긴다. 전경인 막대가 숨을 때 Windows에 맡기면 방금 내려간 위젯이 키보드를 쥔다.
                UseOther(); Raise(); Thread.Sleep(320); OpenBarMenu(); Until(Down, 1000); Thread.Sleep(100); var held = Held(bar); off = PickMenu("작업 표시줄 위젯 보이기 / 숨기기") && Until(() => !TaskbarHost.IsWindowVisible(bar), 3000) >= 0; Thread.Sleep(300); var after = Name(TaskbarHost.GetForegroundWindow()); var typed = KeyReachesOther();
                Check(held && off && typed, $"위젯이 올라간 채로 막대의 메뉴에서 막대를 숨기면 쓰던 앱이 키를 받는다 (막대가 전경이었음={held}, 숨음={off}, 전경={after})");
                UseOther(); PostToBar(); Until(() => Within(widget, At(blank)), 1000); Toggle(true);
                // 막대는 3초마다 자리를 다시 확인한다. 숨은 막대의 확인이 메뉴로 연 팝업을 닫으면 안 된다.
                UseOther(); Raise(); Thread.Sleep(320); off = Toggle(false); ClickAt(blank, widget, right: true); PickMenu("사용량 상세·새로고침"); var shown = Until(() => (popup = Detail()) != IntPtr.Zero && Held(popup), 1500) >= 0;
                var lasts = shown && PopupStays(4000); if (shown) Send(Key(0x1B)); Gone(500); UseOther();
                // 누를 막대가 없으므로 숨은 막대에 메시지를 보내 위젯을 올리고, 그 메뉴로 막대를 되살린다.
                PostToBar(); Until(() => Within(widget, At(blank)), 1000); on = Toggle(true); UseOther(); Until(Down, 3000);
                Check(off && lasts && on, $"막대를 숨겨 둔 채 메뉴로 연 상세 팝업은 막대의 주기 점검이 돌아도 남는다 (열림={shown}, 4초 뒤 남음={lasts})");
                UseOther();
            }

            // 자동 숨김 작업 표시줄은 마우스가 팝업으로 옮겨 가면 내려간다. 막대는 숨어도 보고 있던 팝업은 남아야 한다.
            // 실제 작업 표시줄은 건드리지 않고, 막대를 이 프로세스에 따로 만들어 '내려갔다'는 점검 결과만 준다.
            if (Wants("autohide"))
            {
                var themes = ThemeEngine.Load(root); var real = TaskbarHost.Probe(WidgetScreen.Pick(null), false, Environment.ProcessId, null, true); UseOther();
                bool Open() => WindowsOf(Environment.ProcessId).Any(w => TitleOf(w) == "ADE Blue 사용량 상세");
                using var own = new TaskbarUsageBar(new UsageRefresher(root, data), [new("claude", "Claude")], new Dictionary<string, UsageReading>(), new HashSet<string>(), new(), null, themes, () => themes.Resolve(ThemeMode.Dark), WidgetSettings.Family(null), new ContextMenuStrip(), () => { });
                own.ApplySnapshot(real); var shown = own.Visible; own.ShowDetail(); var opened = Open();
                own.ApplySnapshot(real with { TaskbarVisible = false }); var kept = !own.Visible && Open();
                own.ApplySnapshot(real); own.ApplySnapshot(real with { FullscreenActive = true }); var closed = !own.Visible && !Open();
                Check(shown && opened && kept && closed, $"자동 숨김으로 작업 표시줄이 내려가도 열린 팝업은 남고, 전체 화면 앱이 뜨면 닫힌다 (열림={opened}, 내려간 뒤 남음={kept}, 전체 화면에서 닫힘={closed})");
                UseOther();
            }

            // 붙일 때 Windows가 묶은 입력 큐가 떼어도 남으면, 바탕화면 쪽 스레드가 올라간 위젯의 전경을 가져갈 수 있고 왕복마다 쌓인다.
            if (Wants("queue"))
            {
                if (only is not null) for (var i = 0; i < 5; i++) { Raise(); Thread.Sleep(80); Send(Key(0x1B)); Until(Down, 1000); Thread.Sleep(80); }
                Raise(); Thread.Sleep(100); var mine = TaskbarHost.GetWindowThreadProcessId(widget, out _); var shell = TaskbarHost.GetWindowThreadProcessId(desktop, out _);
                var shared = Within(widget, FocusOf(shell)); var links = 0; while (links < 1000 && Native.AttachThreadInput(mine, shell, false)) links++;
                Send(Key(0x1B)); Until(Down, 1000);
                Check(!shared && links == 0, $"올라간 위젯은 Explorer 바탕화면과 입력 큐를 나눠 쓰지 않는다 (함께 씀={shared}, 남은 묶음 {links}개)");
            }

            // Explorer가 다시 시작되면 위젯은 일반 창으로 남고 2초 점검이 다시 붙인다. 쓰는 중이면 붙이지 않아야 한다.
            if (Wants("orphan"))
            {
                // 부모를 없애도 부모 기준 좌표가 남는다. 왼쪽이나 위에 모니터가 더 있으면 그 자리가 화면 밖이라 제자리에 놓는다.
                void Loosen() { Native.SetParent(widget, IntPtr.Zero); Native.SetWindowLongPtr(widget, -16, new IntPtr(Native.GetWindowLongPtr(widget, -16).ToInt64() & ~0x40000000L)); Native.SetWindowPos(widget, IntPtr.Zero, home.Left, home.Top, 0, 0, 0x0015); }
                UseOther(); Loosen(); var healed = Until(Down, 4500);
                Check(healed >= 0, $"떨어져 나간 위젯을 2초 점검이 다시 붙인다 ({healed:0}ms)");
                // 검사 창이 덮지 않는 오른쪽 끝을 눌러 앞으로 가져온다. 누르기 전에 점검이 먼저 돌 수 있어 몇 번 되풀이한다.
                var edge = new Point(home.Right - 10, center.Y + 150); var held = false; watcher.Paused = true;
                for (var i = 0; i < 5 && !held; i++)
                {
                    Thread.Sleep(300); Loosen();
                    if (Until(() => Within(widget, At(edge)), 300) >= 0) { ClickAt(edge, widget); held = Until(Up, 300) >= 0; }
                    Say($"떼어 냄 {i + 1}: 누를 자리의 창={Name(At(edge))}, 전경 얻음={held}");
                }
                watcher.Paused = false; Thread.Sleep(4300); var stays = Up(); UseOther(); var again = Until(Down, 4500);
                Check(held && stays && again >= 0 && KeyReachesOther(), $"떨어져 나간 위젯을 쓰는 동안에는 다시 붙이지 않고, 다른 앱으로 옮겨 가면 붙인다 (전경 얻음={held}, 점검 두 번 뒤 남음={stays}, {again:0}ms 뒤 붙음)");
            }

            watcher.Dispose();
            Check((watcher.Samples > 1000 || only?.All(phase => phase is "screen" or "notodo" or "stale") == true) && watcher.HiddenForeground == 0, $"F5 실패 A(전경이라고 답하는데 보이지 않음) {watcher.HiddenForeground}건 / 표본 {watcher.Samples:N0}개");
            Check(watcher.HiddenKeyboard == 0 && watcher.Handover == swapped && watcher.LongestHandover <= 20, $"F5 실패 B(보이지 않는 위젯이 키보드를 쥠) {watcher.HiddenKeyboard}건 / 표본 {watcher.Samples:N0}개{(watcher.Handover > 0 ? $", 관제 창이 덮으며 키보드를 넘겨받는 순간 {watcher.Handover}개(최장 {watcher.LongestHandover:0.0}ms)" : "")}");
            if (steps > 0 || badSteps.Count > 0) Check(badSteps.Count == 0, $"F5 위젯이 스스로 남긴 단계 기록 {steps}개에 전경인데 보이지 않는 단계가 없다 {string.Join(" ", badSteps.Take(2))}");
            Check(win32Errors.Count == 0, $"떼고 붙이는 Win32 호출에 오류가 없다 {string.Join(" ", win32Errors.Take(2))}");
            Guard();
            if (Wants("screen")) Frames(home, BarAt, bar, other, new Point(home.Left - 250, home.Top + 800), ClickAt, Up, Down, Say, Check);
            Guard();
            // 할 일 출처를 설정하지 않은 설치. 막대 클릭이 할 일 위젯 대신 상세 팝업을 연다. 위젯을 다시 띄우므로 맨 뒤에 둔다.
            if (Wants("notodo"))
            {
                PostMessage(widget, 0x0010, 0, 0); if (!process.WaitForExit(5000)) process.Kill(entireProcessTree: true);
                File.Delete(runtime); File.Delete(Path.Combine(data, "priorities.json")); Launch(); UseOther();
                using var eye = new Watcher(widget, Center(RectOf(widget)), Name, clock);
                double Click() { ClickAt(BarAt(), bar); return Until(() => (popup = Detail()) != IntPtr.Zero && Held(popup), 1000); }
                var byClick = Click(); var kept = PopupStays(900); var lowered = Native.GetAncestor(widget, 1) == desktop;
                ClickAt(BarAt(), bar); var closed = Gone(500); MoveTo(new(BarAt().X + 30, BarAt().Y)); var again = Reopens(900);
                Check(byClick >= 0 && kept && lowered && closed >= 0 && !again, $"할 일 출처가 없으면 막대 클릭이 상세 팝업을 열고, 다시 누르면 닫힌다 (열기 {byClick:0.0}ms, 위젯은 바탕화면에 그대로={lowered}, 닫기 {closed:0.0}ms, 저절로 다시 열림={again})");
                UseOther(); MoveTo(otherAt); Thread.Sleep(80); Hover(); var hovered = popup; var passive = Held(other.Handle); var pin = Click(); var sameWindow = popup == hovered; MoveTo(otherAt); kept = Until(() => !TaskbarHost.IsWindowVisible(popup), 900) < 0;
                Send(Key(0x1B)); closed = Gone(500); var returned = Until(() => Held(other.Handle), 500) >= 0 && KeyReachesOther();
                Check(passive && pin >= 0 && sameWindow && kept && closed >= 0 && returned, $"호버로 열린 팝업은 막대를 누르면 닫히지 않고 그대로 고정된다 (호버 때 전경은 다른 앱={passive}, 같은 창={sameWindow}, 마우스가 떠나도 남음={kept}, Esc 뒤 앱이 키를 받음={returned})");
                Click(); ClickAt(otherAt, other.Handle); closed = Gone(500);
                Check(closed is >= 0 and <= LimitMs && Held(other.Handle), $"고정된 팝업은 다른 앱을 누르면 닫힌다 ({closed:0.0}ms)");
                eye.Dispose(); lock (eye.Lines) log.AppendLine("할 일 출처 없는 설치").AppendJoin('\n', eye.Lines).AppendLine();
                Check(eye.Samples > 1000 && eye.HiddenForeground + eye.HiddenKeyboard + eye.Handover == 0, $"F5 할 일 출처가 없는 설치에서도 실패 A {eye.HiddenForeground}건, 실패 B {eye.HiddenKeyboard}건 / 표본 {eye.Samples:N0}개");
            }
            Guard();
            // 낡은 값으로 켜진 위젯은 1분 타이머가 그 공급자만 스스로 새로 읽는다. 막대를 꺼 둔 설치에는 새로고침 단추도 없어 이 길뿐이다.
            // 입력을 쓰지 않고 1분을 기다리므로 사용자가 만졌는지 보지 않게 맨 뒤에 둔다.
            if (Wants("stale"))
            {
                PostMessage(widget, 0x0010, 0, 0); if (!process.WaitForExit(5000)) process.Kill(entireProcessTree: true);
                File.Delete(runtime); WriteUsage(data, 30);
                // 조회 스크립트 자리에 놓는 가짜. 불린 횟수를 적고, 실제 스크립트처럼 새 값을 게시한다.
                foreach (var id in new[] { "claude", "agy" })
                {
                    File.Copy(Path.Combine(data, $"usage-{id}.json"), Path.Combine(data, $"next-{id}.json"));
                    File.WriteAllText(Path.Combine(fixture, $"Refresh-{id}Usage.ps1"), $"param([string]$DataDirectory)\nAdd-Content -LiteralPath \"$DataDirectory/{id}.ran\" -Value 1\nMove-Item -LiteralPath \"$DataDirectory/next-{id}.json\" -Destination \"$DataDirectory/usage-{id}.json\" -Force");
                }
                WriteUsage(data, 12, claudeAgeHours: 10); Configure(fixture, usage: true, bar: false);
                int Ran(string id) { var path = Path.Combine(data, id + ".ran"); return File.Exists(path) ? File.ReadAllLines(path).Length : 0; }
                string? Painted() => Status() is { } s && s.GetProperty("paintedUsageHash").GetString() is { } hash && hash == s.GetProperty("usageHash").GetString() ? hash : null;
                // 그사이 사용자가 연 터미널은 세지 않는다. 조회 셸의 창은 제목이 pwsh.exe의 경로다.
                List<IntPtr> Consoles() { var found = new List<IntPtr>(); EnumWindows((w, _) => { if (TaskbarHost.IsWindowVisible(w) && ClassOf(w) is "ConsoleWindowClass" or "CASCADIA_HOSTING_WINDOW_CLASS" && TitleOf(w).Contains("pwsh.exe")) found.Add(w); return true; }, IntPtr.Zero); return found; }
                var known = Consoles(); var flashed = 0; process = Process.Start(start)!; string? was = null;
                if (Until(() => (was = Painted()) is not null, 15000) < 0) throw new Exception("막대를 끈 위젯이 사용량을 그리기까지 15초를 넘김");
                var barless = Current().GetProperty("taskbar").ValueKind == JsonValueKind.Null && Ran("claude") == 0;
                var renewed = Until(() => { Thread.Sleep(15); flashed += Consoles().Count(w => !known.Contains(w)); return Painted() is { } hash && hash != was; }, 75000); Thread.Sleep(1500);
                Check(barless && renewed >= 0 && Ran("claude") == 1 && Ran("agy") == 0 && flashed == 0, $"막대를 끈 위젯이 10시간 전 값으로 켜져도 스스로 새로 읽어 {renewed / 1000:0}초 뒤 새 값을 그린다 (막대 없음={barless}, 낡은 Claude {Ran("claude")}번, 새 값인 AGY {Ran("agy")}번 조회, 콘솔 창 {flashed}번 보임)");
            }
        }
        catch (Interrupted stop) { Console.WriteLine("실행 안 함: " + stop.Message); return NotRun; }
        // 앞선 단계가 실패해 더 나아가지 못했으면 그 실패부터 알린다.
        catch (Exception e) when (problems.Count > 0) { throw new Exception(string.Join(" || ", problems) + " || 중단: " + e.Message, e); }
        finally
        {
            watcher?.Dispose();
            if (process is { HasExited: false })
            {
                foreach (var w in WindowsOf(process.Id, all: true).Where(w => TextOf(w) == "ADE Blue")) PostMessage(w, 0x0010, 0, 0);
                try { if (JsonDocument.Parse(Program.ReadShared(Path.Combine(fixture, "data", "runtime.json"))).RootElement.GetProperty("window").GetInt64() is var w and not 0) PostMessage(new IntPtr(w), 0x0010, 0, 0); } catch { }
                if (!process.WaitForExit(5000)) process.Kill(entireProcessTree: true);
            }
            if (Native.IsWindow(before)) TaskbarHost.SetForegroundWindow(before);
            other?.Dispose(); SetCursorPos(cursor.X, cursor.Y); timeEndPeriod(1);
            if (watcher is not null) { log.AppendLine().AppendLine("전경·키보드·최상위·보임이 바뀐 순간"); lock (watcher.Lines) foreach (var line in watcher.Lines) log.AppendLine(line); }
            File.WriteAllText(Path.Combine(qa, "widget-raise.log"), log.ToString());
            for (var i = 0; i < 20; i++) try { Directory.Delete(fixture, true); break; } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Thread.Sleep(150); }
        }
        File.WriteAllText(Path.Combine(qa, "widget-raise.json"), JsonSerializer.Serialize(new { at = DateTimeOffset.Now, passed = problems.Count == 0, checks, problems }, Program.Json));
        foreach (var line in checks) Console.WriteLine("- " + line);
        if (problems.Count > 0) throw new Exception(string.Join(" || ", problems));
        return 0;
    }

    // 클릭 뒤의 화면을 되풀이해 찍는다. 검사 창 왼쪽에는 DWM 축소판으로 진짜 바탕화면의 위젯 자리를 비춰, 가려져 있어도
    // 위젯이 한쪽에서 사라지고 다른 쪽에 나타나는 틈을 잰다. 축소판에는 사용자의 바탕화면이 비치므로 그림을 저장하지 않는다.
    static void Frames(Rectangle home, Func<Point> barAt, IntPtr bar, OtherApp other, Point otherAt, Action<Point, IntPtr, bool, int> click, Func<bool> up, Func<bool> down, Action<string> say, Action<bool, string> check)
    {
        var above = new Rectangle(home.Left + 24, home.Top + 220, 360, 300);
        Native.GetWindowRect(other.Handle, out var frame); var origin = new Native.Point(); Native.ScreenToClient(other.Handle, ref origin);
        var mirror = new Rectangle(frame.Left + 60, above.Top, above.Width, above.Height);
        var shell = Native.GetShellWindow(); Native.GetWindowRect(shell, out var desk);
        static Native.Rect Edges(Rectangle r, int dx, int dy) => new() { Left = r.Left + dx, Top = r.Top + dy, Right = r.Right + dx, Bottom = r.Bottom + dy };
        var look = new ThumbnailLook { Flags = 0x0F, Opacity = 255, Visible = 1, Target = Edges(mirror, origin.X, origin.Y), Source = Edges(above, -desk.Left, -desk.Top) };
        if (DwmRegisterThumbnail(other.Handle, shell, out var thumbnail) != 0 || DwmUpdateThumbnailProperties(thumbnail, ref look) != 0) throw new Exception("바탕화면 축소판을 띄우지 못함");
        Thread.Sleep(300);
        var area = Rectangle.Union(mirror, above);
        List<(double Ms, Bitmap Image)> Shoot(int ms)
        {
            var list = new List<(double, Bitmap)>(); var at = Stopwatch.StartNew();
            while (at.ElapsedMilliseconds < ms)
            {
                var image = Capture(area); list.Add((at.Elapsed.TotalMilliseconds, image));
            }
            return list;
        }
        int[] Pixels(Bitmap image, Rectangle part) { part.Offset(-area.X, -area.Y); return PixelsOf(image, part); }
        var gaps = new Dictionary<bool, List<double>> { [true] = [], [false] = [] }; var shown = new List<double>(); var half = 0; var blind = 0;
        for (var i = 0; i < 12; i++)
        {
            var raise = i % 2 == 0;
            Bitmap Still() { var some = Shoot(20); foreach (var s in some.SkipLast(1)) s.Image.Dispose(); return some[^1].Image; }
            using var first = Still();
            if (raise) click(barAt(), bar, false, 1); else click(otherAt, other.Handle, false, 1);
            var shots = Shoot(200); Until(raise ? up : down, 1000); Thread.Sleep(250); using var last = Still();
            (double Left, double Came, int Half, bool Differs) Track(Rectangle part)
            {
                int[] a = Pixels(first, part), b = Pixels(last, part);
                var seen = shots.Select(s => { var p = Pixels(s.Image, part); return (s.Ms, Old: Same(p, a) >= 0.99, New: Same(p, b) >= 0.99); }).ToArray();
                return (seen.Where(s => !s.Old).Select(s => s.Ms).DefaultIfEmpty(-1).First(), seen.Where(s => s.New).Select(s => s.Ms).DefaultIfEmpty(-1).First(), seen.Count(s => !s.Old && !s.New), Same(a, b) < 0.9);
            }
            var there = Track(above); var desktop = Track(mirror);
            if (!there.Differs || !desktop.Differs || there.Came < 0 || desktop.Came < 0) blind++;
            half += there.Half + desktop.Half;
            if (raise) shown.Add(there.Came);
            gaps[raise].Add(Math.Max(0, raise ? there.Came - desktop.Left : desktop.Came - there.Left));
            say($"화면 {(raise ? "올리기" : "되돌리기")}: 위에 나타남·걷힘 {there.Came:0.0}ms, 바탕화면에서 사라짐·돌아옴 {desktop.Came:0.0}ms, 덜 그려진 화면 {there.Half + desktop.Half}장, 어느 쪽에도 없는 틈 {gaps[raise][^1]:0.0}ms");
            foreach (var s in shots) s.Image.Dispose();
        }
        DwmUnregisterThumbnail(thumbnail);
        check(blind == 0 && half == 0, $"화면: 올린 위젯이 {shown.Min():0}~{shown.Max():0}ms에 완성된 채로 나타나고 덜 그려진 화면이 {half}장이다");
        check(gaps.Values.SelectMany(g => g).Max() <= 50, $"화면: 바탕화면이 보일 때 위젯이 어느 쪽에도 없는 틈이 올리기 {gaps[true].Min():0}~{gaps[true].Max():0}ms, 되돌리기 {gaps[false].Min():0}~{gaps[false].Max():0}ms다");
    }

    static string? WaitForQuietDesk()
    {
        var wait = Stopwatch.StartNew(); var why = "";
        while (wait.ElapsedMilliseconds < 60000)
        {
            var last = new LastInput { Size = 8 }; GetLastInputInfo(ref last);
            var foreground = TaskbarHost.GetForegroundWindow();
            why = foreground == IntPtr.Zero || ClassOf(foreground) is "LockScreenInputOcclusionFrame" or "LockScreenBackstopFrame" ? "화면이 잠겨 있음"
                : TaskbarHost.IsFullscreenCovering(IntPtr.Zero, TaskbarHost.MonitorBoundsFor(WidgetScreen.Pick(null)), false) ? "전체 화면 앱이 떠 있음"
                : unchecked((uint)Environment.TickCount - last.Tick) < 3000 ? "사용자가 쓰는 중" : "";
            if (why.Length == 0) return null;
            Thread.Sleep(300);
        }
        return why;
    }

    // 지인의 설치처럼 임시 폴더에 실행 파일과 설정을 놓는다. ADE 폴더가 없어 '작업 시작'이 잘못 눌려도 콘솔은 뜨지 않고 관제 창만 뜬다.
    static string Install(string root, string fixture)
    {
        var from = AppContext.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
        foreach (var file in Directory.EnumerateFiles(from, "*", SearchOption.AllDirectories))
        {
            var name = Path.GetRelativePath(from, file);
            if (name.StartsWith("runner", StringComparison.OrdinalIgnoreCase)) continue;
            var to = Path.Combine(fixture, "app", name); Directory.CreateDirectory(Path.GetDirectoryName(to)!); File.Copy(file, to);
        }
        var data = Path.Combine(fixture, "data"); Directory.CreateDirectory(data); Directory.CreateDirectory(Path.Combine(fixture, "settings"));
        File.Copy(Path.Combine(root, "theme.json"), Path.Combine(fixture, "theme.json"));
        WriteUsage(data, 12); WriteTodo(data, fixture, 3);
        return data;
    }
    static void Configure(string fixture, bool usage, bool bar = true)
        => File.WriteAllText(Path.Combine(fixture, "settings", "settings.json"), "{\"port\":47999,\"runtimeDir\":\"runtime\"" + (usage ? ",\"widget\":{\"usage\":[{\"id\":\"claude\",\"label\":\"Claude\"},{\"id\":\"agy\",\"label\":\"AGY\"}]" + (bar ? "" : ",\"taskbar\":{\"enabled\":false}") + "}" : "") + "}");
    static void Publish(string path, string text) { File.WriteAllText(path + ".tmp", text); File.Move(path + ".tmp", path, true); }
    static void WriteUsage(string data, double used, double claudeAgeHours = 0)
    {
        var now = DateTimeOffset.Now;
        UsageWindow Window(string label, double percent, double hours) => new(label, percent, now.AddHours(hours).ToString("o"));
        foreach (var (id, windows) in new[] { ("claude", new[] { Window("5시간", used, 3), Window("주간", used + 5, 100), Window("Fable 주간", used + 2, 100) }), ("agy", [Window("5시간", used, 2), Window("주간", used + 9, 90)]) })
            Publish(Path.Combine(data, $"usage-{id}.json"), JsonSerializer.Serialize(new UsageReading(1, id, "subscription", "ok", now.AddHours(id == "claude" ? -claudeAgeHours : 0).ToString("o"), windows, "검사", id + "_cli_usage"), Program.Json));
    }
    static void WriteTodo(string data, string folder, int count)
        => Publish(Path.Combine(data, "priorities.json"), JsonSerializer.Serialize(new Snapshot(1, DateTimeOffset.Now.ToString("o"), "raise-test", "검사",
            Enumerable.Range(1, count).Select(i => new ActionItem($"예시 프로젝트 {i}", $"예시 할 일 {i}", "올리기 검사에 쓰는 가짜 항목", "next", "high", "검사", folder, null, "raise-" + i)).ToArray(), [], []), Program.Json));

    static List<IntPtr> WindowsOf(int process, bool all = false, bool tooltips = false)
    {
        var found = new List<IntPtr>();
        EnumWindows((w, _) => { TaskbarHost.GetWindowThreadProcessId(w, out var pid); if (pid == process && (all || TaskbarHost.IsWindowVisible(w)) && (tooltips || !ClassOf(w).Contains("tooltips"))) found.Add(w); return true; }, IntPtr.Zero);
        return found;
    }

    static AutomationElement? FindItem(IntPtr window, string name)
    {
        try { return AutomationElement.FromHandle(window).FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.NameProperty, name)); }
        // 닫히는 중인 메뉴나 그림자 창은 건너뛴다.
        catch (ElementNotAvailableException) { return null; }
    }

    // 조건이 참이 되기까지 걸린 ms. 넘기면 -1.
    static double Until(Func<bool> condition, int limitMs)
    {
        var at = Stopwatch.StartNew();
        while (at.ElapsedMilliseconds < limitMs) { if (condition()) return at.Elapsed.TotalMilliseconds; Thread.Sleep(0); }
        return -1;
    }
    static void Send(Input[] inputs)
    {
        if (SendInput((uint)inputs.Length, inputs, Marshal.SizeOf<Input>()) != inputs.Length) throw new Interrupted("입력을 넣지 못함(화면이 잠겼거나 권한이 더 높은 창이 앞에 있음)");
    }
    static Input[] Key(ushort key) => [new() { Type = 1, Data = new() { Key = new() { Key = key } } }, new() { Type = 1, Data = new() { Key = new() { Key = key, Flags = 2 } } }];
    static Input MouseAt(Point p, uint flags)
    {
        int left = GetSystemMetrics(76), top = GetSystemMetrics(77), width = GetSystemMetrics(78), height = GetSystemMetrics(79);
        return new() { Data = new() { Mouse = new() { X = (int)Math.Ceiling((p.X - left) * 65536.0 / width), Y = (int)Math.Ceiling((p.Y - top) * 65536.0 / height), Flags = flags | 0xC001 } } };
    }
    static Input[] Press(Point p) => [MouseAt(p, 0), MouseAt(p, 2)];
    static Input[] Release(Point p) => [MouseAt(p, 0), MouseAt(p, 4)];
    static Input[] Mouse(Point p, bool right, int times) => [MouseAt(p, 0), .. Enumerable.Repeat(new[] { MouseAt(p, right ? 8u : 2u), MouseAt(p, right ? 16u : 4u) }, times).SelectMany(x => x)];
}
