using System.Diagnostics;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Runtime.InteropServices;
using System.Text.Json;

namespace AdeBlue;

// 문서/태스크바 위젯 개편 RFC의 불변식 V1~V7과 L1~L4. 창을 띄우지 않고 실제 배치·그리기 경로를 돌린다.
// V8(심은 결함을 모두 잡는지)은 검증/태스크바 변이 검사.mjs가 이 검사를 돌려 확인한다.
static class TaskbarInvariantTest
{
    static readonly DateTimeOffset Now = new(2026, 12, 21, 10, 0, 0, TimeSpan.FromHours(9));
    static readonly float[] Scales = [1f, 1.25f, 1.5f, 2f];
    static readonly UsageRow[] Rows = [new("claude", "Claude"), new("agy", "AGY")];
    static readonly TimeSpan FiveHours = TimeSpan.FromHours(5), Week = TimeSpan.FromDays(7);

    // 두 줄 배치 네 단계와 한 줄 배치 세 단계.
    static readonly (TaskbarRenderMode Mode, int Count, int Height)[] Tiers =
    [
        (TaskbarRenderMode.Full, 2, 40), (TaskbarRenderMode.Compact, 2, 40), (TaskbarRenderMode.Compact, 1, 40), (TaskbarRenderMode.Minimal, 1, 40),
        (TaskbarRenderMode.Full, 2, 26), (TaskbarRenderMode.Compact, 2, 26), (TaskbarRenderMode.Compact, 1, 26)
    ];

    sealed record Case(string Name, UsageReading? Claude, UsageReading? Agy, params string[] ReadErrors);

    static UsageWindow Win(string label, double remaining, double timeLeft = 0.6)
        => new(label, 100 - remaining, Now.Add((label.Contains("5시간") ? FiveHours : Week) * timeLeft).ToString("o"));
    static UsageReading Read(string id, string status, double ageMinutes, params UsageWindow[] windows)
        => new(1, id, "subscription", status, Now.AddMinutes(-ageMinutes).ToString("o"), windows, "x", id + "_cli_usage");
    static UsageReading Claude(double h5 = 47, double week = 95, double model = 94, string status = "ok", double age = 5)
        => Read("claude", status, age, Win("5시간", h5), Win("Fable 주간", model), Win("주간", week));
    static UsageReading Agy(string status = "ok", double age = 5) => Read("agy", status, age, Win("5시간", 95), Win("주간", 87));

    static Case[] Cases() =>
    [
        new("정상", Claude(), Agy()),
        new("모두 100%", Claude(100, 100, 100), Agy()),
        new("초기화 임박한 한 자리와 소수", Read("claude", "ok", 5, Win("5시간", 9.5, 0.03), Win("주간", 1, 0.005), Win("Fable 주간", 10, 0.05)), Agy()),
        new("부족 0·9·10%", Claude(0, 9, 10), Agy()),
        new("부족 두 자리", Claude(19, 12, 15), Agy()),
        new("부족 소수", Claude(9.5, 8.5, 9.5), Agy()),
        new("창 넷", Read("claude", "ok", 5, Win("5시간", 47), Win("주간", 95), Win("Fable 주간", 94), Win("Opus 주간", 60)), Agy()),
        new("오래됨", Claude(age: 600), Agy(age: 600)),
        new("오래된 부족", Claude(12, 95, 8, age: 600), Agy()),
        new("낡은 조회 실패", Claude(status: "error", age: 121), Agy("error", 121)),
        new("방금 조회 실패", Claude(status: "error"), Agy("error")),
        new("인증 필요", Claude(status: "needs_login"), Agy("needs_login")),
        new("낡은 인증 필요", Claude(status: "needs_login", age: 600), Agy("needs_login", 600)),
        new("파일 읽기 오류", Claude(), Agy(), "claude", "agy"),
        new("5시간 초기화 지남", Read("claude", "ok", 60, new("5시간", 97, Now.AddMinutes(-5).ToString("o")), Win("주간", 95), Win("Fable 주간", 94)), Agy()),
        new("5시간이 빠진 일부 확인", Read("claude", "partial", 5, Win("주간", 95)), Agy()),
        new("모델 창 없음", Read("claude", "ok", 5, Win("5시간", 47), Win("주간", 95)), Agy()),
        new("긴 모델 이름", Read("claude", "ok", 5, Win("5시간", 47), Win("주간", 95), Win("Sonnet only 주간", 94)), Agy()),
        new("창 하나", Read("claude", "ok", 5, Win("주간", 96)), Agy()),
        new("값 없이 로그인 필요", Read("claude", "needs_login", 5), Agy()),
        new("값 없이 조회 실패", Read("claude", "error", 5), Read("agy", "error", 5)),
        new("파일 없음", null, null),
        new("읽은 적 없는 파일 오류", null, Agy(), "claude")
    ];

    // 상태마다 Claude 블록이 보여야 할 것: 숫자(! 포함)와 색 | 게이지 채움 색 | 상태 글자나 문구와 색. 운영 함수를 부르지 않고 RFC의 표에서 옮겨 적는다.
    static readonly Dictionary<string, string> Expected = new()
    {
        ["정상"] = "47%:Fg 95%:Fg 94%:Fg | Progress Progress |",
        ["모두 100%"] = "100%:Fg 100%:Fg 100%:Fg | Progress Progress |",
        ["초기화 임박한 한 자리와 소수"] = "9.5%:Fg 1%:Fg 10%:Fg | Progress Progress |",
        ["부족 0·9·10%"] = "!0%:Attention !9%:Attention !10%:Attention | Attention |",
        ["부족 두 자리"] = "!19%:Attention !12%:Attention !15%:Attention | Attention Attention |",
        ["부족 소수"] = "!9.5%:Attention !8.5%:Attention !9.5%:Attention | Attention Attention |",
        ["창 넷"] = "47%:Fg 95%:Fg 60%:Fg | Progress Progress |",
        ["오래됨"] = "47%:Muted 95%:Muted 94%:Muted | Muted Muted | 이전:Muted",
        ["오래된 부족"] = "!12%:Attention 95%:Muted !8%:Attention | Attention Muted | 이전:Muted",
        ["낡은 조회 실패"] = "47%:Muted 95%:Muted 94%:Muted | Muted Muted | 실패:Attention",
        ["방금 조회 실패"] = "47%:Fg 95%:Fg 94%:Fg | Progress Progress |",
        ["인증 필요"] = "47%:Fg 95%:Fg 94%:Fg | Progress Progress | 인증:Attention",
        ["낡은 인증 필요"] = "47%:Muted 95%:Muted 94%:Muted | Muted Muted | 인증:Attention",
        ["파일 읽기 오류"] = "47%:Fg 95%:Fg 94%:Fg | Progress Progress | 오류:Attention",
        ["5시간 초기화 지남"] = "–:Muted 95%:Fg 94%:Fg | Progress |",
        ["5시간이 빠진 일부 확인"] = "–:Muted 95%:Fg | Progress |",
        ["모델 창 없음"] = "47%:Fg 95%:Fg | Progress Progress |",
        ["긴 모델 이름"] = "47%:Fg 95%:Fg 94%:Fg | Progress Progress |",
        ["창 하나"] = "96%:Fg | Progress |",
        ["값 없이 로그인 필요"] = " |  | 로그인 필요:Attention",
        ["값 없이 조회 실패"] = " |  | 조회 실패:Attention",
        ["파일 없음"] = " |  | 조회 대기:Muted",
        ["읽은 적 없는 파일 오류"] = " |  | 파일 오류:Attention"
    };
    static string Describe(BarLayout layout)
    {
        var mine = layout.Elements.Where(e => e.Provider == "claude").ToArray();
        var numbers = mine.Where(e => e.Part == BarPart.Percent).Select(e => (mine.Any(b => b.Part == BarPart.Bang && b.Box.Y == e.Box.Y && Math.Abs(b.Box.X - e.Box.X) < 60) ? "!" : "") + $"{e.Text}:{e.Ink}");
        var words = mine.Where(e => e.Part is BarPart.Notice or BarPart.Status).Select(e => $"{e.Text}:{e.Ink}");
        return $"{string.Join(" ", numbers)} | {string.Join(" ", mine.Where(e => e.Part == BarPart.Fill).Select(e => e.Ink))} | {string.Join(" ", words)}".TrimEnd();
    }
    // 막대에 주황이 나와도 되는 공급자인지. RFC의 표에서 따로 적은 것이라 운영 판정과 견줄 수 있다.
    static bool MayWarn(UsageReading? reading, bool readError)
    {
        if (readError) return true;
        if (reading is null) return false;
        var age = (Now - DateTimeOffset.Parse(reading.ObservedAt)).TotalMinutes;
        if (reading.Status == "needs_login" || (reading.Status == "error" && (age > 120 || reading.Windows.Length == 0))) return true;
        return reading.Windows.Any(w => 100 - w.UsedPercent < 20 && DateTimeOffset.Parse(w.ResetAt!) is var reset && reset > Now &&
            100 - w.UsedPercent <= (reset - Now) / (w.Label == "5시간" ? FiveHours : Week) * 100);
    }
    static Color Wanted(BarInk ink, ThemeTokens tokens) => new Dictionary<BarInk, Color>
    {
        [BarInk.Fg] = tokens.TaskbarFg, [BarInk.Secondary] = tokens.TaskbarSecondary, [BarInk.Muted] = tokens.TaskbarMuted, [BarInk.Progress] = tokens.TaskbarProgress,
        [BarInk.Attention] = tokens.TaskbarAttention, [BarInk.Track] = tokens.TaskbarTrack, [BarInk.Divider] = tokens.TaskbarDivider
    }[ink];

