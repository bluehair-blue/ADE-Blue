using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

namespace AdeBlueRun;

// Windows 작업 스케줄러가 CUI 실행 파일(pwsh.exe)을 직접 실행하면 -WindowStyle Hidden을 해석하기 전
// 짧은 순간 콘솔 창이 나타난다. 이 WinExe(GUI 서브시스템) 실행기가 CREATE_NO_WINDOW로 지정된
// 예약 스크립트만 대신 실행하고 종료 코드를 작업 스케줄러에 그대로 전달한다.
static class Program
{
    readonly record struct TaskSpec(string ScriptFile, bool RequirePwsh);

    static readonly Dictionary<string, TaskSpec> Tasks = new(StringComparer.OrdinalIgnoreCase)
    {
        ["agy-usage"] = new("Refresh-AgyUsage.ps1", RequirePwsh: true),
        ["claude-usage"] = new("Refresh-ClaudeUsage.ps1", RequirePwsh: true),
        ["todo"] = new("Refresh-Todo.ps1", RequirePwsh: false),
    };

    static int Main(string[] args)
    {
        if (args.Length == 0) return 2;
        if (args.Length == 1 && string.Equals(args[0], "--self-test", StringComparison.Ordinal))
            return SelfTest();
        if (args.Length != 1 || !Tasks.TryGetValue(args[0], out var spec))
            return 2;

        var root = ResolveRoot(AppContext.BaseDirectory);
        if (root is null) return 3;

        var scriptPath = Path.Combine(root, spec.ScriptFile);
        if (!File.Exists(scriptPath)) return 3;

        var shell = ResolveShell(spec.RequirePwsh);
        if (shell is null) return 3;

        return RunHidden(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath], root);
    }

    internal static string? ResolveRoot(string startDir)
    {
        var current = new DirectoryInfo(Path.GetFullPath(startDir));
        for (var depth = 0; depth < 6 && current is not null; depth++, current = current.Parent)
        {
            if (File.Exists(Path.Combine(current.FullName, "Settings.ps1")) &&
                File.Exists(Path.Combine(current.FullName, "Publish-Usage.ps1")))
                return current.FullName;
        }
        return null;
    }

    // WindowsApps\pwsh.exe(App Execution Alias)는 파일을 열어 읽으면 실패하므로 File.Exists만 사용한다.
    internal static string? ResolveShell(bool requirePwsh)
    {
        var candidates = new List<string>();
        var pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
        foreach (var rawDir in pathEnv.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var dir = rawDir.Trim('"');
            if (dir.Length == 0 || !Path.IsPathRooted(dir)) continue;
            try { candidates.Add(Path.Combine(dir, "pwsh.exe")); } catch { }
        }

        var programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        if (!string.IsNullOrEmpty(programFiles))
        {
            candidates.Add(Path.Combine(programFiles, "PowerShell", "7", "pwsh.exe"));
            candidates.Add(Path.Combine(programFiles, "PowerShell", "7-preview", "pwsh.exe"));
        }
        var localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (!string.IsNullOrEmpty(localAppData))
            candidates.Add(Path.Combine(localAppData, "Microsoft", "WindowsApps", "pwsh.exe"));

        foreach (var candidate in candidates)
            if (File.Exists(candidate)) return candidate;

        if (requirePwsh) return null;

        var winPs = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "WindowsPowerShell", "v1.0", "powershell.exe");
        return File.Exists(winPs) ? winPs : null;
    }

    internal static int RunHidden(string executable, IReadOnlyList<string> arguments, string workingDirectory)
    {
        var info = new ProcessStartInfo(executable)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WindowStyle = ProcessWindowStyle.Hidden,
            WorkingDirectory = workingDirectory,
        };
        foreach (var arg in arguments) info.ArgumentList.Add(arg);

        try
        {
            using var process = Process.Start(info);
            if (process is null) return 1;
            process.WaitForExit();
            return process.ExitCode;
        }
        catch
        {
            return 1;
        }
    }

    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

    static bool IsConsoleWindow(IntPtr hWnd)
    {
        var cls = new StringBuilder(64);
        if (GetClassName(hWnd, cls, cls.Capacity) <= 0) return false;
        var name = cls.ToString();
        return string.Equals(name, "ConsoleWindowClass", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "CASCADIA_HOSTING_WINDOW_CLASS", StringComparison.OrdinalIgnoreCase);
    }

    static HashSet<IntPtr> SnapshotVisibleConsoleWindows()
    {
        var set = new HashSet<IntPtr>();
        EnumWindows((h, _) =>
        {
            if (IsWindowVisible(h) && IsConsoleWindow(h)) set.Add(h);
            return true;
        }, IntPtr.Zero);
        return set;
    }

    static (int ExitCode, List<string> NewConsoleWindows) RunAndWatchConsoleWindows(
        string executable, IReadOnlyList<string> arguments, string workingDirectory)
    {
        var baseline = SnapshotVisibleConsoleWindows();
        var seen = new List<string>();
        var info = new ProcessStartInfo(executable)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WindowStyle = ProcessWindowStyle.Hidden,
            WorkingDirectory = workingDirectory,
        };
        foreach (var arg in arguments) info.ArgumentList.Add(arg);

        using var process = Process.Start(info) ?? throw new Exception("Failed to start child process");
        while (!process.HasExited)
        {
            EnumWindows((h, _) =>
            {
                if (IsWindowVisible(h) && IsConsoleWindow(h) && !baseline.Contains(h))
                {
                    GetWindowThreadProcessId(h, out var pid);
                    var cls = new StringBuilder(64);
                    GetClassName(h, cls, cls.Capacity);
                    var entry = $"{cls}({pid})";
                    if (!seen.Contains(entry)) seen.Add(entry);
                }
                return true;
            }, IntPtr.Zero);
            Thread.Sleep(5);
        }
        process.WaitForExit();
        return (process.ExitCode, seen);
    }

    static int SelfTest()
    {
        try
        {
            void Check(bool ok, string message) { if (!ok) throw new Exception(message); }

            var root = ResolveRoot(AppContext.BaseDirectory);
            Check(root is not null, "Could not resolve ADE Blue root from " + AppContext.BaseDirectory);

            var shell = ResolveShell(requirePwsh: false);
            Check(shell is not null && File.Exists(shell), "Could not resolve PowerShell executable");

            // 1) 정상 종료 코드 0 및 새 가시 콘솔 창 0개 확인
            var okRun = RunAndWatchConsoleWindows(shell!, ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], root!);
            Check(okRun.ExitCode == 0, $"Expected exit 0, got {okRun.ExitCode}");
            Check(okRun.NewConsoleWindows.Count == 0, "Visible console window appeared: " + string.Join(", ", okRun.NewConsoleWindows));

            // 2) 비정상 종료 코드 전파 확인(conhost --headless는 0으로 삼킴)
            var failRun = RunAndWatchConsoleWindows(shell!, ["-NoProfile", "-NonInteractive", "-Command", "exit 7"], root!);
            Check(failRun.ExitCode == 7, $"Expected exit 7, got {failRun.ExitCode}");
            Check(failRun.NewConsoleWindows.Count == 0, "Visible console window appeared on nonzero exit: " + string.Join(", ", failRun.NewConsoleWindows));

            // 3) 대용량 stdout/stderr 출력 시 파이프 교착 없이 종료되는지 확인
            var flood = RunHidden(shell!, ["-NoProfile", "-NonInteractive", "-Command", "[Console]::Out.Write('x' * 80000); [Console]::Error.Write('y' * 80000); exit 0"], root!);
            Check(flood == 0, $"Large output run failed with exit {flood}");

            // 4) 공백·한글 경로 스크립트 실행 및 ResolveRoot 음성 판정 확인
            var tempDir = Path.Combine(Path.GetTempPath(), "adeblue-run-test-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(tempDir);
            try
            {
                Check(ResolveRoot(tempDir) is null, "ResolveRoot unexpectedly matched an unrelated directory");
                var koreanScript = Path.Combine(tempDir, "한글 경로 테스트.ps1");
                File.WriteAllText(koreanScript, "exit 13\r\n", new UTF8Encoding(false));
                var koreanRun = RunAndWatchConsoleWindows(shell!, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", koreanScript], tempDir);
                Check(koreanRun.ExitCode == 13, $"Korean/space path script returned {koreanRun.ExitCode}, expected 13");
                Check(koreanRun.NewConsoleWindows.Count == 0, "Visible console window appeared on script run: " + string.Join(", ", koreanRun.NewConsoleWindows));
            }
            finally
            {
                Directory.Delete(tempDir, true);
            }

            // 5) 허용 목록 밖의 작업 이름은 실행하지 않고 거부(종료 코드 2)
            var selfExe = Environment.ProcessPath;
            Check(!string.IsNullOrEmpty(selfExe) && File.Exists(selfExe), "Could not locate self executable");
            var unknown = RunHidden(selfExe!, ["not-a-valid-task"], root!);
            Check(unknown == 2, $"Unknown task returned {unknown}, expected 2");

            // 6) pwsh가 설치된 환경이면 WindowsApps App Execution Alias 등 실제 pwsh 경로로도 종료 코드 전파 확인
            var pwsh = ResolveShell(requirePwsh: true);
            if (pwsh is not null)
            {
                var pwshRun = RunAndWatchConsoleWindows(pwsh, ["-NoProfile", "-NonInteractive", "-Command", "exit 5"], root!);
                Check(pwshRun.ExitCode == 5, $"pwsh returned {pwshRun.ExitCode}, expected 5");
                Check(pwshRun.NewConsoleWindows.Count == 0, "Visible console window appeared on pwsh run: " + string.Join(", ", pwshRun.NewConsoleWindows));
            }

            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine(ex.Message);
            return 1;
        }
    }
}
