using System.Diagnostics;
using System.Reflection;
using System.Text.Json;

namespace AdeBlue;

// UI 스레드를 멈추지 않게 하는 세 가지를 본다: 동기화 폴더 확인의 백그라운드 이전(TodoCloudSync), 새로고침 알림 병합(PostDataRefresh), 멈춤 계측(StallProbe).
// 화면 밖에 투명한 관제 창을 잠깐 만든다. 전경을 가져가지 않는다.
static class StallProbeTest
{
    internal static void Run(string root)
    {
        var temp = Path.Combine(Path.GetTempPath(), "adeblue-stall-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(temp);
        var checks = new List<string>();
        Exception? failure = null;
        void Assert(bool ok, string name) { if (!ok) throw new Exception(name); checks.Add(name); }
        try
        {
            CloudSync(Path.Combine(temp, "cloud"), Assert);
            DataRefresh(root, Path.Combine(temp, "refresh"), Assert);
            Probe(Path.Combine(temp, "probe"), Assert);
            RealWebView(root, Path.Combine(temp, "webview"), Assert);
        }
        catch (Exception error) { failure = error; }
        Directory.CreateDirectory(Path.Combine(root, "qa"));
        File.WriteAllText(Path.Combine(root, "qa", "stall-probe-tests.json"), JsonSerializer.Serialize(new { passed = failure is null, checks, failure = failure?.ToString() }, Program.Json));
        for (var i = 0; i < 15 && Directory.Exists(temp); i++) try { Directory.Delete(temp, true); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Thread.Sleep(200); }
        if (failure is not null) Environment.ExitCode = 1;
    }

    static bool Until(Func<bool> done, int ms = 5000, bool pump = false)
    {
        for (var watch = Stopwatch.StartNew(); watch.ElapsedMilliseconds < ms;)
        {
            if (done()) return true;
            if (pump) Application.DoEvents();
            Thread.Sleep(5);
        }
        return done();
    }
    static void Pump(int ms) => Until(() => false, ms, pump: true);
    static double Took(Action work) { var watch = Stopwatch.StartNew(); work(); return watch.Elapsed.TotalMilliseconds; }

    static void CloudSync(string root, Action<bool, string> assert)
    {
        var data = Path.Combine(root, "data");
        var drive = Path.Combine(root, "drive");
        foreach (var folder in new[] { data, drive, Path.Combine(root, "todo-sync") }) Directory.CreateDirectory(folder);
        var todo = Path.Combine(data, "priorities.json");
        File.WriteAllText(todo, "{\"schemaVersion\":1,\"userActions\":[]}");
        var calls = Path.Combine(root, "todo-sync", "calls.log");
        File.WriteAllText(Path.Combine(root, "todo-sync", "todo-overrides.mjs"),
            "import fs from 'node:fs';fs.appendFileSync(import.meta.dirname+'/calls.log',process.argv[2]+'\\n');console.log('{\"inbox\":{\"status\":\"ok\"},\"cloudExport\":{\"status\":\"ok\"}}');");
        int Calls() { try { return File.ReadAllLines(calls).Length; } catch (IOException) { return 0; } }
        TodoCloudSync Create() => new(root, data, null, todo, drive, false, _ => { });

        using (var release = new ManualResetEventSlim())
        using (var entered = new ManualResetEventSlim())
        {
            var sync = Create();
            FileSystemWatcher? made = null;
            var attempts = 0;
            var worker = 0;
            var closed = false;
            sync.TestWatcherCreated = watcher =>
            {
                made = watcher;
                watcher.Disposed += (_, _) => closed = true;
                Interlocked.Increment(ref attempts);
                worker = Environment.CurrentManagedThreadId;
                entered.Set();
                release.Wait();
            };
            var start = Took(sync.Start);
            assert(entered.Wait(5000) && worker != Environment.CurrentManagedThreadId, "동기화 폴더 감시기는 다른 스레드에서 만든다");
            var ticks = Took(() => { for (var i = 0; i < 20; i++) sync.EnsureWatchersAndFallbackSync(); });
            assert(start < 100 && ticks < 100, $"폴더 확인이 묶여 있어도 Start와 1분 주기 확인이 바로 돌아온다({start:0}ms, 20회 {ticks:0}ms)");
            assert(Until(() => Calls() == 1), "감시기가 묶여 있어도 시작할 때의 강제 동기화는 한다");
            assert(attempts == 1 && !sync.TestWatching, "묶여 있는 동안의 주기 확인은 겹쳐 돌지 않는다");
            var dispose = Took(sync.Dispose);
            assert(dispose < 100 && !closed, $"묶여 있는 확인을 기다리지 않고 닫는다({dispose:0}ms)");
            release.Set();
            assert(Until(() => closed) && !made!.EnableRaisingEvents && !sync.TestWatching, "닫힌 뒤에 완성된 감시기는 등록하지 않고 바로 버린다");
        }

        File.Delete(calls);
        var closedWatchers = 0;
        var live = Create();
        live.TestWatcherCreated = watcher => watcher.Disposed += (_, _) => Interlocked.Increment(ref closedWatchers);
        live.Start();
        assert(Until(() => live.TestWatching && Calls() == 1), "평소에는 감시기를 등록하고 한 번 동기화한다");
        // 동기화를 마친 표시(도장)를 찍기 전에 파일을 넣으면 그 변경까지 본 것으로 적힌다.
        Thread.Sleep(500);
        File.WriteAllText(Path.Combine(drive, "ADE Blue 요청함.json"), "{}");
        assert(Until(() => Calls() == 2), "요청함 파일이 생기면 감시기가 동기화를 부른다");
        Thread.Sleep(500);
        File.WriteAllText(Path.Combine(drive, "ADE Next 요청함 (1).json"), "{}");
        assert(Until(() => Calls() == 3), "예전 이름의 요청함 파일도 감시기가 동기화를 부른다");
        assert(new[] { "ADE Blue 요청함.json", "ADE Blue 요청함 (2).json", "ade next 요청함.json" }.All(TodoCloudSync.IsInboxFileName) &&
            !new[] { "ADE 요청함.json", "ADE Red 요청함.json", "ADE Blue 요청함 백업.json", "ADE Blue 할 일.json" }.Any(TodoCloudSync.IsInboxFileName), "요청함은 정식 이름과 예전 이름만 알아본다");
        Thread.Sleep(500);
        live.EnsureWatchersAndFallbackSync();
        Thread.Sleep(900);
        assert(Calls() == 3, "바뀐 것이 없으면 주기 확인은 동기화하지 않는다");
        File.WriteAllText(todo, "{\"schemaVersion\":1,\"userActions\":[],\"summary\":\"changed\"}");
        live.EnsureWatchersAndFallbackSync();
        assert(Until(() => Calls() == 4), "놓친 변경은 주기 확인이 찾아 동기화한다");
        live.Dispose();
        assert(closedWatchers == 1 && !live.TestWatching, "닫으면 등록한 감시기를 버린다");

        // 닫는 순간과 등록하는 순간을 겹친다. 만든 감시기는 어느 순서로든 모두 버려져야 한다.
        int created = 0, disposed = 0;
        for (var i = 0; i < 200; i++)
        {
            var racing = Create();
            racing.TestWatcherCreated = watcher => { Interlocked.Increment(ref created); watcher.Disposed += (_, _) => Interlocked.Increment(ref disposed); Thread.SpinWait(i * 20); };
            racing.EnsureWatchersAndFallbackSync();
            Thread.SpinWait(i * 400);
            racing.Dispose();
        }
        assert(Until(() => Volatile.Read(ref created) == Volatile.Read(ref disposed)), $"닫기와 겹쳐도 감시기가 남지 않는다(만든 {created}, 버린 {disposed})");
        assert(created > 0, "겹치기 검사가 감시기를 실제로 만들었다");
    }

    static void DataRefresh(string root, string data, Action<bool, string> assert)
    {
        Directory.CreateDirectory(data);
        var todo = Path.Combine(data, "priorities.json");
        File.WriteAllText(todo, "{\"schemaVersion\":1,\"userActions\":[]}");
        using var widget = new Widget(root, true, data);
        widget.CreateControl();
        _ = widget.Handle;
        T Field<T>(string name) => (T)typeof(Widget).GetField(name, BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(widget)!;
        var redraws = 0;
        widget.Invalidated += (_, _) => redraws++;
        Pump(50);

        redraws = 0;
        widget.PostDataRefresh(pausedChanged: true);
        Pump(50);
        var once = redraws;
        assert(once > 0, "알림 하나는 화면을 다시 그린다");

        File.WriteAllText(Path.Combine(data, "paused"), "");
        File.WriteAllText(Path.Combine(data, "todo-refresh-status.json"), "{\"status\":\"error\",\"reason\":\"합친 알림\"}");
        File.WriteAllText(todo, "{\"schemaVersion\":1,\"summary\":\"합친 알림\",\"userActions\":[]}");
        redraws = 0;
        var callbacks = 0;
        widget.TestRefreshCallback = () => callbacks++;
        Parallel.For(0, 1000, i =>
        {
            if (i % 5 == 0) widget.PostDataRefresh(snapshotChanged: true);
            else if (i % 5 == 1) widget.PostDataRefresh(usageChanged: true);
            else if (i % 5 == 2) widget.PostDataRefresh(pausedChanged: true);
            else if (i % 5 == 3) widget.PostDataRefresh(refreshStatusChanged: true);
            else widget.PostDataRefresh(forceSnapshotReload: true);
        });
        assert(redraws == 0 && callbacks == 0, "알림은 UI 콜백에서만 처리한다");
        Pump(50);
        assert(callbacks == 1 && redraws == once, $"밀린 알림 1000개에 콜백 하나만 예약한다({callbacks}개)");
        assert(Field<bool>("paused") && Field<TodoRefreshStatus?>("todoRefreshStatus")?.Reason == "합친 알림" && Field<Snapshot?>("snapshot")?.Summary == "합친 알림",
            "합친 알림에 담긴 종류를 모두 다시 읽는다");

        // 콜백이 예약을 풀고 모은 것을 꺼내는 사이에 다른 스레드의 알림이 온 경우.
        widget.TestRefreshCallback = () =>
        {
            widget.TestRefreshCallback = null;
            File.Delete(Path.Combine(data, "paused"));
            Task.Run(() => widget.PostDataRefresh(pausedChanged: true)).Wait();
        };
        widget.PostDataRefresh(refreshStatusChanged: true);
        Pump(50);
        assert(!Field<bool>("paused"), "처리 도중에 온 알림이 빠지지 않는다");
    }

    sealed class FakeMonitor : Form
    {
        internal void Front(bool on) { if (on) OnActivated(EventArgs.Empty); else OnDeactivate(EventArgs.Empty); }
    }

    static List<JsonElement> Records(string data)
    {
        var folder = Path.Combine(data, "perf");
        if (!Directory.Exists(folder)) return [];
        return Directory.GetFiles(folder, "host-*.jsonl").SelectMany(file => Program.ReadShared(file).Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
            .Select(line => JsonDocument.Parse(line).RootElement.Clone()).ToList();
    }
    static string Text(JsonElement record, string name) => record.TryGetProperty(name, out var value) ? value.ToString() : "";

    static void Work(string name, int ms) { using var perf = StallProbe.Measure(name); Thread.Sleep(ms); }

    static void Probe(string data, Action<bool, string> assert)
    {
        Directory.CreateDirectory(data);
        using var widget = new Form { ShowInTaskbar = false };
        using var monitor = new FakeMonitor { ShowInTaskbar = false };
        _ = widget.Handle; _ = monitor.Handle;
        var probe = new StallProbe(data, () => IntPtr.Zero);
        probe.Attach(monitor, widget);
        Work("쉬는 중", 80);
        Pump(250);
        assert(probe.TestThread is null && Records(data).Count == 0, "관제 창이 전경이 되기 전에는 스레드도 기록도 없다");

        monitor.Front(true);
        Pump(500);
        var first = Records(data);
        assert(probe.TestTicks >= 2 && first.Count == 1 && Text(first[0], "kind") == "startup", "활성화하면 돌기 시작하고 기준선을 한 번 남긴다");
        var startup = first[0];
        var self = startup.GetProperty("processes")[0];
        assert(Text(self, "name") == "AdeBlue" && Text(self, "priorityClass") == "Normal" && self.GetProperty("workingSet64").GetInt64() > 1_000_000 && startup.GetProperty("hostTid").GetUInt32() > 0,
            "기준선에 우선순위, 워킹셋, 스레드 번호가 있다");

        Work("짧은 작업", 15);
        var before = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        Work("긴 작업", 400);
        assert(Until(() => Records(data).Count(r => Text(r, "kind") != "startup") >= 2, 3000, pump: true), "UI 멈춤을 기록한다");
        Pump(250);
        var stalls = Records(data).Where(r => Text(r, "kind") != "startup").ToList();
        assert(stalls.Count(r => Text(r, "kind") == "handler") == 1, "50ms를 넘긴 작업만 기록한다");
        var handler = stalls.Single(r => Text(r, "kind") == "handler");
        assert(Text(handler, "name") == "긴 작업" && handler.GetProperty("ms").GetDouble() is >= 390 and < 800 && Math.Abs(handler.GetProperty("t").GetInt64() - before) < 100, "작업 이름, 걸린 시간, 시작 시각을 적는다");
        var ping = stalls.First(r => Text(r, "kind") == "ping");
        assert(Text(ping, "target") == "host" && ping.GetProperty("ms").GetDouble() is > 100 and < 800 && ping.GetProperty("answered").GetBoolean() && ping.TryGetProperty("selfLateMs", out _) && ping.GetProperty("faultWindowMs").GetInt64() > 0
            && ping.GetProperty("processes")[0].GetProperty("pageFaults").ValueKind == JsonValueKind.Number, "창 응답 지연을 프로세스 상태와 함께 적는다");

        monitor.Front(false);
        Pump(250);
        var resting = probe.TestTicks;
        var written = Records(data).Count;
        Work("물러난 뒤", 80);
        Pump(500);
        assert(probe.TestTicks == resting && Records(data).Count == written && probe.TestThread!.ThreadState.HasFlag(System.Threading.ThreadState.WaitSleepJoin), "물러나면 측정과 기록을 멈추고 잠든다");
        monitor.Front(true);
        assert(Until(() => probe.TestTicks > resting, 2000, pump: true), "다시 전경이 되면 이어서 잰다");
        Pump(50);
        monitor.Front(false);
        monitor.Front(true);
        resting = probe.TestTicks;
        assert(Until(() => probe.TestTicks > resting + 1, 2000, pump: true), "잠깐 물러났다 돌아와도 잠든 채로 남지 않는다");

        var worker = probe.TestThread!;
        var closing = Took(probe.Dispose);
        assert(closing < 400 && worker.Join(2000), $"닫으면 스레드가 끝난다({closing:0}ms)");
        monitor.Front(true);
        written = Records(data).Count;
        Work("닫은 뒤", 80);
        assert(!worker.IsAlive && Records(data).Count == written, "닫은 뒤에는 다시 살아나지 않는다");

        var blocked = Path.Combine(data, "blocked");
        Directory.CreateDirectory(blocked);
        File.WriteAllText(Path.Combine(blocked, "perf"), "폴더 자리에 있는 파일");
        using var unwritable = new StallProbe(blocked, () => IntPtr.Zero);
        unwritable.Activate(widget.Handle, monitor.Handle);
        Work("쓰지 못하는 기록", 80);
        Pump(400);
        resting = unwritable.TestTicks;
        assert(resting > 0 && Until(() => unwritable.TestTicks > resting, 2000, pump: true), "기록 파일을 쓰지 못해도 계속 돈다");
    }

    static void RealWebView(string root, string data, Action<bool, string> assert)
    {
        Directory.CreateDirectory(data);
        Exception? failure = null;
        var tokens = ThemeEngine.Load(root).Resolve(ThemeMode.Dark);
        using var form = new AgentMonitor(root, tokens, profileDirectory: Path.Combine(data, "profile"), adePortOverride: 1)
        {
            StartPosition = FormStartPosition.Manual, WindowState = FormWindowState.Normal, Size = new Size(640, 480), Location = new Point(-32000, -32000),
            ShowInTaskbar = false, Opacity = 0, suppressActivation = true,
        };
        using var probe = new StallProbe(data, Native.FindDesktopHost);
        form.Shown += async (_, _) =>
        {
            try
            {
                await form.EnsureBrowserAsync();
                probe.Activate(form.Handle, form.Handle);
                await Task.Delay(400);
                Thread.Sleep(400);
                await Task.Delay(400);
                var window = StallProbe.FindWebView(form.Handle);
                TaskbarHost.GetWindowThreadProcessId(window, out var owner);
                assert(window != IntPtr.Zero && Process.GetProcessById((int)owner).ProcessName == "msedgewebview2", "관제 창 아래에서 WebView2 프로세스의 창을 찾는다");
                var records = Records(data);
                var stall = records.FirstOrDefault(r => Text(r, "kind") == "ping" && Text(r, "target") == "host");
                assert(stall.ValueKind == JsonValueKind.Object, "실제 관제 창의 멈춤을 기록한다");
                assert(stall.GetProperty("webviewTid").GetUInt32() > 0 && stall.GetProperty("explorerTid").GetUInt32() > 0 && stall.GetProperty("processes").EnumerateArray().Count(p => Text(p, "name") == "msedgewebview2") >= 2,
                    "WebView2와 탐색기의 스레드 번호, WebView2 프로세스들의 상태가 함께 남는다");
            }
            catch (Exception error) { failure = error; }
            finally { Application.ExitThread(); }
        };
        using var watchdog = new System.Windows.Forms.Timer { Interval = 20000 };
        watchdog.Tick += (_, _) => { failure ??= new TimeoutException("WebView2 준비 시간 초과"); Application.ExitThread(); };
        watchdog.Start();
        Application.Run(form);
        if (failure is not null) throw failure;
    }
}