    internal static void Run(string root, string temp, ThemeEngine themes, Action<bool, string> assert)
    {
        var tokens = themes.Resolve(ThemeMode.Dark);
        // 대체 글꼴로도 규칙이 지켜지는지 본다. 폭의 절댓값은 기본 글꼴에서만 견준다.
        foreach (var family in new[] { WidgetSettings.DefaultFont, WidgetSettings.FallbackFont }.Where(name => WidgetSettings.Family(name) == name))
        {
            TaskbarUsageBar Bar(float scale, Case? shown = null) => MakeBar(root, temp, themes, family, scale, shown ?? Cases()[0]);
            Slots(Bar, assert, family);
            using (var bar = Bar(1f))
            {
                var wrong = Cases().Select(shown => { Show(bar, shown); return (shown.Name, Got: Describe(bar.Compose(TaskbarRenderMode.Full, 2, 40, Now))); }).Where(x => x.Got != Expected[x.Name].TrimEnd()).ToArray();
                assert(wrong.Length == 0 && Expected.Count == Cases().Length, $"V3 [{family}] 상태 {Expected.Count}종의 숫자, 게이지, 상태 글자와 색이 규칙 표와 같다 {string.Join(" / ", wrong.Select(x => $"{x.Name}: '{x.Got}'"))}");
            }
            Ink(Bar, tokens, family, assert);
            Heights(Bar, tokens, assert, family);
            HiddenWarnings(Bar, tokens, assert, family);
            Widths(Bar, assert, family);
        }
        Verdicts(assert);
        ProbeGrace(scale => MakeBar(root, temp, themes, WidgetSettings.Family(null), scale, Cases()[0]), assert);
        ClockDrift(clock => MakeBar(root, temp, themes, WidgetSettings.Family(null), 1f, Cases()[0], clock), assert);
        SharedVerdict(root, temp, themes, assert);
        HoverZone(assert);
        PopupScale(root, temp, themes, assert);
        AutoRefresh(temp, themes, assert);
    }

    // 위젯이 스스로 돌리는 새로고침. 조회 스크립트 자리에 불린 횟수만 적는 가짜를 두고, 지금 시각과 지난 시간을 넣어 준다.
    static void AutoRefresh(string temp, ThemeEngine themes, Action<bool, string> assert)
    {
        var place = Path.Combine(temp, "auto"); Directory.CreateDirectory(place); string At(string name) => Path.Combine(place, name);
        foreach (var row in Rows)
            File.WriteAllText(At($"Refresh-{row.Label}Usage.ps1"), $$"""
                param([string]$DataDirectory)
                Add-Content -LiteralPath (Join-Path $DataDirectory '{{row.Id}}.ran') -Value 1
                while (Test-Path -LiteralPath (Join-Path $DataDirectory 'hold')) { Start-Sleep -Milliseconds 20 }
                foreach ($refusal in 'refusal', 'refusal-{{row.Id}}') { $refusal = Join-Path $DataDirectory $refusal; if (Test-Path -LiteralPath $refusal) { throw (Get-Content -Raw -LiteralPath $refusal) } }
                """);
        void Refuse(string words, string only = "") => File.WriteAllText(At("refusal" + only), words);
        string Ran() => string.Join("/", Rows.Select(row => File.Exists(At(row.Id + ".ran")) ? File.ReadAllLines(At(row.Id + ".ran")).Length : 0));
        static Dictionary<string, UsageReading> Values(UsageReading claude, UsageReading agy) => new() { ["claude"] = claude, ["agy"] = agy };
        // 메시지 루프 밖의 DoEvents는 UI 스레드의 동기화 문맥을 걷어 간다. 위젯은 늘 루프 안이므로 되돌려 놓는다.
        var loop = new WindowsFormsSynchronizationContext(); SynchronizationContext.SetSynchronizationContext(loop);
        bool Until(Func<bool> done, int limitMs = 20000) { var wait = Stopwatch.StartNew(); while (!done()) { if (wait.ElapsedMilliseconds > limitMs) return false; Application.DoEvents(); SynchronizationContext.SetSynchronizationContext(loop); Thread.Sleep(5); } return true; }

        // 시작과 끝은 UI 스레드에서 알리고, 프로세스를 띄우는 호출만 밖에서 한다.
        int ui = Environment.CurrentManagedThreadId, blocked = 0, strayed = 0; void Told() { if (Environment.CurrentManagedThreadId != ui) strayed++; }
        var ticks = 0L; using var refresher = new UsageRefresher(place, place, () => ticks, info => { if (Environment.CurrentManagedThreadId == ui) blocked++; return Process.Start(info); });
        refresher.RefreshStarted += Told; refresher.RefreshCompleted += _ => Told();
        var problems = new List<string>(); var fresh = Values(Claude(), Agy()); var old = Values(Claude(age: 600), Agy(age: 600));
        void Step(string name, int minutes, Dictionary<string, UsageReading> values, string expected)
        {
            ticks += minutes * 60_000L; var run = refresher.RefreshStale(Rows, values, Now.AddMilliseconds(ticks)); Until(() => run is null || run.IsCompleted);
            if (Ran() != expected) problems.Add($"{name}: Claude/AGY {Ran()}번, 기대 {expected}번");
        }
        Step("둘 다 새 값", 0, fresh, "0/0");
        Step("Claude만 낡음", 0, Values(Claude(age: 600), Agy()), "1/0");
        Step("9분 뒤", 9, Values(Claude(age: 600), Agy()), "1/0");
        Step("10분 뒤", 1, Values(Claude(age: 600), Agy()), "2/0");
        Step("AGY의 초기화 시각이 지남", 0, Values(Claude(), Read("agy", "ok", 60, new("5시간", 50, Now.AddMinutes(-2).ToString("o")), Win("주간", 87))), "2/1");
        Refuse("Priority update is busy"); Step("둘 다 낡았고 실패함", 10, old, "3/2"); var reason = refresher.FailureOf("claude", old["claude"]);
        Step("실패하고 9분 뒤", 9, old, "3/2"); File.Delete(At("refusal"));
        var manual = refresher.RefreshAllAsync(Rows, old); Until(() => manual.IsCompleted); var forgotten = refresher.FailureOf("claude", old["claude"]);
        Step("손으로 누르고 9분 뒤", 9, old, "4/3");
        Refuse("Refusing older usage reading"); Step("예약 작업이 먼저 게시함", 1, old, "5/4"); File.Delete(At("refusal")); forgotten ??= refresher.FailureOf("claude", old["claude"]);
        Step("한 번도 게시되지 않은 공급자", 10, [], "5/4");
        // 하나가 도는 동안 다른 공급자가 낡으면 다음 차례로 미룬다.
        File.WriteAllText(At("hold"), ""); var one = refresher.RefreshStale(Rows, Values(Claude(age: 600), Agy()), Now)!; var both = refresher.RefreshStale(Rows, old, Now);
        File.Delete(At("hold")); Until(() => one.IsCompleted && both is null or { IsCompleted: true }); if (both is not null || Ran() != "6/4") problems.Add($"도는 중에 또 돌림: {Ran()}번, 기대 6/4번");
        // 새로 읽을 때가 되기 전에 누른 것은 세지 않는다. 마지막 점검과 그때 사이에 눌러, 점검이 그것을 지울 틈이 없게 한다.
        var turning = Values(Claude(), Read("agy", "ok", 5, new("5시간", 50, Now.AddMilliseconds(ticks + 60_000).ToString("o")), Win("주간", 87)));
        Step("초기화하고 1분 뒤", 2, turning, "6/4"); manual = refresher.RefreshAllAsync(Rows, turning); Until(() => manual.IsCompleted);
        Step("누르고 2분 뒤", 2, turning, "7/6"); Step("스스로 읽고 9분 뒤에도 앞 창의 값임", 9, turning, "7/6"); Step("10분 뒤", 1, turning, "7/7");
        if (blocked + strayed > 0) problems.Add($"UI 스레드에서 프로세스를 띄움 {blocked}번, 다른 스레드에서 알림 {strayed}번");
        using var scriptless = new UsageRefresher(temp, temp); if (scriptless.RefreshStale(Rows, old, Now) is not null) problems.Add("조회 스크립트가 없는 공급자를 돌림");
        assert(problems.Count == 0, "낡았거나 초기화 시각이 지난 공급자만 스스로 새로 읽고, 낡은 값은 실패하거나 손으로 눌렀어도 10분에 한 번을 넘지 않지만 낡기 전에 누른 것은 세지 않으며, UI 스레드를 붙잡지 않는다 " + string.Join(" / ", problems));

        const string crash = "\x1b[31;1mnode: \x1b[0mx.ps1:8\r\n\x1b[36;1mLine |\x1b[0m\r\n   8 | $null=& node\r\n     | ~~~~\r\n     | The term 'node' is not recognized.\r\nCheck the spelling of the name.";
        string?[] reasons = [reason, forgotten, .. new[] { "(node:7) Warning: x\r\nAGY usage unavailable: AGY 실행 파일이 없습니다.\r\n" + crash, crash, "AGY usage unavailable: " }.Select(UsageRefresher.ReasonOf)];
        assert(reasons.SequenceEqual(["Claude: Priority update is busy", null, "AGY 실행 파일이 없습니다.", "The term 'node' is not recognized.", null]),
            $"새로고침이 실패한 까닭을 스크립트 경로가 아니라 읽을 수 있는 문장으로 남기고, 성공하거나 예약 작업이 앞섰으면 지운다 {string.Join(" / ", reasons.Select(x => x ?? "없음"))}");

        // 띄우는 도중에 위젯이 꺼진다. 가짜 스크립트는 hold가 있는 동안 끝나지 않는다.
        File.WriteAllText(At("hold"), ""); var child = 0; UsageRefresher closing = null!;
        closing = new(place, place, start: info => { closing.Dispose(); var process = Process.Start(info)!; child = process.Id; return process; });
        var last = closing.RefreshAllAsync(Rows[..1], old); Until(() => last.IsCompleted);
        bool Alive() { try { using var process = Process.GetProcessById(child); return !process.HasExited; } catch (ArgumentException) { return false; } }
        var gone = Until(() => !Alive()); File.Delete(At("hold"));
        assert(child != 0 && gone, "조회 프로세스를 띄우는 도중에 위젯이 꺼져도 그 프로세스가 남지 않는다");

        var tokens = themes.Resolve(ThemeMode.Dark); var none = new HashSet<string>();
        TaskbarUsagePopup Open(Dictionary<string, UsageReading> values, UsageRefresher? other = null)
        {
            var popup = new TaskbarUsagePopup(Rows, values, none, other ?? refresher, () => { }, tokens, WidgetSettings.Family(null), 1f, new(350, 1396, 352, 40), new(0, 0, 2560, 1392), clock: () => Now);
            _ = popup.Handle; return popup;
        }
        // 단추의 글자가 제 색으로 보이는지와 누를 수 있는지, 맨 아래 문구가 주황인지.
        string Look(TaskbarUsagePopup popup)
        {
            var button = popup.Controls[0]; using var face = new Bitmap(button.Width, button.Height); button.DrawToBitmap(face, button.ClientRectangle);
            using var image = new Bitmap(popup.Width, popup.Height); popup.DrawToBitmap(image, popup.ClientRectangle);
            var legible = new Pixels(face).Count(button.Enabled ? tokens.TextSecondary : tokens.TextMuted) > 0;
            return $"{(legible ? button.Text : "안 보임")}{(button.Enabled ? "" : "(잠김)")}{(new Pixels(image).Count(tokens.Attention, new Rectangle(0, popup.Height - 26, popup.Width, 26).Contains) > 0 ? " 까닭" : "")}";
        }
        var seen = new List<(string What, string Got, string Want)>(); void See(string what, TaskbarUsagePopup popup, string want) { Until(() => Look(popup) == want, 2000); seen.Add((what, Look(popup), want)); }
        Refuse("Priority update is busy");
        void FailWhile(TaskbarUsagePopup open, Action meanwhile)
        {
            ticks += 600_000; File.WriteAllText(At("hold"), ""); var run = refresher.RefreshStale(Rows, old, Now)!; See("스스로 시작함", open, "갱신 중…(잠김)");
            meanwhile(); File.Delete(At("hold")); Until(() => run.IsCompleted);
        }
        using (var open = Open(old))
        {
            See("열어 둠", open, "새로고침"); FailWhile(open, () => { using var during = Open(old); See("도는 동안 엶", during, "갱신 중…(잠김)"); }); See("실패함", open, "새로고침 까닭");
            open.UpdateUsage(old, none); See("같은 값을 다시 받음", open, "새로고침 까닭"); open.UpdateUsage(fresh, none); See("예약 작업의 새 값을 받음", open, "새로고침");
            open.UpdateUsage(old, none); FailWhile(open, () => open.UpdateUsage(fresh, none)); See("도는 동안 예약 작업이 앞선 뒤 실패함", open, "새로고침");
        }
        using (var after = Open(old)) See("닫혀 있을 때 실패한 뒤 엶", after, "새로고침 까닭");
        using (var later = Open(Values(Claude(age: 500), Agy(age: 500)))) See("그 뒤 새로 읽은 값이 다시 낡음", later, "새로고침");
        // 막대가 새 값을 준 뒤에 누른다. 보이지 않는 창의 단추는 PerformClick이 듣지 않는다.
        using (var pressed = Open(old))
        {
            pressed.UpdateUsage(fresh, none); typeof(Button).GetMethod("OnClick", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic)!.Invoke(pressed.Controls[0], [EventArgs.Empty]);
            See("누름", pressed, "갱신 중…(잠김)"); Until(() => !refresher.AnyRefreshing); See("눌러서 실패함", pressed, "새로고침 까닭");
        }
        using (var open = Open(old))
        {
            File.Delete(At("refusal")); Refuse("Priority update is busy", "-claude"); ticks += 600_000;
            foreach (var values in new[] { Values(Claude(age: 600), Agy()), old }) { var run = refresher.RefreshStale(Rows, values, Now)!; Until(() => run.IsCompleted); }
            See("Claude가 실패한 뒤 AGY만 성공함", open, "새로고침 까닭");
        }
        using (var bare = Open(fresh, scriptless)) { _ = scriptless.RefreshAllAsync(Rows, fresh); bare.UpdateUsage(fresh, none); See("조회 스크립트가 없는 설치에서 누름", bare, "새로고침 까닭"); }
        assert(seen.All(x => x.Got == x.Want), "스스로 돈 새로고침도 팝업에 드러난다: 도는 동안 단추가 잠기고, 실패하면 까닭이 보이고, 그 뒤에 읽은 값이 오면 사라진다 " + string.Join(" / ", seen.Where(x => x.Got != x.Want).Select(x => $"{x.What}: '{x.Got}', 기대 '{x.Want}'")));
    }

