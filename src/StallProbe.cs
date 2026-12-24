using System.Collections.Concurrent;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;

namespace AdeBlue;

// 관제 스크롤이 끊기는 순간 어느 쪽이 멈췄는지 가리는 임시 계측. 관제 창이 전경인 동안에만 돌고,
// 100ms를 넘긴 창 응답과 50ms를 넘긴 UI 작업만 data/perf/host-날짜.jsonl에 적는다. 화면 쪽 짝은 ADE/public/perf-probe.js다.
// 원인을 찾으면 이 파일과 StallProbeTest.cs를 지우고, src에서 StallProbe와 stallProbe가 나오는 줄을 지운다.
sealed class StallProbe : IDisposable
{
    internal const int IntervalMs = 100, PingLimitMs = 100, HandlerLimitMs = 50;
    const uint PingTimeoutMs = 1500, AbortIfHung = 0x0002;
    const int FaultWindowMs = 1000;

    static StallProbe? current;

    readonly string directory;
    readonly Func<IntPtr> explorer;
    readonly ManualResetEventSlim wake = new(), stop = new();
    readonly ConcurrentQueue<(long At, string Name, double Ms)> handlers = new();
    readonly ProcessWatch processes = new();
    readonly List<string> lines = [];
    volatile bool active;
    volatile IntPtr host, monitor;
    IntPtr webview;
    Thread? thread;
    bool started;
    int ticks;

    internal StallProbe(string dataDirectory, Func<IntPtr> explorer)
    {
        directory = Path.Combine(dataDirectory, "perf");
        this.explorer = explorer;
        current = this;
    }

    internal int TestTicks => Volatile.Read(ref ticks);
    internal Thread? TestThread => thread;

    internal void Attach(Form form, Control widget)
    {
        form.Activated += (_, _) => Activate(widget.Handle, form.Handle);
        form.Deactivate += (_, _) => Deactivate();
        form.VisibleChanged += (_, _) => { if (!form.Visible) Deactivate(); };
        form.Disposed += (_, _) => Deactivate();
    }

    internal void Activate(IntPtr hostWindow, IntPtr monitorWindow)
    {
        if (stop.IsSet) return;
        host = hostWindow;
        monitor = monitorWindow;
        active = true;
        if (thread is null)
        {
            thread = new Thread(Run) { IsBackground = true, Name = "StallProbe" };
            thread.Start();
        }
        wake.Set();
    }

    internal void Deactivate() => active = false;

    // 계측이 쉬는 동안에는 시각도 재지 않는다.
    internal static Scope Measure(string name) => current is { active: true } probe ? new(probe, name) : default;

    internal readonly struct Scope : IDisposable
    {
        readonly StallProbe? probe;
        readonly string? name;
        readonly long start;
        internal Scope(StallProbe probe, string name) { this.probe = probe; this.name = name; start = Stopwatch.GetTimestamp(); }
        public void Dispose()
        {
            if (probe is null) return;
            var ms = Stopwatch.GetElapsedTime(start).TotalMilliseconds;
            if (ms <= HandlerLimitMs) return;
            probe.handlers.Enqueue((Now() - (long)ms, name!, ms));
            // 작업 도중 관제 창이 물러났어도 이 기록은 적고 쉰다.
            probe.wake.Set();
        }
    }

    static long Now() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    static uint ThreadOf(IntPtr window) => window == IntPtr.Zero ? 0 : TaskbarHost.GetWindowThreadProcessId(window, out _);

    void Run()
    {
        while (true)
        {
            wake.Wait();
            if (stop.IsSet) break;
            double? late = null;
            if (active)
            {
                var slept = Stopwatch.GetTimestamp();
                if (stop.Wait(IntervalMs)) break;
                late = Math.Max(0, Stopwatch.GetElapsedTime(slept).TotalMilliseconds - IntervalMs);
            }
            else
            {
                // 표시를 내린 뒤에 다시 본다. 그 사이의 활성화를 놓치면 다음 활성화까지 잠든다.
                wake.Reset();
                if (active || stop.IsSet) wake.Set();
            }
            Guard(() => Tick(late));
        }
        Guard(Flush);
    }

