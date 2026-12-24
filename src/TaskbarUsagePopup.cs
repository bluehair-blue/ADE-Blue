using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.Text.RegularExpressions;

namespace AdeBlue;

// 공급자가 실패했으면 Message는 비어 있고 까닭은 UsageRefresher.FailureOf에 있다.
sealed record RefreshRunResult(bool Ok, string Message);

// 손으로 누른 새로고침과 낡은 값의 자동 새로고침: 한 번에 하나만 돌고, 성공 시 5초 쿨다운, 45초 타임아웃 프로세스 트리 종료, 종료 시 정리.
// 상태를 만지고 시작과 끝을 알리는 일은 UI 스레드에서만 한다. 프로세스를 띄우고 기다리는 일만 밖에서 한다.
sealed partial class UsageRefresher : IDisposable
{
    readonly string root;
    readonly string dataDir;
    readonly Dictionary<string, long> lastSucceededTick = new(StringComparer.OrdinalIgnoreCase);
    readonly Dictionary<string, long> lastTriedTick = new(StringComparer.OrdinalIgnoreCase);
    readonly Dictionary<string, (string Message, string? ObservedAt)> failures = new(StringComparer.OrdinalIgnoreCase);
    readonly Func<long> tick;
    readonly Func<ProcessStartInfo, Process?> start;
    readonly CancellationTokenSource shutdownCts = new();
    const long CooldownMs = 5000;
    const int TimeoutMs = 45000;
    const long AutoIntervalMs = 10 * 60_000;

    internal event Action? RefreshStarted;
    internal event Action<RefreshRunResult>? RefreshCompleted;

    internal UsageRefresher(string root, string dataDir, Func<long>? tick = null, Func<ProcessStartInfo, Process?>? start = null)
        => (this.root, this.dataDir, this.tick, this.start) = (root, dataDir, tick ?? (() => Environment.TickCount64), start ?? Process.Start);

    internal bool AnyRefreshing { get; private set; }
    // 지금 보이는 값을 새로 읽으려다 실패한 까닭. 게시 스크립트는 실패하면 앞선 관측 시각을 남기므로, 시각이 달라졌으면 그 뒤에 예약 작업이 성공한 것이다.
    internal string? FailureOf(string provider, UsageReading? reading) => failures.TryGetValue(provider, out var last) && last.ObservedAt == reading?.ObservedAt ? last.Message : null;

    internal string? FindScript(string provider)
    {
        if (!UsageRow.ValidId(provider) || !Directory.Exists(root)) return null;
        var expected = $"Refresh-{provider}Usage.ps1";
        try
        {
            foreach (var file in Directory.EnumerateFiles(root, "Refresh-*Usage.ps1", SearchOption.TopDirectoryOnly))
            {
                if (string.Equals(Path.GetFileName(file), expected, StringComparison.OrdinalIgnoreCase))
                    return file;
            }
        }
        catch { }
        return null;
    }

    internal static string? ResolvePwsh()
    {
        var programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        string[] candidates = [
            Path.Combine(programFiles, "PowerShell", "7", "pwsh.exe"),
            Path.Combine(programFiles, "PowerShell", "7-preview", "pwsh.exe")
        ];
        foreach (var path in candidates)
            if (File.Exists(path)) return path;
        var pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
        foreach (var raw in pathEnv.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            try
            {
                var dir = raw.Trim();
                // 상대 경로는 현재 작업 디렉터리 가로채기를 막기 위해 무시한다.
                if (!Path.IsPathRooted(dir)) continue;
                var candidate = Path.Combine(dir, "pwsh.exe");
                if (File.Exists(candidate)) return Path.GetFullPath(candidate);
            }
            catch { }
        }
        return null;
    }