    // 호버로 연 팝업이 열린 채 남는 자리: 막대, 팝업, 그 사이의 틈.
    static void HoverZone(Action<bool, string> assert)
    {
        var problems = new List<string>();
        void Look(string name, Rectangle bar, Rectangle work, (int X, int Y)[] inside, (int X, int Y)[] outside)
        {
            var popup = TaskbarLayout.ClampPopupBounds(bar, new Size(340, 394), work, 8);
            foreach (var (x, y) in inside) if (!TaskbarLayout.InHoverZone(new(x, y), bar, popup)) problems.Add($"{name} ({x},{y})가 밖");
            foreach (var (x, y) in outside) if (TaskbarLayout.InHoverZone(new(x, y), bar, popup)) problems.Add($"{name} ({x},{y})가 안");
        }
        // 아래 작업 표시줄: 팝업 350~690 x 990~1384, 막대 350~702 x 1396~1436. 막대가 팝업보다 넓다.
        Look("아래", new(350, 1396, 352, 40), new(0, 0, 2560, 1392), [(350, 1396), (701, 1435), (350, 990), (689, 1383), (350, 1384), (500, 1390), (701, 1395)],
            [(349, 1400), (702, 1400), (500, 1436), (349, 1390), (702, 1390), (695, 1200), (349, 1200), (500, 989)]);
        // 오른쪽 끝: 팝업이 화면 안으로 밀려 막대보다 왼쪽에서 시작한다(2212~2552).
        Look("오른쪽 끝", new(2300, 1396, 250, 40), new(0, 0, 2560, 1392), [(2212, 1390), (2551, 1390), (2549, 1435)], [(2211, 1390), (2552, 1390), (2250, 1400)]);
        // 위 작업 표시줄: 막대 4~44, 팝업은 아래(56부터).
        Look("위", new(100, 4, 352, 40), new(0, 48, 1920, 1032), [(100, 4), (300, 50), (451, 55), (439, 449)], [(300, 3), (452, 50), (445, 200), (300, 450)]);
        assert(problems.Count == 0, "호버 팝업은 막대, 팝업, 그 사이의 틈에서만 열린 채 남는다 (아래·위 작업 표시줄, 화면 오른쪽 끝) " + string.Join(" / ", problems));
    }

    [System.Runtime.InteropServices.DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr w, ref Native.Rect l);

    // 열려 있는 동안 배율이 바뀐 팝업은 그 배율에서 새로 연 팝업과 같아야 한다.
    static void PopupScale(string root, string temp, ThemeEngine themes, Action<bool, string> assert)
    {
        var tokens = themes.Resolve(ThemeMode.Dark); var shown = Cases()[0]; Rectangle work = new(0, 0, 3840, 2080);
        Rectangle Bar(float scale) => new((int)(350 * scale), 2084, (int)(352 * scale), (int)(40 * scale));
        TaskbarUsagePopup Open(float scale)
        {
            var popup = new TaskbarUsagePopup(Rows, ReadingsOf(shown), new HashSet<string>(), new UsageRefresher(root, temp), () => { }, tokens, WidgetSettings.Family(null), scale, Bar(scale), work, preview: true, clock: () => Now);
            popup.CreateControl(); return popup;
        }
        string Look(TaskbarUsagePopup popup)
        {
            using var image = new Bitmap(popup.Width, popup.Height); popup.DrawToBitmap(image, popup.ClientRectangle); using var bytes = new MemoryStream(); image.Save(bytes, System.Drawing.Imaging.ImageFormat.Bmp);
            return $"{popup.Bounds} {popup.Controls[0].Bounds} {popup.Controls[0].Font.Size} {Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(bytes.ToArray()))}";
        }
        var problems = new List<string>(); using var one = Open(1f); var looks = new HashSet<string> { Look(one) };
        foreach (var scale in new[] { 1.25f, 1.5f, 2f, 1f })
        {
            using var fresh = Open(scale); one.Follow(scale, Bar(scale), work); looks.Add(Look(one));
            if (Look(one) != Look(fresh)) problems.Add($"{scale * 100:0}%: 이어 쓴 창 {one.Bounds}, 새 창 {fresh.Bounds}");
        }
        assert(problems.Count == 0 && looks.Count == 4, "열려 있는 팝업은 배율이 바뀌면 그 배율에서 새로 연 팝업과 픽셀까지 같다 (100→125→150→200→100%) " + string.Join(" / ", problems));
        // 배율이 바뀐 창에는 Windows가 새 크기를 제안한다. 그대로 받으면 창만 커지고 글자와 배치는 옛 배율로 남는다.
        var was = Look(one); var suggested = new Native.Rect { Left = 100, Top = 100, Right = 100 + one.Width * 3 / 2, Bottom = 100 + one.Height * 3 / 2 };
        SendMessage(one.Handle, 0x02E0, new IntPtr(144 << 16 | 144), ref suggested);
        assert(Look(one) == was, $"열려 있는 팝업은 Windows가 제안한 크기로 창만 커지지 않는다 ({one.Bounds})");
    }