    // 계측의 실패(잠긴 파일, 가득 찬 디스크, 사라진 프로세스)가 위젯을 끝내지 않게 한다.
    static void Guard(Action work) { try { work(); } catch { } }

    void Tick(double? late)
    {
        if (late is { } selfLate && active)
        {
            Interlocked.Increment(ref ticks);
            if (monitor != IntPtr.Zero && (webview == IntPtr.Zero || !Native.IsChild(monitor, webview))) webview = FindWebView(monitor);
            if (!started)
            {
                started = true;
                Add(new { t = Now(), src = "host", kind = "startup" });
            }
            Ping("host", host, selfLate);
            Ping("explorer", explorer(), selfLate);
            Ping("webview", webview, selfLate);
        }
        Flush();
        if (active) processes.SampleIfOlderThan(FaultWindowMs);
    }

    void Ping(string target, IntPtr window, double selfLate)
    {
        if (window == IntPtr.Zero || !active || stop.IsSet) return;
        var at = Now();
        var start = Stopwatch.GetTimestamp();
        var answered = SendMessageTimeout(window, 0, IntPtr.Zero, IntPtr.Zero, AbortIfHung, PingTimeoutMs, out _) != IntPtr.Zero;
        var ms = Stopwatch.GetElapsedTime(start).TotalMilliseconds;
        if (ms > PingLimitMs) Add(new { t = at, src = "host", kind = "ping", target, ms = Math.Round(ms, 1), answered, selfLateMs = Math.Round(selfLate, 1) });
    }

    void Flush()
    {
        while (handlers.TryDequeue(out var item)) Add(new { t = item.At, src = "host", kind = "handler", name = item.Name, ms = Math.Round(item.Ms, 1) });
        if (lines.Count == 0) return;
        var (window, list) = processes.Read();
        var shared = JsonSerializer.Serialize(new { hostTid = ThreadOf(host), explorerTid = ThreadOf(explorer()), webviewTid = ThreadOf(webview), faultWindowMs = window, processes = list });
        var text = lines.ConvertAll(line => line[..^1] + "," + shared[1..]);
        // 쓰지 못한 줄은 버린다. 막힌 디스크 앞에서 메모리에 쌓지 않는다.
        lines.Clear();
        Directory.CreateDirectory(directory);
        File.AppendAllLines(Path.Combine(directory, $"host-{DateTime.Now:yyyy-MM-dd}.jsonl"), text);
    }

    void Add(object record) => lines.Add(JsonSerializer.Serialize(record));

    // WebView2는 위젯 프로세스에도 Chrome_WidgetWin 창을 하나 둔다. 화면을 그리는 쪽은 다른 프로세스의 창이다.
    internal static IntPtr FindWebView(IntPtr parent)
    {
        var found = IntPtr.Zero;
        var name = new StringBuilder(64);
        EnumChildWindows(parent, (window, _) =>
        {
            TaskbarHost.GetWindowThreadProcessId(window, out var pid);
            if (pid == Environment.ProcessId) return true;
            GetClassName(window, name, name.Capacity);
            if (!name.ToString().StartsWith("Chrome_WidgetWin_", StringComparison.Ordinal)) return true;
            found = window;
            return false;
        }, IntPtr.Zero);
        return found;
    }

    public void Dispose()
    {
        Interlocked.CompareExchange(ref current, null, this);
        active = false;
        stop.Set();
        wake.Set();
        // 응답을 기다리던 중이면 그 한 번이 끝난 뒤 스스로 끝난다. 위젯 종료를 붙잡지 않는다.
        thread?.Join(200);
    }