    // 위젯의 1분 타이머가 부른다. 낡은 값은 실패했든 손으로 눌렀든 공급자마다 10분에 한 번을 넘기지 않는다. 새로 읽을 값이 없으면 null이다.
    internal Task<RefreshRunResult>? RefreshStale(IReadOnlyList<UsageRow> rows, IReadOnlyDictionary<string, UsageReading> readings, DateTimeOffset now)
    {
        if (AnyRefreshing) return null;
        // 낡기 전의 시도는 세지 않는다. 세면 초기화 무렵에 손으로 눌렀을 때 초기화된 뒤의 값이 10분까지 늦는다.
        bool TriedLately(string provider, TimeSpan overdue) => lastTriedTick.TryGetValue(provider, out var last) && tick() - last < Math.Min(AutoIntervalMs, overdue.TotalMilliseconds);
        var due = rows.Where(row => readings.TryGetValue(row.Id, out var reading) && Usage.Overdue(reading, now) is { Ticks: > 0 } overdue && !TriedLately(row.Id, overdue) && FindScript(row.Id) is not null).ToArray();
        return due.Length == 0 ? null : RefreshAllAsync(due, readings);
    }

    internal async Task<RefreshRunResult> RefreshAllAsync(IReadOnlyList<UsageRow> rows, IReadOnlyDictionary<string, UsageReading> readings)
    {
        RefreshRunResult outcome;
        AnyRefreshing = true;
        try
        {
            var targets = new List<(UsageRow Row, string Script)>();
            var missing = new List<string>();
            foreach (var row in rows)
            {
                if (FindScript(row.Id) is not { } script) missing.Add(row.Label);
                else if (!lastSucceededTick.TryGetValue(row.Id, out var last) || tick() - last >= CooldownMs) targets.Add((row, script));
            }
            foreach (var (row, _) in targets) lastTriedTick[row.Id] = tick();
            var observed = targets.Select(t => readings.GetValueOrDefault(t.Row.Id)?.ObservedAt).ToArray();
            var tasks = targets.Select(t => RunOneAsync(t.Row, t.Script)).ToArray();
            RefreshStarted?.Invoke();
            var reasons = await Task.WhenAll(tasks);
            for (var i = 0; i < reasons.Length; i++)
            {
                var id = targets[i].Row.Id;
                // 실패한 실행은 쿨다운에 넣지 않아 사용자가 즉시 재시도할 수 있게 한다.
                if (reasons[i] is { } reason) failures[id] = (reason, observed[i]);
                else { failures.Remove(id); lastSucceededTick[id] = tick(); }
            }
            outcome = missing.Count == rows.Count ? new(false, $"스크립트 없음 ({string.Join(", ", missing)})")
                : reasons.Any(reason => reason is not null) ? new(false, "")
                : new(true, "갱신 완료" + (missing.Count > 0 ? $" · 스크립트 없음: {string.Join(", ", missing)}" : ""));
        }
        catch (Exception ex)
        {
            outcome = new(false, "갱신 오류: " + ex.Message);
        }
        AnyRefreshing = false;
        RefreshCompleted?.Invoke(outcome);
        return outcome;
    }

    // 성공하면 null, 실패하면 까닭이다.
    async Task<string?> RunOneAsync(UsageRow row, string script)
    {
        try
        {
            // 띄우는 데 20ms쯤 걸린다. 위젯이 멈칫하지 않게 UI 스레드 밖에서 한다.
            using var process = await Task.Run(() => Launch(script)).ConfigureAwait(false);
            if (process is null) return "pwsh 7.5+ 필요";
            var stdoutTask = process.StandardOutput.ReadToEndAsync();
            var stderrTask = process.StandardError.ReadToEndAsync();
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(shutdownCts.Token);
            cts.CancelAfter(TimeoutMs);
            try
            {
                await process.WaitForExitAsync(cts.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                try { process.Kill(entireProcessTree: true); } catch { }
                return $"{row.Label}: {(shutdownCts.IsCancellationRequested ? "취소됨" : "시간 초과")}";
            }
            // 자식이 파이프 핸들을 상속해 남아 있어도 무한 대기하지 않도록 출력 읽기를 2초로 제한한다.
            var err = "";
            try { err = (await stderrTask.WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false)).Trim(); } catch { }
            try { _ = await stdoutTask.WaitAsync(TimeSpan.FromSeconds(1)).ConfigureAwait(false); } catch { }
            // 거절은 예약 작업이 먼저 더 새 값을 게시했다는 뜻이다.
            if (process.ExitCode == 0 || err.Contains("Refusing older usage reading")) return null;
            var reason = ReasonOf(err) ?? $"종료 코드 {process.ExitCode}";
            if (reason.Length > 48) reason = reason[..48] + "…";
            return $"{row.Label}: {reason}";
        }
        catch (Exception ex)
        {
            return $"{row.Label}: {ex.Message}";
        }
    }