    static TaskbarUsageBar MakeBar(string root, string temp, ThemeEngine themes, string family, float scale, Case shown, Func<DateTimeOffset>? clock = null)
    {
        var bar = new TaskbarUsageBar(new UsageRefresher(root, temp), Rows, ReadingsOf(shown), shown.ReadErrors.ToHashSet(), new(), null, themes, () => themes.Resolve(ThemeMode.Dark), family,
            new ContextMenuStrip(), () => { }, preview: true, previewScale: scale, clock: clock ?? (() => Now));
        bar.CreateControl();
        return bar;
    }
    static Dictionary<string, UsageReading> ReadingsOf(Case shown)
        => new (string Id, UsageReading? Reading)[] { ("claude", shown.Claude), ("agy", shown.Agy) }.Where(x => x.Reading is not null).ToDictionary(x => x.Id, x => x.Reading!);
    static void Show(TaskbarUsageBar bar, Case shown) => bar.UpdateUsage(ReadingsOf(shown), shown.ReadErrors.ToHashSet());

    // V1: 잔여량과 파일 순서가 어떻게 바뀌어도 줄의 정체성과 폭이 그대로다. 숫자는 제 라벨의 값이다.
    static void Slots(Func<float, Case?, TaskbarUsageBar> make, Action<bool, string> assert, string family)
    {
        using var bar = make(1f, null);
        int[][] orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
        var seen = 0; var wrong = ""; var widths = new HashSet<int>();
        for (var h5 = 0; h5 <= 100 && wrong == ""; h5 += 10) for (var week = 0; week <= 100; week += 10) for (var model = 0; model <= 100; model += 10)
        {
            UsageWindow[] windows = [Win("5시간", h5), Win("주간", week), Win("Fable 주간", model)];
            foreach (var order in orders)
            {
                Show(bar, new("", Read("claude", "ok", 5, order.Select(i => windows[i]).ToArray()), Agy()));
                var composed = bar.Compose(TaskbarRenderMode.Full, 2, 40, Now);
                var mine = composed.Elements.Where(e => e.Provider == "claude").ToArray();
                var labels = mine.Where(e => e.Part == BarPart.Label).ToArray();
                string NumberFor(BarElement label) => mine.Where(e => e.Part == BarPart.Percent)
                    .MinBy(e => label == labels[^1] ? Math.Abs(e.Box.X - label.Box.X) : Math.Abs(e.Box.Y - label.Box.Y) * 1000 + e.Box.X)!.Text;
                var ok = labels.Select(e => e.Text).SequenceEqual(["5h", "주", "Fable"]) &&
                    labels[0].Box.Y < labels[1].Box.Y && labels[2].Box.X > labels[0].Box.Right &&
                    NumberFor(labels[0]) == $"{h5}%" && NumberFor(labels[1]) == $"{week}%" && NumberFor(labels[2]) == $"{model}%";
                if (!ok && wrong == "") wrong = $"{h5}/{week}/{model} 순서 {string.Join(",", order)}: {string.Join(" ", mine.Select(e => e.Text).Where(t => t.Length > 0))}";
                widths.Add(composed.LogicalWidth);
                seen++;
            }
        }
        assert(wrong == "" && seen == 7986 && widths.Count == 1, $"V1 [{family}] 5h/주/Fable 자리와 폭이 잔여량 1,331조합 x 순서 6가지에서 그대로다 ({seen}건, 폭 {string.Join(",", widths)}) {wrong}");

        string RowsOf(UsageReading reading)
        {
            var slots = UsageState.SlotsOf(reading, Now);
            return string.Join(" ", slots.Rows.Select(s => s.Label + (s.Window is null ? "(빈)" : ""))) + (slots.Side is { } side ? " | " + side.Label : "");
        }
        assert(RowsOf(Read("local", "ok", 5, Win("주간", 96))) == "주" &&
               RowsOf(Read("agy", "partial", 5, Win("주간", 96))) == "5h(빈) 주" &&
               RowsOf(Read("local", "ok", 5, Win("월간한도", 50), Win("일간", 40))) == "월간 일간" &&
               RowsOf(Read("local", "ok", 5, Win("주간", 96), Win("일간", 40))) == "일간 주" &&
               RowsOf(Read("claude", "ok", 5, Win("5시간", 50), Win("주간", 96), Win("일간", 40))) == "5h 주 | 일간" &&
               RowsOf(Read("claude", "ok", 5, Win("5시간", 50), Win("주간", 96), Win("Sonnet only 주간", 40))) == "5h 주 | Sonnet",
            $"V1 [{family}] 창 하나, 일부 확인, 모르는 라벨, 긴 모델 이름의 자리");
        // 잔여는 Fable이 더 낮지만 초기화가 임박해 정상이고, Opus가 진짜 경고다.
        assert(RowsOf(Read("claude", "ok", 5, Win("5시간", 50), Win("주간", 96), Win("Fable 주간", 10, 0.01), Win("Opus 주간", 15, 0.7))) == "5h 주 | Opus" &&
               RowsOf(Read("claude", "ok", 60, Win("5시간", 50), Win("주간", 96), new("Fable 주간", 99, Now.AddMinutes(-5).ToString("o")), Win("Opus 주간", 60))) == "5h 주 | Opus",
            $"V1 [{family}] 모델 창이 둘이면 경고, 초기화 전 잔여 최저 순으로 고른다");
    }