    // 위젯과 그 아래 WebView2 프로세스들의 우선순위, 워킹셋, 앞선 표본 뒤에 늘어난 페이지 폴트.
    sealed class ProcessWatch
    {
        const int TreeRefreshMs = 10_000;
        List<(int Pid, string Name)> tree = [];
        long treeAt = long.MinValue / 2, sampledAt;
        Dictionary<int, uint> faults = [];

        internal void SampleIfOlderThan(int ms) { if (Environment.TickCount64 - sampledAt >= ms) Read(); }

        internal (long WindowMs, List<object> Processes) Read()
        {
            var now = Environment.TickCount64;
            if (now - treeAt >= TreeRefreshMs) { tree = Tree(); treeAt = now; }
            var window = faults.Count == 0 ? 0 : now - sampledAt;
            var next = new Dictionary<int, uint>();
            var list = new List<object>();
            foreach (var (pid, name) in tree)
            {
                var process = OpenProcess(0x1000, false, pid);
                if (process == IntPtr.Zero) continue;
                try
                {
                    var memory = new MemoryCounters { Size = (uint)Marshal.SizeOf<MemoryCounters>() };
                    if (!K32GetProcessMemoryInfo(process, ref memory, memory.Size)) continue;
                    next[pid] = memory.PageFaultCount;
                    list.Add(new
                    {
                        name, pid,
                        priorityClass = ((ProcessPriorityClass)GetPriorityClass(process)).ToString(),
                        workingSet64 = (long)memory.WorkingSetSize,
                        pageFaults = faults.TryGetValue(pid, out var before) ? unchecked(memory.PageFaultCount - before) : (uint?)null,
                    });
                }
                finally { CloseHandle(process); }
            }
            (faults, sampledAt) = (next, now);
            return (window, list);
        }

        static List<(int, string)> Tree()
        {
            var found = new List<(int Pid, string Name)> { (Environment.ProcessId, "AdeBlue") };
            var others = new List<(int Pid, int Parent)>();
            var snapshot = CreateToolhelp32Snapshot(0x2, 0);
            if (snapshot == new IntPtr(-1)) return found;
            try
            {
                var entry = new ProcessEntry { Size = (uint)Marshal.SizeOf<ProcessEntry>() };
                for (var more = Process32First(snapshot, ref entry); more; more = Process32Next(snapshot, ref entry))
                    if (string.Equals(entry.File, "msedgewebview2.exe", StringComparison.OrdinalIgnoreCase)) others.Add(((int)entry.Pid, (int)entry.ParentPid));
            }
            finally { CloseHandle(snapshot); }
            for (var i = 0; i < found.Count; i++)
                foreach (var (pid, _) in others.Where(other => other.Parent == found[i].Pid)) found.Add((pid, "msedgewebview2"));
            return found;
        }
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct ProcessEntry
    {
        public uint Size, Usage, Pid;
        public IntPtr HeapId;
        public uint ModuleId, Threads, ParentPid;
        public int Priority;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string File;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct MemoryCounters
    {
        public uint Size, PageFaultCount;
        public nuint PeakWorkingSetSize, WorkingSetSize, PeakPagedPool, PagedPool, PeakNonPagedPool, NonPagedPool, Pagefile, PeakPagefile;
    }
    delegate bool EnumProc(IntPtr window, IntPtr state);
    [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW", SetLastError = true)] static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr w, IntPtr l, uint flags, uint timeoutMs, out IntPtr result);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumProc callback, IntPtr state);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder text, int size);
    [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", EntryPoint = "Process32FirstW", CharSet = CharSet.Unicode)] static extern bool Process32First(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32.dll", EntryPoint = "Process32NextW", CharSet = CharSet.Unicode)] static extern bool Process32Next(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")] static extern uint GetPriorityClass(IntPtr process);
    [DllImport("kernel32.dll")] static extern bool K32GetProcessMemoryInfo(IntPtr process, ref MemoryCounters counters, uint size);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
}