    // pwsh가 없으면 null이다.
    Process? Launch(string script)
    {
        if (ResolvePwsh() is not { } pwsh) return null;
        var psi = new ProcessStartInfo(pwsh)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            WorkingDirectory = root
        };
        foreach (var argument in new[] { "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-File", script, "-DataDirectory", dataDir }) psi.ArgumentList.Add(argument);
        return start(psi);
    }

    // 조회 도구는 "Claude usage unavailable: 까닭" 한 줄을 적는다. pwsh가 던진 오류는 첫 줄이 스크립트 경로이고, 까닭은 틀린 곳을 가리키는 물결줄 다음에 온다.
    internal static string? ReasonOf(string error)
    {
        const string told = "usage unavailable:";
        var lines = AnsiColor().Replace(error, "").Split('\n').Select(line => line.Trim().TrimStart('|', ' ')).Where(line => line.Length > 0).ToArray();
        var reason = lines.FirstOrDefault(line => line.Contains(told))?.Split(told)[^1].Trim() ?? lines.Skip(Array.FindLastIndex(lines, line => line.StartsWith('~')) + 1).FirstOrDefault();
        return string.IsNullOrEmpty(reason) ? null : reason;
    }
    [GeneratedRegex(@"\x1b\[[0-9;]*m")] private static partial Regex AnsiColor();

    // 막 띄우는 중인 조회가 이 토큰을 보고 프로세스를 거두므로 토큰은 없애지 않는다.
    public void Dispose() => shutdownCts.Cancel();
}

sealed class TaskbarUsagePopup : Form
{
    readonly IReadOnlyList<UsageRow> rows;
    readonly UsageRefresher refresher;
    // 닫히기 직전에 부른다. 막대가 쓰던 앱에 전경을 먼저 돌려준다.
    readonly Action closing;
    Rectangle anchorBar;
    Rectangle workArea;
    Color bgColor, cardColor, fgColor, secondaryColor, mutedColor, accentColor, progressColor, borderColor, trackColor, attentionColor, hoverColor;
    readonly string fontFamily;
    readonly bool preview;
    readonly Func<DateTimeOffset> clock;
    float scale;
    Font titleFont = null!, normalFont = null!, smallFont = null!, boldSmallFont = null!;
    readonly Button refreshButton = new();
    readonly List<(Rectangle Rect, string Url)> linkTargets = [];
    IReadOnlyDictionary<string, UsageReading> readings;
    IReadOnlySet<string> readErrors;
    // 이 팝업이 떠 있는 동안 끝난 새로고침.
    RefreshRunResult? outcome;
    Point? hoverPoint;

    const int LogicalWidth = 340;
    const int MA_ACTIVATE = 1;
    int S(int logical) => (int)Math.Round(logical * scale, MidpointRounding.AwayFromZero);

    protected override bool ShowWithoutActivation => true;

    // TopMost 속성을 쓰면 호버로 뜨는 순간 포커스를 가져가 올라간 할 일 위젯이 내려간다.
    protected override CreateParams CreateParams
    {
        get
        {
            var cp = base.CreateParams;
            if (!preview) cp.ExStyle |= TaskbarUsageBar.WS_EX_TOPMOST | TaskbarUsageBar.WS_EX_NOACTIVATE | TaskbarUsageBar.WS_EX_TOOLWINDOW;
            return cp;
        }
    }