    // V2, V4, L3와 V3의 렌더 쪽: 요소마다 따로 그려 실제 잉크를 재고, 합친 화면에 그 색으로 나타났는지 본다.
    static void Ink(Func<float, Case?, TaskbarUsageBar> make, ThemeTokens tokens, string family, Action<bool, string> assert)
    {
        foreach (var scale in Scales)
        {
            using var bar = make(scale, null);
            using var regular = new Font(family, MathF.Floor(12 * scale), FontStyle.Regular, GraphicsUnit.Pixel);
            using var bold = new Font(family, MathF.Floor(12 * scale), FontStyle.Bold, GraphicsUnit.Pixel);
            var reference = new Dictionary<(string, bool), Size>();
            Size ReferenceInk(string text, bool isBold)
            {
                if (reference.TryGetValue((text, isBold), out var known)) return known;
                using var canvas = new Bitmap(400, 120, PixelFormat.Format32bppPArgb);
                using (var g = Graphics.FromImage(canvas))
                {
                    g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                    using var format = new StringFormat(StringFormat.GenericTypographic) { FormatFlags = StringFormatFlags.NoWrap | StringFormatFlags.MeasureTrailingSpaces };
                    g.DrawString(text, isBold ? bold : regular, Brushes.White, new RectangleF(20, 20, 360, 90), format);
                }
                return reference[(text, isBold)] = new Pixels(canvas).Ink().Size;
            }
            var problems = new List<string>(); var elements = 0; var minGap = int.MaxValue; var minRow = int.MaxValue; var tightest = "";
            foreach (var shown in Cases()) foreach (var (mode, count, height) in Tiers)
            {
                Show(bar, shown);
                bar.PlacePreview(mode, count, height);
                var size = bar.Placement.Bounds.Size;
                using var surface = bar.RenderSurface(size.Width, size.Height, hoverOverride: false, lightTaskbarOverride: false);
                var screen = new Pixels(surface);
                var where = $"{shown.Name}/{mode}{count}/{height}";
                var inks = new List<(BarElement Element, Rectangle Ink)>();
                foreach (var element in bar.LastLayout.Elements)
                {
                    elements++;
                    var margin = (int)(24 * scale);
                    var area = Rectangle.Inflate(element.Box, margin, margin);
                    using var alone = new Bitmap(area.Width, area.Height, PixelFormat.Format32bppPArgb);
                    using (var g = Graphics.FromImage(alone)) { g.TranslateTransform(-area.X, -area.Y); bar.DrawElement(g, element, tokens); }
                    var solo = new Pixels(alone);
                    var ink = solo.Ink(element.Part is BarPart.Track or BarPart.Divider ? 8 : 64);
                    if (ink.IsEmpty) { problems.Add($"{where}: {element.Part} '{element.Text}' 잉크 없음"); continue; }
                    var peak = solo.Peak();
                    ink.Offset(area.X, area.Y);
                    inks.Add((element, ink));
                    if (ink.Left < 0 || ink.Top < 0 || ink.Right > size.Width || ink.Bottom > size.Height) problems.Add($"{where}: {element.Part} '{element.Text}'가 막대 밖으로 나감 {ink}");
                    if (element.Text.Length > 0)
                    {
                        var want = ReferenceInk(element.Text, element.Part is BarPart.Name or BarPart.Percent or BarPart.Bang);
                        if (Math.Abs(want.Width - ink.Width) > 1 || Math.Abs(want.Height - ink.Height) > 1) problems.Add($"{where}: {element.Part} '{element.Text}' 잉크 {ink.Size}, 12px 기준 {want}");
                    }
                    // 채움이 덮은 트랙은 빼고, 요소가 제 색으로 화면에 실제로 있는지 본다.
                    if (element.Part != BarPart.Track)
                    {
                        var at = screen.At(peak.X + area.X, peak.Y + area.Y);
                        if (Distance(at, Wanted(element.Ink, tokens)) > 24) problems.Add($"{where}: {element.Part} '{element.Text}' 색이 {at}, {element.Ink}여야 함");
                    }
                    if (element.Part is BarPart.Track or BarPart.Fill or BarPart.Divider) CheckEdges(screen, element, bar.LastLayout.Elements, tokens, where, problems);
                }
                for (var i = 0; i < inks.Count; i++) for (var j = i + 1; j < inks.Count; j++)
                {
                    var (a, inkA) = inks[i]; var (b, inkB) = inks[j];
                    if (a.Part == BarPart.Track && b.Part == BarPart.Fill && a.Box.Location == b.Box.Location) continue;
                    if (Rectangle.Intersect(inkA, inkB) is { Width: > 0, Height: > 0 }) problems.Add($"{where}: '{a.Part} {a.Text}'와 '{b.Part} {b.Text}' 겹침");
                    if (a.Part == BarPart.Label && b.Part == BarPart.Percent && a.Provider == b.Provider && inkA.Top < inkB.Bottom && inkB.Top < inkA.Bottom && inkB.Left >= inkA.Right) minGap = Math.Min(minGap, inkB.Left - inkA.Right);
                    if (height == 40 && a.Text.Length > 0 && b.Text.Length > 0 && a.Provider == b.Provider && inkA.Left < inkB.Right && inkB.Left < inkA.Right && Math.Max(inkB.Top - inkA.Bottom, inkA.Top - inkB.Bottom) is var between && between < minRow)
                        (minRow, tightest) = (between, $"{a.Text}/{b.Text}");
                }
                CheckPresence(bar.LastLayout, mode, count, height, shown, where, problems);
                CheckOrange(screen, bar.LastLayout, tokens, shown, where, problems);
                if (bar.PreviewTextOverflow.Count > 0) problems.Add($"{where}: {string.Join(", ", bar.PreviewTextOverflow)}");
            }
            // 맑은 고딕은 Opus의 p처럼 아래로 뻗는 글자와 숫자 사이가 1px 좁다.
            var rowFloor = MathF.Floor((family == WidgetSettings.DefaultFont ? 5 : 4) * scale);
            assert(problems.Count == 0 && minGap >= MathF.Floor(2 * scale) && minRow >= rowFloor,
                $"V2·V4·L3 [{family}] {scale * 100:0}%: 요소 {elements}개의 실제 잉크가 겹치거나 잘리지 않고 12px 크기와 제 색으로 또렷하다 (라벨-숫자 최소 {minGap}px, 행간 최소 {minRow}px {tightest})" +
                (problems.Count == 0 ? "" : $" 문제 {problems.Count}건: {string.Join(" | ", problems.Take(4))}"));
        }
    }

    // V4: 사각형 요소의 단면에는 바탕과 제 색 두 가지만 있다.
    static void CheckEdges(Pixels screen, BarElement element, IReadOnlyList<BarElement> all, ThemeTokens tokens, string where, List<string> problems)
    {
        var box = element.Box; var own = Wanted(element.Ink, tokens);
        var fill = element.Part == BarPart.Track ? all.FirstOrDefault(e => e.Part == BarPart.Fill && e.Box.Location == box.Location) : null;
        var x = box.Right - 1; var y = box.Top + box.Height / 2;
        if (fill is not null && fill.Box.Right > x) return;
        for (var py = box.Top; py < box.Bottom; py++)
            if (Math.Abs(screen.At(x, py).A - own.A) > 2) { problems.Add($"{where}: {element.Part} 안쪽 알파 {screen.At(x, py).A}, {own.A}여야 함"); return; }
        if (screen.At(x, box.Top - 1).A > 1 || screen.At(x, box.Bottom).A > 1) problems.Add($"{where}: {element.Part} 위아래 바깥으로 번짐");
        if (element.Part != BarPart.Fill && screen.At(box.Right, y).A > 1) problems.Add($"{where}: {element.Part} 오른쪽 바깥으로 번짐");
        if (screen.At(box.Left - 1, y).A > 1) problems.Add($"{where}: {element.Part} 왼쪽 바깥으로 번짐");
    }

    // 있어야 할 요소가 빠지지 않았는지, 게이지가 잔여량만큼 찼는지.
    static void CheckPresence(BarLayout layout, TaskbarRenderMode mode, int providers, int height, Case shown, string where, List<string> problems)
    {
        int Count(BarPart part, string? provider = null) => layout.Elements.Count(e => e.Part == part && (provider is null || e.Provider == provider));
        var blocks = layout.Blocks.Count;
        if (blocks != providers || Count(BarPart.Name) != blocks || Count(BarPart.Divider) != blocks - 1) problems.Add($"{where}: 공급자 {blocks}/{providers}, 이름 {Count(BarPart.Name)}, 구분선 {Count(BarPart.Divider)}");
        foreach (var (rect, provider) in layout.Blocks)
        {
            var reading = provider == "claude" ? shown.Claude : shown.Agy;
            if (reading is not { Windows.Length: > 0 }) { if (Count(BarPart.Status, provider) != 1) problems.Add($"{where}: {provider} 상태 문구 없음"); continue; }
            var rows = layout.Elements.Count(e => e.Part == BarPart.Label && e.Provider == provider);
            if (Count(BarPart.Percent, provider) != rows || rows == 0) problems.Add($"{where}: {provider} 라벨 {rows}, 숫자 {Count(BarPart.Percent, provider)}");
            var tracks = layout.Elements.Where(e => e.Part == BarPart.Track && e.Provider == provider).ToArray();
            var gauges = mode != TaskbarRenderMode.Full || height < 34 ? 0 : reading.Windows.Length == 1 && reading.Status != "partial" ? 1 : 2;
            if (tracks.Length != gauges) problems.Add($"{where}: {provider} 게이지 {tracks.Length}, {gauges}여야 함");
            foreach (var track in tracks)
            {
                var number = layout.Elements.Where(e => e.Part == BarPart.Percent && e.Provider == provider).MinBy(e => Math.Abs(e.Box.Y + e.Box.Height / 2 - track.Box.Y - track.Box.Height / 2) * 1000 + e.Box.X)!;
                var filled = layout.Elements.FirstOrDefault(e => e.Part == BarPart.Fill && e.Box.Location == track.Box.Location)?.Box.Width ?? 0;
                var percent = number.Text == "–" ? 0 : double.Parse(number.Text.TrimEnd('%'), System.Globalization.CultureInfo.InvariantCulture);
                var expected = track.Box.Width * percent / 100;
                if (Math.Abs(filled - expected) > 1 || (percent is > 0 and < 100 && (filled == 0 || filled == track.Box.Width))) problems.Add($"{where}: {number.Text}인데 게이지 {filled}/{track.Box.Width}px");
            }
        }
    }

    // V3의 렌더 쪽: 주황은 느낌표가 붙은 숫자와 그 게이지, 조치가 필요한 상태 글자, 경고를 숨긴 +N에만 있다.
    static void CheckOrange(Pixels screen, BarLayout layout, ThemeTokens tokens, Case shown, string where, List<string> problems)
    {
        var bangs = layout.Elements.Where(e => e.Part == BarPart.Bang).ToArray();
        var hiddenMayWarn = MayWarn(shown.Claude, shown.ReadErrors.Contains("claude")) || MayWarn(shown.Agy, shown.ReadErrors.Contains("agy"));
        bool Allowed(BarElement e) => e.Part switch
        {
            BarPart.Bang => MayWarn(e.Provider == "claude" ? shown.Claude : shown.Agy, false),
            BarPart.Percent => bangs.Any(b => b.Provider == e.Provider && b.Box.Y == e.Box.Y && Math.Abs(b.Box.X - e.Box.X) < e.Box.Width),
            BarPart.Fill => bangs.Any(b => b.Provider == e.Provider && e.Box.Y >= b.Box.Y && e.Box.Bottom <= b.Box.Bottom && b.Box.X < e.Box.X && e.Box.X - b.Box.X < 60 * e.Box.Height / 4),
            BarPart.Notice => e.Text is "오류" or "인증" or "실패",
            BarPart.Status => e.Text is "로그인 필요" or "조회 실패" or "파일 오류",
            BarPart.More => hiddenMayWarn,
            _ => false
        };
        var allowed = layout.Elements.Where(Allowed).Select(e => Rectangle.Inflate(e.Box, 1, 1)).ToArray();
        var orange = screen.Count(tokens.TaskbarAttention, (x, y) => !allowed.Any(box => box.Contains(x, y)));
        if (orange > 0) problems.Add($"{where}: 주황이면 안 되는 자리에 주황 {orange}px");
    }

