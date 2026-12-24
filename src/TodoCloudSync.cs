using System.ComponentModel;
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace AdeBlue;

sealed record DismissedTodoEntry(string Key, string Section, string Project, string Action, string? DismissedAt);

// 위젯 수동 완료/복원 및 로컬 ↔ 동기화 폴더(ADE Blue 할 일 / ADE Blue 요청함) 실시간 양방향 브리지.
// 변이·동기화는 node.exe todo-sync/todo-overrides.mjs를 SemaphoreSlim(1,1)으로 직렬 실행해 중복 프로세스와 레이스를 막는다.
sealed class TodoCloudSync : IDisposable
{
    const string OverridesFileName = "todo-overrides.json";
    // 정식 이름은 ADE Blue다. 클라우드의 Claude가 예전 안내대로 ADE Next 이름으로 쓴 요청도 읽는다. 정확한 이름은 아래 정규식이 가린다.
    const string InboxFilePattern = "ADE * 요청함*.json";
    static readonly Regex InboxFileRegex = new(@"^ADE (?:Blue|Next) 요청함(?: \(\d+\))?\.json$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    const int DebounceMs = 500;
    const int BridgeTimeoutMs = 30_000;

    readonly string root;
    readonly string dataDir;
    readonly string? settingsDir;
    readonly string? todoPath;
    readonly string? cloudFolder;
    readonly bool isolateCloud;
    readonly string scriptPath;
    readonly Action<bool> onStateChanged;
    readonly Action<string>? onNotice;
    readonly SemaphoreSlim gate = new(1, 1);
    readonly CancellationTokenSource lifetime = new();
    readonly object debounceLock = new();
    System.Threading.Timer? debounceTimer;
    readonly object watcherLock = new();
    FileSystemWatcher? inboxWatcher;
    volatile bool disposed;
    int fallbackBusy;
    int pendingSync;
    int forceNextSync;
    (DateTime MtimeUtc, long Length)? lastTodoStamp;
    string? lastInboxStamp;

    internal TodoCloudSync(
        string root,
        string dataDir,
        string? settingsDir,
        string? todoPath,
        string? cloudFolder,
        bool isolateCloud,
        Action<bool> onStateChanged,
        Action<string>? onNotice = null)
    {
        this.root = root;
        this.dataDir = dataDir;
        this.settingsDir = settingsDir;
        this.todoPath = todoPath;
        this.cloudFolder = isolateCloud ? null : cloudFolder;
        this.isolateCloud = isolateCloud;
        this.onStateChanged = onStateChanged;
        this.onNotice = onNotice;
        scriptPath = Path.Combine(root, "todo-sync", "todo-overrides.mjs");
    }

    internal bool CanRunBridge => todoPath is not null && File.Exists(scriptPath);
    bool HasCloudTarget => !isolateCloud && (cloudFolder is not null || (settingsDir is not null && File.Exists(Path.Combine(settingsDir, "todo-connector.json"))));

    internal static IReadOnlyList<DismissedTodoEntry> ReadDismissed(string dataDir, int maxCount = 10)
    {
        var path = Path.Combine(dataDir, OverridesFileName);
        if (!File.Exists(path)) return [];
        try
        {
            using var doc = JsonDocument.Parse(Program.ReadShared(path).TrimStart('\uFEFF'));
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return [];
            if (!doc.RootElement.TryGetProperty("dismissed", out var arr) || arr.ValueKind != JsonValueKind.Array) return [];
            var list = new List<DismissedTodoEntry>();
            foreach (var el in arr.EnumerateArray())
            {
                if (el.ValueKind != JsonValueKind.Object) continue;
                var key = Str(el, "key");
                var project = Str(el, "project");
                var action = Str(el, "action");
                if (key is null || project is null || action is null) continue;
                list.Add(new(key, Str(el, "section") ?? "user", project, action, Str(el, "dismissedAt")));
                if (list.Count >= maxCount) break;
            }
            return list;
        }
        catch { return []; }
    }

    static string? Str(JsonElement obj, string name)
        => obj.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(v.GetString()) ? v.GetString() : null;

    internal static bool IsInboxFileName(string? name)
        => !string.IsNullOrWhiteSpace(name) && InboxFileRegex.IsMatch(name.Normalize(NormalizationForm.FormC));

    static string? ReadInboxStamp(string? folder)
    {
        if (string.IsNullOrWhiteSpace(folder)) return null;
        try
        {
            if (!Directory.Exists(folder)) return null;
            var entries = new List<(string Name, long Ticks, long Length)>();
            foreach (var file in Directory.EnumerateFiles(folder, InboxFilePattern))
            {
                var name = Path.GetFileName(file);
                if (!IsInboxFileName(name)) continue;
                try
                {
                    var info = new FileInfo(file);
                    if (info.Exists) entries.Add((name.Normalize(NormalizationForm.FormC), info.LastWriteTimeUtc.Ticks, info.Length));
                }
                catch { }
            }
            if (entries.Count == 0) return null;
            entries.Sort((a, b) => StringComparer.OrdinalIgnoreCase.Compare(a.Name, b.Name));
            return string.Join("|", entries.Select(e => $"{e.Name}:{e.Ticks}:{e.Length}"));
        }
        catch { return null; }
    }

    static (DateTime MtimeUtc, long Length)? ReadStamp(string? filePath)
    {
        if (string.IsNullOrWhiteSpace(filePath)) return null;
        try
        {
            var info = new FileInfo(filePath);
            return info.Exists ? (info.LastWriteTimeUtc, info.Length) : null;
        }
        catch { return null; }
    }

    static string ResolveNodeExe()
    {
        foreach (var candidate in new[]
        {
            @"C:\Program Files\nodejs-lts\node.exe",
            @"C:\Program Files\nodejs\node.exe",
        })
        {
            if (File.Exists(candidate)) return candidate;
        }
        return "node.exe";
    }

    internal void Start()
    {
        if (disposed || !CanRunBridge) return;
        if (HasCloudTarget)
        {
            Interlocked.Exchange(ref forceNextSync, 1);
            ScheduleDebouncedSync(immediate: true);
        }
        CheckCloudInBackground(syncIfChanged: false);
    }

    // 로그온 직후 드라이브 미마운트·감시 오류에도 1분 주기마다 감시기를 재부착하고 누락된 변경을 보충한다.
    internal void EnsureWatchersAndFallbackSync()
    {
        if (disposed || !CanRunBridge) return;
        CheckCloudInBackground(syncIfChanged: true);
    }

    // 부르는 곳은 UI 스레드다. 동기화 드라이브(G:)는 존재 확인만으로도 몇 초씩 멈출 수 있어 폴더를 건드리는 일은 모두 백그라운드에서 한다.
    // 앞선 확인이 드라이브에 묶여 있으면 이번 주기는 건너뛴다. 스레드가 1분마다 하나씩 쌓이지 않는다.
    void CheckCloudInBackground(bool syncIfChanged)
    {
        if (Interlocked.Exchange(ref fallbackBusy, 1) != 0) return;
        _ = Task.Run(() =>
        {
            try
            {
                EnsureInboxWatcher();
                if (syncIfChanged && !disposed && HasCloudTarget && FilesChangedSinceLastSync()) ScheduleDebouncedSync(immediate: false);
            }
            finally { Interlocked.Exchange(ref fallbackBusy, 0); }
        });
    }

    internal void NotifyLocalTodoChanged()
    {
        if (disposed || !CanRunBridge || !HasCloudTarget) return;
        var current = ReadStamp(todoPath);
        lock (debounceLock)
        {
            if (current is not null && current == lastTodoStamp) return;
        }
        ScheduleDebouncedSync(immediate: false);
    }

    // 검사가 감시기를 만든 뒤 등록하기 전에 끼어드는 자리.
    internal Action<FileSystemWatcher>? TestWatcherCreated;
    internal bool TestWatching { get { lock (watcherLock) return inboxWatcher is not null; } }

    void EnsureInboxWatcher()
    {
        if (disposed || cloudFolder is null) return;
        lock (watcherLock) if (inboxWatcher is not null) return;
        FileSystemWatcher? watcher = null;
        var kept = false;
        try
        {
            if (!Directory.Exists(cloudFolder)) return;
            var created = watcher = new FileSystemWatcher(cloudFolder, InboxFilePattern)
            {
                NotifyFilter = NotifyFilters.FileName | NotifyFilters.LastWrite | NotifyFilters.Size,
            };
            var failed = false;
            void OnInboxEvent(string? name)
            {
                if (IsInboxFileName(name)) ScheduleDebouncedSync(immediate: false);
            }
            created.Created += (_, e) => OnInboxEvent(e.Name);
            created.Changed += (_, e) => OnInboxEvent(e.Name);
            created.Renamed += (_, e) => { if (IsInboxFileName(e.Name) || IsInboxFileName(e.OldName)) ScheduleDebouncedSync(immediate: false); };
            created.Error += (_, _) =>
            {
                lock (watcherLock)
                {
                    failed = true;
                    if (ReferenceEquals(inboxWatcher, created)) inboxWatcher = null;
                }
                Release(created);
            };
            created.EnableRaisingEvents = true;
            TestWatcherCreated?.Invoke(created);
            // 만드는 동안 위젯이 닫혔을 수 있다. Dispose도 같은 잠금에서 꺼내므로 어느 쪽이 먼저든 감시기가 남지 않는다.
            lock (watcherLock)
            {
                if (!disposed && !failed) { inboxWatcher = created; kept = true; }
            }
        }
        catch { }
        finally { if (!kept && watcher is not null) Release(watcher); }
    }

    static void Release(FileSystemWatcher watcher)
    {
        try { watcher.EnableRaisingEvents = false; } catch { }
        watcher.Dispose();
    }

    bool FilesChangedSinceLastSync()
    {
        var curTodo = ReadStamp(todoPath);
        var curInbox = cloudFolder is not null ? ReadInboxStamp(cloudFolder) : null;
        lock (debounceLock)
        {
            return curTodo != lastTodoStamp || curInbox != lastInboxStamp;
        }
    }

    void UpdateStamps(bool updateTodo, bool updateInbox)
    {
        var curTodo = updateTodo ? ReadStamp(todoPath) : null;
        var curInbox = updateInbox && cloudFolder is not null ? ReadInboxStamp(cloudFolder) : null;
        lock (debounceLock)
        {
            if (updateTodo) lastTodoStamp = curTodo;
            if (updateInbox) lastInboxStamp = curInbox;
        }
    }

    static (bool TodoOk, bool InboxOk, bool SnapshotUpdated) ParseSyncOutcome(string? output)
    {
        if (string.IsNullOrWhiteSpace(output)) return (false, false, false);
        try
        {
            using var doc = JsonDocument.Parse(output);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return (false, false, false);
            var inboxOk = true;
            var snapshotUpdated = false;
            if (root.TryGetProperty("inbox", out var inbox) && inbox.ValueKind == JsonValueKind.Object)
            {
                var st = Str(inbox, "status");
                if (st is "transient" or "error") inboxOk = false;
                if (inbox.TryGetProperty("hasTransient", out var ht) && ht.ValueKind == JsonValueKind.True) inboxOk = false;
                if (inbox.TryGetProperty("snapshotUpdated", out var su) && su.ValueKind == JsonValueKind.True) snapshotUpdated = true;
            }
            var todoOk = true;
            if (root.TryGetProperty("cloudExport", out var exp) && exp.ValueKind == JsonValueKind.Object)
            {
                if (Str(exp, "status") is "error" or "invalid") todoOk = false;
            }
            return (todoOk, inboxOk, snapshotUpdated);
        }
        catch { return (false, false, false); }
    }

    void ScheduleDebouncedSync(bool immediate)
    {
        if (disposed) return;
        Interlocked.Exchange(ref pendingSync, 1);
        lock (debounceLock)
        {
            if (disposed) return;
            debounceTimer ??= new System.Threading.Timer(_ => _ = DrainPendingSyncAsync(), null, Timeout.Infinite, Timeout.Infinite);
            debounceTimer.Change(immediate ? 50 : DebounceMs, Timeout.Infinite);
        }
    }

    async Task DrainPendingSyncAsync()
    {
        if (disposed || !CanRunBridge || !HasCloudTarget) return;
        while (!disposed && Interlocked.Exchange(ref pendingSync, 0) == 1)
        {
            try
            {
                await gate.WaitAsync(lifetime.Token);
                try
                {
                    if (disposed) return;
                    var forced = Interlocked.Exchange(ref forceNextSync, 0) == 1;
                    if (!forced && !FilesChangedSinceLastSync()) continue;
                    var output = await RunBridgeAsync(["sync"]);
                    var (todoOk, inboxOk, snapshotUpdated) = ParseSyncOutcome(output);
                    UpdateStamps(updateTodo: todoOk, updateInbox: inboxOk);
                    if (snapshotUpdated) onStateChanged(false);
                }
                finally { gate.Release(); }
            }
            catch (OperationCanceledException) { return; }
            catch { }
        }
    }

    internal void QueueDismiss(string section, ActionItem item, Action? onFinished = null)
    {
        if (disposed || !CanRunBridge) { onFinished?.Invoke(); return; }
        var sec = section == "에이전트가 이어갈 일" ? "agent" : "user";
        var args = new List<string> { "dismiss", "--section", sec, "--project", item.Project, "--action", item.Action };
        if (!string.IsNullOrWhiteSpace(item.ThreadId)) { args.Add("--thread-id"); args.Add(item.ThreadId); }
        _ = RunMutationAsync(args, onFinished);
    }

    internal void QueueRestore(string? key, bool all)
    {
        if (disposed || !CanRunBridge) return;
        var args = new List<string> { "restore" };
        if (all) args.Add("--all");
        else if (!string.IsNullOrWhiteSpace(key)) { args.Add("--key"); args.Add(key); }
        else return;
        _ = RunMutationAsync(args, null);
    }

    async Task RunMutationAsync(List<string> commandArgs, Action? onFinished)
    {
        var failed = true;
        try
        {
            await gate.WaitAsync(lifetime.Token);
            try
            {
                if (disposed) return;
                var output = await RunBridgeAsync(commandArgs);
                if (output is not null)
                {
                    failed = false;
                    var cloudOk = true;
                    try
                    {
                        using var doc = JsonDocument.Parse(output);
                        var status = Str(doc.RootElement, "status");
                        if (status is "no_source" or "invalid") failed = true;
                        if (status is "full" or "partial")
                        {
                            var reason = Str(doc.RootElement, "reason") ?? "일부 할 일은 구역 상한(10개)으로 복원하지 못했습니다.";
                            onNotice?.Invoke(reason);
                        }
                        if (doc.RootElement.TryGetProperty("cloudExport", out var exp) && exp.ValueKind == JsonValueKind.Object && Str(exp, "status") is "error" or "invalid")
                        {
                            cloudOk = false;
                        }
                    }
                    catch { failed = true; }
                    if (!failed) UpdateStamps(updateTodo: cloudOk, updateInbox: false);
                }
            }
            finally { gate.Release(); }
        }
        catch (OperationCanceledException) { return; }
        catch { failed = true; }
        finally
        {
            onFinished?.Invoke();
            if (!disposed) onStateChanged(failed);
        }
    }

    async Task<string?> RunBridgeAsync(List<string> commandArgs)
    {
        var psi = new ProcessStartInfo(ResolveNodeExe())
        {
            WorkingDirectory = root,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        psi.ArgumentList.Add(scriptPath);
        foreach (var a in commandArgs) psi.ArgumentList.Add(a);
        psi.ArgumentList.Add("--data-dir"); psi.ArgumentList.Add(dataDir);
        if (todoPath is not null) { psi.ArgumentList.Add("--todo-path"); psi.ArgumentList.Add(todoPath); }
        if (isolateCloud) { psi.ArgumentList.Add("--no-publish"); }
        else if (cloudFolder is not null) { psi.ArgumentList.Add("--cloud-folder"); psi.ArgumentList.Add(cloudFolder); }
        if (settingsDir is not null) { psi.ArgumentList.Add("--settings-dir"); psi.ArgumentList.Add(settingsDir); }

        Process? proc;
        try { proc = Process.Start(psi); }
        catch (Win32Exception) { return null; }
        if (proc is null) return null;

        using (proc)
        {
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
            timeoutCts.CancelAfter(BridgeTimeoutMs);
            var stdoutTask = proc.StandardOutput.ReadToEndAsync(timeoutCts.Token);
            var stderrTask = proc.StandardError.ReadToEndAsync(timeoutCts.Token);
            try
            {
                await proc.WaitForExitAsync(timeoutCts.Token);
                var stdout = await stdoutTask;
                _ = await stderrTask;
                return proc.ExitCode == 0 ? stdout.Trim() : null;
            }
            catch
            {
                try { if (!proc.HasExited) proc.Kill(entireProcessTree: true); } catch { }
                return null;
            }
        }
    }

    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        lifetime.Cancel();
        lock (debounceLock) { debounceTimer?.Dispose(); debounceTimer = null; }
        FileSystemWatcher? watcher;
        lock (watcherLock) { watcher = inboxWatcher; inboxWatcher = null; }
        if (watcher is not null) Release(watcher);
        gate.Dispose();
        lifetime.Dispose();
    }
}