    // 눌러서 고정한 팝업은 마우스가 떠나도 남고, Esc나 포커스 상실로 닫힌다.
    internal bool Pinned { get; private set; }
    // 고정하기 직전에 전경이던 창. 우리 관제 창일 수도 있다.
    internal IntPtr ForegroundBefore { get; private set; }

    internal void Pin()
    {
        Pinned = true;
        ForegroundBefore = TaskbarHost.GetForegroundWindow();
        TaskbarHost.SetForegroundWindow(Handle);
    }

    protected override void OnDeactivate(EventArgs e)
    {
        base.OnDeactivate(e);
        if (preview || IsDisposed || !IsHandleCreated) return;
        // 활성화가 옮겨 가는 도중에 닫으면 우리 관제 창을 눌렀을 때 그 창이 포커스를 얻지 못한다.
        BeginInvoke(() => { if (!IsDisposed && TaskbarHost.GetForegroundWindow() != Handle) Close(); });
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == TaskbarUsageBar.WM_MOUSEACTIVATE)
        {
            // WS_EX_NOACTIVATE 창을 누르면 Windows는 이 스레드 안에서만 활성 창으로 만들고 전경은 쓰던 앱에 둔다. 그러면 Esc가 그 앱으로 간다.
            Pin();
            m.Result = (IntPtr)MA_ACTIVATE;
            return;
        }
        base.WndProc(ref m);
    }

    internal TaskbarUsagePopup(
        IReadOnlyList<UsageRow> rows,
        IReadOnlyDictionary<string, UsageReading> readings,
        IReadOnlySet<string> readErrors,
        UsageRefresher refresher,
        Action closing,
        ThemeTokens theme,
        string fontFamily,
        float scale,
        Rectangle anchorBar,
        Rectangle workArea,
        bool preview = false,
        Func<DateTimeOffset>? clock = null)
    {
        this.rows = rows;
        this.readings = readings;
        this.readErrors = readErrors;
        this.refresher = refresher;
        this.closing = closing;
        this.anchorBar = anchorBar;
        this.workArea = workArea;
        this.fontFamily = fontFamily;
        this.preview = preview;
        this.clock = clock ?? (() => DateTimeOffset.Now);

        Text = "ADE Blue 사용량 상세";
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        AutoScaleMode = AutoScaleMode.None;
        DoubleBuffered = true;
        KeyPreview = true;

        refreshButton.FlatStyle = FlatStyle.Flat;
        refreshButton.FlatAppearance.BorderSize = 1;
        refreshButton.Cursor = Cursors.Hand;
        // WinForms는 잠긴 단추의 글자를 바탕색에서 어둡게 만든 색으로 그린다. 다크 테마에서는 바탕에 묻혀 보이지 않는다.
        refreshButton.Paint += (_, e) =>
        {
            if (refreshButton.Enabled) return;
            var inside = Rectangle.Inflate(refreshButton.ClientRectangle, -2, -2);
            using var card = new SolidBrush(cardColor);
            e.Graphics.FillRectangle(card, inside);
            TextRenderer.DrawText(e.Graphics, refreshButton.Text, refreshButton.Font, inside, mutedColor, TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding);
        };
        SyncButton();
        refreshButton.Click += (_, _) => _ = refresher.RefreshAllAsync(rows, this.readings);
        Controls.Add(refreshButton);
        if (!preview) { refresher.RefreshStarted += SyncButton; refresher.RefreshCompleted += OnRefreshCompleted; }
        ApplyTheme(theme);
        ApplyScale(scale);
        Arrange();

        KeyDown += (_, e) => { if (e.KeyCode == Keys.Escape) Close(); };
        MouseMove += (_, e) =>
        {
            hoverPoint = e.Location;
            Cursor = linkTargets.Any(t => t.Rect.Contains(e.Location)) ? Cursors.Hand : Cursors.Default;
            Invalidate();
        };
        MouseLeave += (_, _) => { hoverPoint = null; Cursor = Cursors.Default; Invalidate(); };
        MouseClick += (_, e) =>
        {
            if (e.Button != MouseButtons.Left) return;
            var hit = linkTargets.FirstOrDefault(t => t.Rect.Contains(e.Location));
            if (hit.Url is not null)
                try { Process.Start(new ProcessStartInfo(hit.Url) { UseShellExecute = true }); } catch { }
        };
    }

    internal void ApplyTheme(ThemeTokens tokens)
    {
        if (IsDisposed) return;
        bgColor = tokens.Canvas;
        cardColor = tokens.Card;
        hoverColor = tokens.CardHover;
        fgColor = tokens.TextPrimary;
        secondaryColor = tokens.TextSecondary;
        mutedColor = tokens.TextMuted;
        accentColor = tokens.AccentInk;
        progressColor = tokens.GaugeFill;
        borderColor = tokens.BorderSubtle;
        trackColor = tokens.GaugeTrack;
        attentionColor = tokens.Attention;
        BackColor = bgColor;
        ForeColor = fgColor;
        refreshButton.FlatAppearance.BorderColor = borderColor;
        refreshButton.FlatAppearance.MouseOverBackColor = hoverColor;
        refreshButton.FlatAppearance.MouseDownBackColor = hoverColor;
        refreshButton.BackColor = cardColor;
        refreshButton.ForeColor = secondaryColor;
        refreshButton.Invalidate();
        Invalidate();
    }

    internal void UpdateUsage(IReadOnlyDictionary<string, UsageReading> nextReadings, IReadOnlySet<string> nextErrors)
    {
        if (IsDisposed) return;
        readings = nextReadings;
        readErrors = nextErrors;
        if (ComputePopupSize() != Size) Arrange();
        Invalidate();
    }

    // 열려 있는 동안 배율이 바뀌거나 막대가 자리를 옮기면 막대가 부른다.
    internal void Follow(float nextScale, Rectangle bar, Rectangle area)
    {
        if (IsDisposed || (nextScale == scale && bar == anchorBar && area == workArea)) return;
        (anchorBar, workArea) = (bar, area);
        if (nextScale != scale) ApplyScale(nextScale);
        Arrange();
        Invalidate();
    }

    void ApplyScale(float factor)
    {
        Font[] old = [titleFont, normalFont, smallFont, boldSmallFont];
        scale = factor;
        Font Make(float px, FontStyle style) => new(fontFamily, MathF.Floor(px * scale), style, GraphicsUnit.Pixel);
        titleFont = Make(15, FontStyle.Bold);
        normalFont = Make(13, FontStyle.Bold);
        smallFont = Make(12, FontStyle.Regular);
        boldSmallFont = Make(12, FontStyle.Bold);
        refreshButton.Font = smallFont;
        foreach (var f in old) f?.Dispose();
    }

    void Arrange()
    {
        Bounds = TaskbarLayout.ClampPopupBounds(anchorBar, ComputePopupSize(), workArea, S(8));
        refreshButton.Bounds = new Rectangle(Width - S(14) - S(76), S(14), S(76), S(26));
        ApplyRoundedRegion();
    }

    // 배율은 막대가 새 자리와 함께 Follow로 준다. WinForms의 제안대로 창만 커지면 글자와 배치가 옛 배율로 남는다.
    protected override void OnDpiChanged(DpiChangedEventArgs e)
    {
        e.Cancel = true;
        base.OnDpiChanged(e);
    }

    void SyncButton()
    {
        refreshButton.Enabled = !refresher.AnyRefreshing;
        refreshButton.Text = refresher.AnyRefreshing ? "갱신 중…" : "새로고침";
        Invalidate();
    }

    void OnRefreshCompleted(RefreshRunResult result) { outcome = result; SyncButton(); }

    // 맨 아래 문구. 닫혀 있을 때 돈 자동 새로고침이 실패했으면 그 까닭도 보인다.
    (string Text, bool Urgent) Status()
    {
        if (refresher.AnyRefreshing) return ("사용량을 확인하는 중입니다…", false);
        if (outcome is { Ok: false, Message.Length: > 0 }) return (outcome.Message, true);
        var reasons = string.Join(" · ", rows.Select(row => refresher.FailureOf(row.Id, readings.GetValueOrDefault(row.Id))).OfType<string>().Distinct());
        return reasons.Length > 0 ? (reasons, true) : (outcome?.Message ?? "", false);
    }

    Size ComputePopupSize()
    {
        var logicalH = 14 + 28 + 12; // 상단 여백 + 헤더 + 간격
        foreach (var row in rows)
        {
            readings.TryGetValue(row.Id, out var reading);
            var winCount = Math.Max(1, reading?.Windows.Length ?? 0);
            // 카드 패딩 + 공급자 헤더 + 창 줄들 + 확인 시각
            logicalH += 10 + 20 + 8 + winCount * 34 + 18 + 10 + 8;
        }
        if (rows.Count == 0) logicalH += 36;
        logicalH += 22; // 하단 상태/여백
        return new Size(S(LogicalWidth), S(logicalH));
    }

    void ApplyRoundedRegion()
    {
        var r = S(8);
        using var path = RoundedPath(new Rectangle(0, 0, Width, Height), r);
        Region = new Region(path);
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        linkTargets.Clear();

        using (var borderPen = new Pen(borderColor, Math.Max(1, S(1))))
        using (var outer = RoundedPath(new Rectangle(0, 0, Width - 1, Height - 1), S(8)))
            g.DrawPath(borderPen, outer);

        var pad = S(14);
        var y = pad;
        TextRenderer.DrawText(g, "사용량 상세", titleFont, new Rectangle(pad, y, S(160), S(26)), fgColor,
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding);

        y += S(38);

        var now = clock();
        var cardW = Width - pad * 2;
        foreach (var row in rows)
        {
            readings.TryGetValue(row.Id, out var reading);
            var hasErr = readErrors.Contains(row.Id);
            var windows = reading?.Windows ?? [];
            var winCount = Math.Max(1, windows.Length);
            var cardH = S(10 + 20 + 8 + winCount * 34 + 18 + 10);
            var cardRect = new Rectangle(pad, y, cardW, cardH);

            using (var cardBrush = new SolidBrush(cardColor))
            using (var cardPath = RoundedPath(cardRect, S(6)))
                g.FillPath(cardBrush, cardPath);

            var cy = cardRect.Top + S(10);
            var cx = cardRect.Left + S(12);
            var innerW = cardW - S(24);

            var labelRect = new Rectangle(cx, cy, S(120), S(20));
            var hovered = row.Link is not null && hoverPoint.HasValue && labelRect.Contains(hoverPoint.Value);
            var labelColor = hovered ? accentColor : fgColor;
            var textFlags = TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding | TextFormatFlags.EndEllipsis;
            var maxLabelW = row.Link is not null ? S(104) : S(120);
            TextRenderer.DrawText(g, row.Label, normalFont, new Rectangle(cx, cy, maxLabelW, S(20)), labelColor, textFlags);
            if (row.Link is not null)
            {
                var rawW = Math.Min(maxLabelW, TextRenderer.MeasureText(g, row.Label, normalFont, new Size(int.MaxValue, int.MaxValue),
                    TextFormatFlags.SingleLine | TextFormatFlags.NoPadding).Width);
                var arrowPx = Math.Max(8, S(9));
                var arrowGap = Math.Max(4, S(5));
                var arrowY = MathF.Round(cy + (S(20) - arrowPx) / 2f);
                Widget.DrawExternalArrowIcon(g, hovered ? accentColor : mutedColor, cx + rawW + arrowGap, arrowY, arrowPx, scale);
                linkTargets.Add((labelRect, row.Link));
            }

            var (badge, urgent) = UsageState.PopupBadge(reading, hasErr, now);
            TextRenderer.DrawText(g, badge, smallFont, new Rectangle(cx + S(120), cy, innerW - S(120), S(20)),
                urgent ? attentionColor : mutedColor,
                TextFormatFlags.Right | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding);
            cy += S(28);

            if (windows.Length == 0)
            {
                var emptyText = TaskbarLayout.EmptyStatusText(reading, hasErr);
                TextRenderer.DrawText(g, emptyText, smallFont, new Rectangle(cx, cy, innerW, S(24)),
                    UsageState.EmptyNeedsAction(reading, hasErr) ? attentionColor : mutedColor,
                    TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding);
                cy += S(34);
            }
            else
            {
                foreach (var win in windows)
                {
                    var rem = TaskbarLayout.RemainingPercent(win.UsedPercent);
                    var tone = UsageState.ToneOf(reading!, win, now);
                    var leftLabel = $"{win.Label} · {UsageState.RemainingText(rem, tone)}";
                    var resetText = tone == UsageTone.Reset ? "초기화 지남 · 새 값 대기"
                        : win.ResetAt is not null ? "재설정 " + KoreaTime(win.ResetAt)
                        : win.ResetLabel is not null ? win.ResetLabel : "";

                    TextRenderer.DrawText(g, leftLabel, boldSmallFont, new Rectangle(cx, cy, innerW / 2 + S(20), S(18)),
                        tone switch { UsageTone.Low => attentionColor, UsageTone.Normal => fgColor, _ => mutedColor },
                        TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding | TextFormatFlags.EndEllipsis);
                    if (resetText.Length > 0)
                    {
                        TextRenderer.DrawText(g, resetText, smallFont, new Rectangle(cx + innerW / 2 - S(10), cy, innerW / 2 + S(10), S(18)),
                            mutedColor,
                            TextFormatFlags.Right | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding | TextFormatFlags.EndEllipsis);
                    }
                    var barRect = new Rectangle(cx, cy + S(21), innerW, Math.Max(3, S(5)));
                    Widget.FillRule(g, trackColor, barRect.X, barRect.Y, barRect.Width, barRect.Height);
                    var fillColor = tone switch { UsageTone.Low => attentionColor, UsageTone.Normal => progressColor, _ => mutedColor };
                    Widget.FillRule(g, fillColor, barRect.X, barRect.Y, UsageState.GaugeFill(barRect.Width, rem, tone), barRect.Height);
                    cy += S(34);
                }
            }

            var footer = reading is not null ? "확인 " + KoreaTime(reading.ObservedAt) : "아직 수집된 기록이 없습니다";
            TextRenderer.DrawText(g, footer, smallFont, new Rectangle(cx, cy, innerW, S(18)), mutedColor,
                TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding);

            y += cardH + S(8);
        }

        var (status, statusUrgent) = Status();
        TextRenderer.DrawText(g, status, smallFont, new Rectangle(pad, Height - S(24), Width - pad * 2, S(18)),
            statusUrgent ? attentionColor : mutedColor,
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding | TextFormatFlags.EndEllipsis);
        if (preview && refreshButton.Width > 0 && refreshButton.Height > 0)
        {
            using var img = new Bitmap(refreshButton.Width, refreshButton.Height);
            refreshButton.DrawToBitmap(img, new(0, 0, refreshButton.Width, refreshButton.Height));
            g.DrawImageUnscaled(img, refreshButton.Location);
        }
    }

    static string KoreaTime(string value)
    {
        if (!DateTimeOffset.TryParse(value, CultureInfo.InvariantCulture, DateTimeStyles.None, out var time)) return value;
        var korea = TimeZoneInfo.ConvertTime(time, TimeZoneInfo.FindSystemTimeZoneById("Korea Standard Time"));
        return korea.ToString("MM-dd HH:mm", CultureInfo.InvariantCulture);
    }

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

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        base.OnFormClosing(e);
        closing();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            if (!preview) { refresher.RefreshStarted -= SyncButton; refresher.RefreshCompleted -= OnRefreshCompleted; }
            titleFont.Dispose();
            normalFont.Dispose();
            smallFont.Dispose();
            boldSmallFont.Dispose();
        }
        base.Dispose(disposing);
    }
}