    // V3: 판정 함수를 RFC의 규칙 표와 1:1로 견준다. 표는 여기서 따로 다시 적는다.
    static void Verdicts(Action<bool, string> assert)
    {
        var wrong = ""; var seen = 0;
        double[] ages = [10, 121, 600]; string[] statuses = ["ok", "partial", "error", "needs_login"];
        foreach (var label in new[] { "5시간", "주간", "Fable 주간" }) foreach (var age in ages) foreach (var status in statuses)
        {
            var observed = Now.AddMinutes(-age); var length = label == "5시간" ? FiveHours : Week;
            void Check(double used, string? resetAt, bool passed, double? timeLeft)
            {
                var reading = new UsageReading(1, "claude", "subscription", status, observed.ToString("o"), [new(label, used, resetAt)], "x", "x");
                var low = 100 - used < 20 && (timeLeft is null || 100 - used <= timeLeft);
                var want = passed ? UsageTone.Reset : low ? UsageTone.Low : age > 120 ? UsageTone.Stale : UsageTone.Normal;
                var got = UsageState.ToneOf(reading, reading.Windows[0], Now);
                if (got != want && wrong == "") wrong = $"{label} 잔여 {100 - used}% 남은 시간 {timeLeft}% {age}분 전 {status}: {got}, {want}여야 함";
                seen++;
            }
            for (var used = 0; used <= 100; used++)
            {
                // 정수 잔여량과 같아지는 경계를 피해 반 칸씩 어긋난 시각을 쓴다.
                for (var left = 0.5; left < 100; left += 1) Check(used, Now.Add(length * (left / 100)).ToString("o"), false, left);
                Check(used, null, false, null);
                Check(used, observed.AddMinutes(-1).ToString("o"), true, null);
                Check(used, observed.AddMinutes(age / 2).ToString("o"), true, null);
            }
        }
        assert(wrong == "" && seen == 374_508, $"V3 창 판정이 규칙 표와 1:1로 맞는다 ({seen:N0}건) {wrong}");

        UsageTone At(string label, double remaining, double? timeLeft, double age = 5) => UsageState.ToneOf(
            Read("x", "ok", age), new(label, 100 - remaining, timeLeft is { } left ? Now.Add((label.Contains("일간") ? TimeSpan.FromDays(1) : label == "5시간" ? FiveHours : Week) * left).ToString("o") : null), Now);
        assert(At("주간", 19.9, 0.6) == UsageTone.Low && At("주간", 20, 0.6) == UsageTone.Normal && At("5시간", 10, 0.1) == UsageTone.Low && At("5시간", 10.1, 0.1) == UsageTone.Normal &&
               At("주간", 50, 0.6, 119.9) == UsageTone.Normal && At("주간", 50, 0.6, 120.1) == UsageTone.Stale &&
               At("일간", 15, 0.6) == UsageTone.Low && At("일간", 15, 0.1) == UsageTone.Normal && At("월간한도", 15, 0.01) == UsageTone.Low && At("월간한도", 25, 0.01) == UsageTone.Normal,
            "V3 경계: 19.9%와 20%, 남은 시간과 같은 잔여, 120분 앞뒤, 하루 한도, 길이를 모르는 한도");

        var notices = new List<string>();
        foreach (var age in ages) foreach (var status in statuses) foreach (var readError in new[] { false, true })
        {
            var want = readError ? "오류" : status == "needs_login" ? "인증" : age <= 120 ? "" : status == "error" ? "실패" : "이전";
            var got = UsageState.NoticeWord(UsageState.NoticeOf(Read("claude", status, age, Win("주간", 50)), readError, Now));
            if (got != want) notices.Add($"{status} {age}분 오류={readError}: {got}");
        }
        assert(notices.Count == 0 && UsageState.NoticeOf(null, false, Now) == UsageNotice.None && UsageState.NoticeOf(null, true, Now) == UsageNotice.Unreadable &&
               !UsageState.NeedsAction(UsageNotice.Stale) && UsageState.NeedsAction(UsageNotice.Failed) && UsageState.NeedsAction(UsageNotice.Login) && UsageState.NeedsAction(UsageNotice.Unreadable),
            $"V3 상태 글자는 오류, 인증, 실패, 이전 순으로 하나만 나온다 {string.Join(" | ", notices)}");
        assert(UsageState.PopupBadge(Read("agy", "partial", 5, Win("주간", 50)), false, Now) == ("일부 확인", false) &&
               UsageState.PopupBadge(Read("agy", "error", 5, Win("주간", 50)), false, Now) == ("갱신 실패", true) &&
               UsageState.PopupBadge(Read("agy", "ok", 121, Win("주간", 50)), false, Now) == ("이전 값", false) &&
               UsageState.PopupBadge(Read("agy", "ok", 5, Win("주간", 50)), true, Now) == ("파일 오류", true) &&
               UsageState.PopupBadge(Read("agy", "ok", 5, Win("주간", 50)), false, Now) == ("정상", false),
            "V3 팝업 배지가 일부 확인과 방금 난 조회 실패를 알린다");
    }

    // V5: 실제 배치 경로에 태스크바 높이를 넣어, 두 줄이면 행간이 4px 이상이고 아니면 한 줄이다.
    static void Heights(Func<float, Case?, TaskbarUsageBar> make, ThemeTokens tokens, Action<bool, string> assert, string family)
    {
        var problems = new List<string>(); var seen = new List<string>();
        foreach (var scale in Scales) foreach (var taskbar in new[] { 32, 36, 40, 44, 48 })
        {
            using var bar = make(scale, null);
            bar.ApplySnapshot(Snapshot((int)Math.Round(taskbar * scale)));
            var bounds = bar.Placement.Bounds;
            if (!bar.Placement.Visible) { problems.Add($"{taskbar}px {scale}: 숨음"); continue; }
            using var surface = bar.RenderSurface(bounds.Width, bounds.Height, hoverOverride: false, lightTaskbarOverride: false);
            if (bar.LastLayout.Elements.Where(e => e.Part == BarPart.Percent).Select(e => e.Box.Y).Distinct().Count() == 1) { seen.Add($"{taskbar}@{scale * 100:0}=1행"); continue; }
            var texts = bar.LastLayout.Elements.Where(e => e.Text.Length > 0).Select(e => (e.Provider, Ink: InkOf(bar, e, tokens))).ToArray();
            var gap = (from a in texts from b in texts
                       where a.Provider == b.Provider && a.Ink.Bottom <= b.Ink.Top && a.Ink.Left < b.Ink.Right && b.Ink.Left < a.Ink.Right
                       select b.Ink.Top - a.Ink.Bottom).Min();
            seen.Add($"{taskbar}@{scale * 100:0}={gap}px");
            if (gap < 4) problems.Add($"태스크바 {taskbar}px {scale * 100:0}% 행간 {gap}px");
        }
        assert(problems.Count == 0 && seen.Count(s => s.EndsWith("1행")) == 8, $"V5 [{family}] 태스크바 높이 다섯 x 배율 넷에서 행간 4px 이상이거나 한 줄이다 ({string.Join(" ", seen)}) {string.Join(" | ", problems)}");
    }

    static Rectangle InkOf(TaskbarUsageBar bar, BarElement element, ThemeTokens tokens)
    {
        var area = Rectangle.Inflate(element.Box, 24, 24);
        using var alone = new Bitmap(area.Width, area.Height, PixelFormat.Format32bppPArgb);
        using (var g = Graphics.FromImage(alone)) { g.TranslateTransform(-area.X, -area.Y); bar.DrawElement(g, element, tokens); }
        var ink = new Pixels(alone).Ink();
        ink.Offset(area.X, area.Y);
        return ink;
    }

    // V6: 한 항목만 경고여도, 그 항목이 숨은 단계까지 모든 단계에 주황이 보인다. 경고가 없으면 어디에도 없다.
    static void HiddenWarnings(Func<float, Case?, TaskbarUsageBar> make, ThemeTokens tokens, Action<bool, string> assert, string family)
    {
        Case[] warned =
        [
            new("Claude 5시간", Claude(h5: 8), Agy()), new("Claude 주간", Claude(week: 8), Agy()), new("Fable", Claude(model: 8), Agy()),
            new("AGY 5시간", Claude(), Read("agy", "ok", 5, Win("5시간", 8), Win("주간", 87))), new("AGY 주간", Claude(), Read("agy", "ok", 5, Win("5시간", 95), Win("주간", 8))),
            new("AGY 인증", Claude(), Agy("needs_login")), new("AGY 낡은 조회 실패", Claude(), Agy("error", 121)), new("AGY 파일 오류", Claude(), Agy(), "agy"),
            new("AGY 값 없이 인증", Claude(), Read("agy", "needs_login", 5)), new("AGY 값 없이 조회 실패", Claude(), Read("agy", "error", 5)), new("AGY 읽은 적 없는 파일 오류", Claude(), null, "agy")
        ];
        Case[] calm = [Cases()[0], new("AGY 파일 없음", Claude(), null), new("AGY 오래됨", Claude(), Agy(age: 600)), new("AGY 방금 조회 실패", Claude(), Agy("error"))];
        var problems = new List<string>(); using var bar = make(1f, null);
        int Orange(Case shown, (TaskbarRenderMode Mode, int Count, int Height) tier)
        {
            Show(bar, shown);
            bar.PlacePreview(tier.Mode, tier.Count, tier.Height);
            var size = bar.Placement.Bounds.Size;
            using var surface = bar.RenderSurface(size.Width, size.Height, hoverOverride: false, lightTaskbarOverride: false);
            return new Pixels(surface).Count(tokens.TaskbarAttention);
        }
        foreach (var tier in Tiers)
        {
            foreach (var shown in warned) if (Orange(shown, tier) == 0) problems.Add($"{shown.Name} 경고가 {tier.Mode}{tier.Count}/{tier.Height}에서 안 보임");
            foreach (var shown in calm) if (Orange(shown, tier) is > 0 and var extra) problems.Add($"{shown.Name}: 경고가 아닌데 {tier.Mode}{tier.Count}/{tier.Height}에 주황 {extra}px");
        }
        assert(problems.Count == 0, $"V6 [{family}] 경고 {warned.Length}종이 축약 단계 {Tiers.Length}개 모두에서 보이고, 경고가 아닌 {calm.Length}종에는 주황이 없다 {string.Join(" | ", problems.Take(4))}");
        Show(bar, Cases()[0]);
        string More(TaskbarRenderMode mode, int count, int height) => bar.Compose(mode, count, height, Now).Elements.FirstOrDefault(e => e.Part == BarPart.More)?.Text ?? "";
        assert(More(TaskbarRenderMode.Full, 2, 40) == "" && More(TaskbarRenderMode.Compact, 2, 40) == "" && More(TaskbarRenderMode.Compact, 1, 40) == "+1" && More(TaskbarRenderMode.Minimal, 1, 40) == "+2" &&
               More(TaskbarRenderMode.Compact, 2, 26) == "+1" && More(TaskbarRenderMode.Compact, 1, 26) == "+2",
            $"V6 [{family}] +N은 막대에 보이지 않는 공급자와 모델 열의 수다");
        // 옆 열에는 하나만 들어간다. 넷째 창은 전체 단계에서도 +1로 센다.
        BarElement? Badge(double fable, double opus, TaskbarRenderMode mode, int count)
        {
            Show(bar, new("", Read("claude", "ok", 5, Win("5시간", 47), Win("주간", 95), Win("Fable 주간", fable), Win("Opus 주간", opus)), Agy()));
            return bar.Compose(mode, count, 40, Now).Elements.FirstOrDefault(e => e.Part == BarPart.More);
        }
        assert(Badge(94, 60, TaskbarRenderMode.Full, 2) is { Text: "+1", Ink: BarInk.Muted } && Badge(94, 60, TaskbarRenderMode.Minimal, 1) is { Text: "+3", Ink: BarInk.Muted } &&
               Badge(8, 5, TaskbarRenderMode.Full, 2) is { Text: "+1", Ink: BarInk.Attention } && Badge(8, 60, TaskbarRenderMode.Full, 2) is { Text: "+1", Ink: BarInk.Muted },
            $"V6 [{family}] 옆 열에 못 들어간 모델 창도 +N으로 세고, 그것이 부족하면 주황이다");
    }

    // V7: 같은 프로브 결과로 몇 번 다시 배치해도 실패로 세지 않는다. 새 실패가 두 번 이어져야 숨는다.
    static void ProbeGrace(Func<float, TaskbarUsageBar> make, Action<bool, string> assert)
    {
        using var bar = make(1f);
        var good = Snapshot(48); var bad = good with { ExplorerLayoutReliable = false };
        var steps = new List<string>();
        void Step(string name, bool visible) { if (bar.Placement.Visible != visible) steps.Add($"{name}: 보임={bar.Placement.Visible}"); }
        void Refresh(int times) { for (var i = 0; i < times; i++) Show(bar, Cases()[i % 2]); }
        bar.ApplySnapshot(good); Step("정상 프로브", true);
        bar.ApplySnapshot(bad); Step("실패 1회", true);
        Refresh(5); Step("실패 1회 뒤 사용량 갱신 5회", true);
        bar.ApplySnapshot(good); bar.ApplySnapshot(bad); Refresh(2); Step("정상 뒤 다시 실패 1회", true);
        bar.ApplySnapshot(bad); Step("실패 2회 연속", false);
        Refresh(3); Step("숨은 뒤 사용량 갱신", false);
        bar.ApplySnapshot(good); Step("정상 회복", true);
        assert(steps.Count == 0, $"V7 사용량 갱신은 프로브 실패로 세지 않고, 새 실패가 두 번 이어질 때만 숨는다 {string.Join(" | ", steps)}");
    }

    // 한 줄 배치에서는 상태 글자가 붙으면 넓어진다. 폭을 정한 뒤 시간이 흘러도 다시 배치하기 전에는 창보다 넓게 그리지 않는다.
    static void ClockDrift(Func<Func<DateTimeOffset>, TaskbarUsageBar> make, Action<bool, string> assert)
    {
        var at = Now; var shown = new Case("", Claude(age: 119), Agy(age: 119));
        using var bar = make(() => at);
        bar.ApplySnapshot(Snapshot(32)); Show(bar, shown);
        int Drawn() { using var surface = bar.RenderSurface(bar.Placement.Bounds.Width, bar.Placement.Bounds.Height); return bar.LastLayout.LogicalWidth; }
        var placed = bar.Placement.Bounds.Width; var fresh = Drawn();
        at = Now.AddMinutes(2);
        var drifted = Drawn();
        Show(bar, shown);
        assert(fresh == placed && drifted == placed && bar.Placement.Bounds.Width > placed && Drawn() == bar.Placement.Bounds.Width,
            $"V2 시간이 흘러 상태 글자가 붙어도 창보다 넓게 그리지 않고, 다시 배치하면 함께 넓어진다 ({placed}px, {bar.Placement.Bounds.Width}px)");
    }

    // L1, L2, L4: 상태가 바뀌어도 폭이 같고, 줄이기 전 막대가 보이던 조건에서는 새 막대도 보인다.
    static void Widths(Func<float, Case?, TaskbarUsageBar> make, Action<bool, string> assert, string family)
    {
        var isDefault = family == WidgetSettings.DefaultFont;
        string[] steady = ["정상", "모두 100%", "초기화 임박한 한 자리와 소수", "부족 0·9·10%", "부족 소수", "부족 두 자리", "오래됨", "오래된 부족", "낡은 조회 실패", "방금 조회 실패", "인증 필요", "파일 읽기 오류", "5시간 초기화 지남"];
        var cases = Cases().Where(c => steady.Contains(c.Name)).ToArray(); var widths = new List<int>(); var drift = new List<string>();
        foreach (var scale in Scales)
        {
            using var bar = make(scale, null);
            var set = cases.Select(shown => { Show(bar, shown); bar.PlacePreview(TaskbarRenderMode.Full, 2, 40); return bar.Placement.Bounds.Width; }).Distinct().ToArray();
            widths.Add(set[0]); if (set.Length > 1) drift.Add($"{scale * 100:0}%: {string.Join(",", set)}");
        }
        assert(cases.Length == steady.Length && drift.Count == 0 && (!isDefault || widths.Zip([352, 440, 528, 704]).All(w => Math.Abs(w.First - w.Second) <= 1)),
            $"L1 [{family}] 상태 {cases.Length}종에서 폭이 {string.Join("·", widths)}px로 같다 {string.Join(" | ", drift)}");

        using var one = make(1f, Cases().First(c => c.Name == "모델 창 없음"));
        var plain = one.Compose(TaskbarRenderMode.Full, 2, 40, Now);
        assert(plain.Elements.Count(e => e.Part == BarPart.Label && e.Provider == "claude") == 2 && (!isDefault || plain.LogicalWidth == 307), $"L4 [{family}] 모델별 주간 창이 없으면 모델 열도 없다 (폭 {plain.LogicalWidth})");

        if (!isDefault) return;
        using var current = make(1f, null);
        int W(TaskbarRenderMode mode, int count) => current.Compose(mode, count, 40, Now).LogicalWidth;
        int full = W(TaskbarRenderMode.Full, 2), two = W(TaskbarRenderMode.Compact, 2), single = W(TaskbarRenderMode.Compact, 1), minimal = W(TaskbarRenderMode.Minimal, 1);
        var lost = new List<string>(); var before = 0;
        foreach (var monitor in new[] { 1920, 2560, 3840 }) foreach (var music in new[] { false, true }) foreach (var scale in Scales)
        {
            int S(int v) => (int)Math.Round(v * scale, MidpointRounding.AwayFromZero);
            // 2026-12-21에 이 PC에서 잰 배치: 시작~앱 단추 885px 가운데, 트레이 322px, 음악 위젯 12~342px.
            var obstacles = Enumerable.Range(0, 20).Select(i => new TaskbarObstacle("uia", "button", monitor / 2 - S(885) / 2 + S(885) * i / 20, monitor / 2 - S(885) / 2 + S(885) * (i + 1) / 20))
                .Append(new("win32-tray", "tray", monitor - S(322), monitor)).ToList();
            if (music) obstacles.Add(new("top-widget", "music", S(12), S(342)));
            TaskbarPlacementResult Place(int f, int c1, int c2, int min) => TaskbarLayout.Solve(new(new Rectangle(0, 0, monitor, S(48)), true, false, false, true, 2, "left", 0, S(8), S(40), S(f), [S(c1), S(c2)], obstacles, true, MinimalWidthPx: S(min)));
            if (!Place(305, 148, 227, 0).Visible) continue;
            before++;
            if (!Place(full, single, two, minimal).Visible) lost.Add($"{monitor}px {scale * 100:0}% 음악={music}");
        }
        assert(before > 0 && lost.Count == 0, $"L2 이전 막대가 보이던 {before}개 조건에서 새 막대(전체 {full} · 게이지 없음 {two} · 하나 {single} · 최소 {minimal})도 보인다 {string.Join(" | ", lost)}");
    }

    // 막대, 팝업, 본체 위젯이 같은 값에서 같은 때에만 주황을 쓴다. 본체 위젯은 시각을 받지 않아 이 검사만 지금 시각을 쓴다.
    static void SharedVerdict(string root, string temp, ThemeEngine themes, Action<bool, string> assert)
    {
        var directory = Path.Combine(temp, "shared"); Directory.CreateDirectory(directory);
        var tokens = themes.Resolve(ThemeMode.Dark); var real = DateTimeOffset.Now; var problems = new List<string>();
        UsageRow[] one = [Rows[0]];
        UsageReading Reading(double remaining, double hoursAgo, string status, double resetHours, string window = "주간")
            => new(1, "claude", "subscription", status, real.AddHours(-hoursAgo).ToString("o"), [new(window, 100 - remaining, real.AddHours(resetHours).ToString("o"))], $"{window} {100 - remaining}%", "claude_cli_usage");
        const string None = "---", All = "막팝본";
        // 주황이 나와야 할 화면, 게이지가 파란지, 본체에 페이스 눈금이 있는지, 본체 글자.
        foreach (var (name, reading, warned, healthy, tick, mark) in new (string, UsageReading, string, bool, bool, string)[]
        {
            ("정상", Reading(60, 0.1, "ok", 100), None, true, true, "주간 · 60% 남음"), ("부족", Reading(12, 0.1, "ok", 100), All, false, true, "주간 · ! 12% 남음"),
            ("오래된 넉넉함", Reading(60, 10, "ok", 100), None, false, false, "이전 · 주간 · 60% 남음"), ("오래된 부족", Reading(12, 10, "ok", 100), All, false, false, "이전 · 주간 · ! 12% 남음"),
            ("초기화 지남", Reading(3, 1, "ok", -0.2), None, false, false, "주간 · –"), ("초기화 임박", Reading(12, 0.1, "ok", 5), None, true, true, "주간 · 12% 남음"),
            ("초기화 직후에 읽은 앞 창의 값", Reading(60, 0.1, "ok", -0.11), None, false, false, "주간 · –"),
            ("방금 조회 실패", Reading(60, 0.1, "error", 100), "-팝-", true, true, "주간 · 60% 남음"), ("낡은 조회 실패", Reading(60, 10, "error", 100), All, false, false, "실패 · 주간 · 60% 남음"),
            ("인증 필요", Reading(60, 0.1, "needs_login", 100), All, true, true, "인증 · 주간 · 60% 남음"), ("낡은 인증 필요", Reading(60, 10, "needs_login", 100), All, false, false, "인증 · 주간 · 60% 남음"),
            ("소수", Reading(47.5, 0.1, "ok", 80), None, true, true, "주간 · 48% 남음")
        })
        {
            var readings = new Dictionary<string, UsageReading> { ["claude"] = reading }; var none = new HashSet<string>();
            using var bar = new TaskbarUsageBar(new UsageRefresher(root, temp), one, readings, none, new(), null, themes, () => tokens, WidgetSettings.Family(null), new ContextMenuStrip(), () => { }, preview: true, clock: () => real);
            using var barImage = bar.RenderSurface(bar.Placement.Bounds.Width, bar.Placement.Bounds.Height, hoverOverride: false, lightTaskbarOverride: false);
            using var popup = new TaskbarUsagePopup(one, readings, none, new UsageRefresher(root, temp), () => { }, tokens, WidgetSettings.Family(null), 1f, new Rectangle(8, 1396, 305, 40), new Rectangle(0, 0, 2560, 1392), preview: true, clock: () => real);
            popup.CreateControl();
            using var popupImage = new Bitmap(popup.Width, popup.Height); popup.DrawToBitmap(popupImage, popup.ClientRectangle);
            File.WriteAllText(Path.Combine(directory, "usage-claude.json"), JsonSerializer.Serialize(reading, Program.Json));
            using var widget = new Widget(root, true, directory, 400, 1f, new WidgetSettings(null, directory, 47950, null, Usage: one), ThemeMode.Dark);
            widget.CreateControl();
            using var widgetImage = new Bitmap(widget.Width, widget.Height); widget.DrawToBitmap(widgetImage, widget.ClientRectangle);
            var layoutPath = Path.Combine(directory, "layout.json"); widget.SaveLayout(layoutPath);
            using var json = JsonDocument.Parse(File.ReadAllText(layoutPath));
            var label = json.RootElement.GetProperty("usageLabels").GetProperty("claude")[0].GetString();
            int[] orange = [new Pixels(barImage).Count(tokens.TaskbarAttention), new Pixels(popupImage).Count(tokens.Attention), new Pixels(widgetImage).Count(tokens.Attention)];
            if (orange.Zip(All, warned).Any(x => x.First > 0 != (x.Second == x.Third))) problems.Add($"{name}: 막대·팝업·본체 주황 {string.Join("/", orange)}px");
            // 본체에는 파란 단추 테두리가 있어 게이지 안만 센다.
            var gauge = json.RootElement.GetProperty("usageGaugeBounds").GetProperty("claude")[0];
            var inside = new Rectangle(gauge.GetProperty("x").GetInt32(), gauge.GetProperty("y").GetInt32(), gauge.GetProperty("width").GetInt32(), gauge.GetProperty("height").GetInt32());
            int[] blue = [new Pixels(barImage).Count(tokens.TaskbarProgress), new Pixels(popupImage).Count(tokens.GaugeFill), new Pixels(widgetImage).Count(tokens.GaugeFill, inside.Contains)];
            if (blue.Any(count => count > 0 != healthy)) problems.Add($"{name}: 막대·팝업·본체 파랑 {string.Join("/", blue)}px");
            // 게이지 위로 삐져나온 눈금 끝을 본다.
            var ticked = Enumerable.Range(inside.Left + 2, inside.Width - 4).Any(x => Distance(new Pixels(widgetImage).At(x, inside.Top - 1), new Pixels(widgetImage).At(inside.Left - 4, inside.Top - 1)) > 60);
            if (ticked != tick) problems.Add($"{name}: 본체 페이스 눈금={ticked}");
            if (label != mark) problems.Add($"{name}: 본체 글자 '{label}'");
            if (widget.UsageTooltip("claude") is var tip && tip.Contains('%') == mark.EndsWith('–')) problems.Add($"{name}: 본체 툴팁 '{tip.ReplaceLineEndings(" / ")}'");
        }
        assert(problems.Count == 0, $"V3 막대, 팝업, 본체 위젯과 그 툴팁이 같은 판정을 쓴다(열두 상태) {string.Join(" | ", problems)}");

        // 길이를 모르는 한도도 부족하면 본체가 초기화 시각을 보인다.
        File.WriteAllText(Path.Combine(directory, "usage-claude.json"), JsonSerializer.Serialize(Reading(12, 0.1, "ok", 30, "월간한도"), Program.Json));
        using var monthly = new Widget(root, true, directory, 400, 1f, new WidgetSettings(null, directory, 47950, null, Usage: one), ThemeMode.Dark);
        assert(monthly.TestUsageTexts().SequenceEqual([$"! 12% · {TaskbarLayout.ShortKoreaReset(real.AddHours(30).ToString("o"), real)}"]), $"V3 본체 위젯이 길이를 모르는 한도의 초기화 시각을 보인다: {string.Join(" | ", monthly.TestUsageTexts())}");
    }

    static TaskbarSnapshot Snapshot(int height) => new(IntPtr.Zero, new Rectangle(0, 0, 3840, height), new Rectangle(0, 0, 3840, 2160), true, false, true, [], false);
    static int Distance(Color a, Color b) => Math.Abs(a.R - b.R) + Math.Abs(a.G - b.G) + Math.Abs(a.B - b.B);

    sealed class Pixels
    {
        readonly int[] data;
        readonly int width, height;
        internal Pixels(Bitmap bitmap)
        {
            (width, height) = (bitmap.Width, bitmap.Height);
            data = new int[width * height];
            var bits = bitmap.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
            Marshal.Copy(bits.Scan0, data, 0, data.Length);
            bitmap.UnlockBits(bits);
        }
        internal Color At(int x, int y) => x < 0 || y < 0 || x >= width || y >= height ? Color.FromArgb(0) : Color.FromArgb(data[y * width + x]);
        internal Rectangle Ink(int minAlpha = 64)
        {
            int left = width, top = height, right = -1, bottom = -1;
            for (var y = 0; y < height; y++) for (var x = 0; x < width; x++)
                if ((data[y * width + x] >>> 24) >= minAlpha) { left = Math.Min(left, x); top = Math.Min(top, y); right = Math.Max(right, x); bottom = Math.Max(bottom, y); }
            return right < 0 ? Rectangle.Empty : Rectangle.FromLTRB(left, top, right + 1, bottom + 1);
        }
        // 가장 진한 픽셀. 글자의 제 색은 여기서만 믿을 수 있다.
        internal Point Peak()
        {
            var best = 0;
            for (var i = 1; i < data.Length; i++) if ((data[i] >>> 24) > (data[best] >>> 24)) best = i;
            return new Point(best % width, best / width);
        }
        internal int Count(Color color, Func<int, int, bool>? where = null)
        {
            var count = 0;
            for (var y = 0; y < height; y++) for (var x = 0; x < width; x++)
            {
                var pixel = Color.FromArgb(data[y * width + x]);
                if (pixel.A >= 200 && Distance(pixel, color) <= 9 && (where is null || where(x, y))) count++;
            }
            return count;
        }
    }
}
