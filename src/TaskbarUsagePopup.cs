using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.Globalization;

namespace AdeNext;

sealed record RefreshRunResult(bool Ok, string Message);

// 수동 새로고침: 공급자별 동시 실행 방지, 성공 시 5초 쿨다운, 45초 타임아웃 프로세스 트리 종료, 종료 시 정리.
sealed class UsageRefresher : IDisposable
{
    readonly string root;
    readonly string dataDir;
    readonly HashSet<string> inFlight = new(StringComparer.OrdinalIgnoreCase);
    readonly Dictionary<string, long> lastSucceededTick = new(StringComparer.OrdinalIgnoreCase);
    readonly CancellationTokenSource shutdownCts = new();
    const long CooldownMs = 5000;
    const int TimeoutMs = 45000;

    internal event Action<RefreshRunResult>? RefreshCompleted;
    internal RefreshRunResult? LastResult { get; private set; }

    internal UsageRefresher(string root, string dataDir) { this.root = root; this.dataDir = dataDir; }

    internal bool IsRefreshing(string provider) { lock (inFlight) return inFlight.Contains(provider); }
    internal bool AnyRefreshing { get { lock (inFlight) return inFlight.Count > 0; } }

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

    internal async Task<RefreshRunResult> RefreshAllAsync(IReadOnlyList<UsageRow> rows)
    {
        RefreshRunResult outcome;
        try
        {
            var targets = new List<(UsageRow Row, string Script)>();
            var missing = new List<string>();
            foreach (var row in rows)
            {
                if (FindScript(row.Id) is { } script) targets.Add((row, script));
                else missing.Add(row.Label);
            }
            if (targets.Count == 0)
            {
                outcome = new(false, missing.Count > 0 ? $"스크립트 없음 ({string.Join(", ", missing)})" : "갱신 대상 없음");
                LastResult = outcome;
                RefreshCompleted?.Invoke(outcome);
                return outcome;
            }

            var pwsh = ResolvePwsh();
            if (pwsh is null)
            {
                outcome = new(false, "pwsh 7.5+ 필요");
                LastResult = outcome;
                RefreshCompleted?.Invoke(outcome);
                return outcome;
            }

            var tasks = targets.Select(t => RunOneAsync(pwsh, t.Row, t.Script)).ToArray();
            var results = await Task.WhenAll(tasks);
            var failed = results.Where(r => !r.Ok).ToList();
            if (failed.Count == 0)
            {
                var note = missing.Count > 0 ? $" · 스크립트 없음: {string.Join(", ", missing)}" : "";
                outcome = new(true, "갱신 완료" + note);
            }
            else
            {
                outcome = new(false, string.Join(" · ", failed.Select(f => f.Message)));
            }
        }
        catch (Exception ex)
        {
            outcome = new(false, "갱신 오류: " + ex.Message);
        }
        LastResult = outcome;
        RefreshCompleted?.Invoke(outcome);
        return outcome;
    }

    async Task<RefreshRunResult> RunOneAsync(string pwsh, UsageRow row, string script)
    {
        var now = Environment.TickCount64;
        lock (inFlight)
        {
            if (inFlight.Contains(row.Id)) return new(false, $"{row.Label}: 실행 중");
            if (lastSucceededTick.TryGetValue(row.Id, out var last) && now - last < CooldownMs)
                return new(true, $"{row.Label}: 방금 갱신됨");
            inFlight.Add(row.Id);
        }
        var succeeded = false;
        try
        {
            var psi = new ProcessStartInfo(pwsh)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                WorkingDirectory = root
            };
            psi.ArgumentList.Add("-NoProfile");
            psi.ArgumentList.Add("-NonInteractive");
            psi.ArgumentList.Add("-WindowStyle");
            psi.ArgumentList.Add("Hidden");
            psi.ArgumentList.Add("-File");
            psi.ArgumentList.Add(script);
            psi.ArgumentList.Add("-DataDirectory");
            psi.ArgumentList.Add(dataDir);

            using var process = Process.Start(psi);
            if (process is null) return new(false, $"{row.Label}: 실행 실패");
            var stdoutTask = process.StandardOutput.ReadToEndAsync();
            var stderrTask = process.StandardError.ReadToEndAsync();
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(shutdownCts.Token);
            cts.CancelAfter(TimeoutMs);
            try
            {
                await process.WaitForExitAsync(cts.Token);
            }
            catch (OperationCanceledException)
            {
                try { process.Kill(entireProcessTree: true); } catch { }
                return new(false, shutdownCts.IsCancellationRequested ? $"{row.Label}: 취소됨" : $"{row.Label}: 시간 초과");
            }
            // 자식이 파이프 핸들을 상속해 남아 있어도 무한 대기하지 않도록 출력 읽기를 2초로 제한한다.
            var err = "";
            try { err = (await stderrTask.WaitAsync(TimeSpan.FromSeconds(2))).Trim(); } catch { }
            try { _ = await stdoutTask.WaitAsync(TimeSpan.FromSeconds(1)); } catch { }
            if (process.ExitCode == 0) { succeeded = true; return new(true, $"{row.Label}: 완료"); }
            var firstLine = err.Split('\n', StringSplitOptions.RemoveEmptyEntries).FirstOrDefault()?.Trim() ?? $"종료 코드 {process.ExitCode}";
            if (firstLine.Length > 48) firstLine = firstLine[..48] + "…";
            return new(false, $"{row.Label}: {firstLine}");
        }
        catch (Exception ex)
        {
            return new(false, $"{row.Label}: {ex.Message}");
        }
        finally
        {
            lock (inFlight)
            {
                inFlight.Remove(row.Id);
                // 실패한 실행은 쿨다운에 넣지 않아 사용자가 즉시 재시도할 수 있게 한다.
                if (succeeded) lastSucceededTick[row.Id] = Environment.TickCount64;
            }
        }
    }

    public void Dispose()
    {
        try { shutdownCts.Cancel(); } catch { }
        shutdownCts.Dispose();
    }
}

sealed class TaskbarUsagePopup : Form
{
    readonly IReadOnlyList<UsageRow> rows;
    readonly UsageRefresher refresher;
    readonly Action onClosed;
    readonly Rectangle anchorBar;
    readonly Rectangle workArea;
    readonly Color bgColor, cardColor, fgColor, secondaryColor, mutedColor, accentColor, progressColor, borderColor, attentionColor, hoverColor;
    readonly string fontFamily;
    readonly bool preview;
    readonly float scale;
    readonly Font titleFont, normalFont, smallFont, boldSmallFont;
    readonly Button refreshButton = new();
    readonly List<(Rectangle Rect, string Url)> linkTargets = [];
    IReadOnlyDictionary<string, UsageReading> readings;
    IReadOnlySet<string> readErrors;
    string statusNote = "";
    bool statusIsError;
    Point? hoverPoint;

    const int LogicalWidth = 340;
    int S(int logical) => (int)Math.Round(logical * scale, MidpointRounding.AwayFromZero);

    internal TaskbarUsagePopup(
        IReadOnlyList<UsageRow> rows,
        IReadOnlyDictionary<string, UsageReading> readings,
        IReadOnlySet<string> readErrors,
        UsageRefresher refresher,
        Action reloadData,
        Action onClosed,
        Dictionary<string, string> palette,
        string fontFamily,
        float scale,
        Rectangle anchorBar,
        Rectangle workArea,
        bool preview = false)
    {
        this.rows = rows;
        this.readings = readings;
        this.readErrors = readErrors;
        this.refresher = refresher;
        this.onClosed = onClosed;
        this.anchorBar = anchorBar;
        this.workArea = workArea;
        this.fontFamily = fontFamily;
        this.preview = preview;
        this.scale = scale;

        bgColor = Oklch.Parse(palette["background"]);
        cardColor = Oklch.Parse(palette["card"]);
        hoverColor = Oklch.Parse(palette["cardHover"]);
        fgColor = Oklch.Parse(palette["foreground"]);
        secondaryColor = Oklch.Parse(palette["secondary"]);
        mutedColor = Oklch.Parse(palette["muted"]);
        accentColor = Oklch.Parse(palette["accent"]);
        progressColor = Oklch.Parse(palette["progress"]);
        borderColor = Oklch.Parse(palette["border"]);
        attentionColor = Oklch.Parse(palette["attention"]);

        Font Make(float px, FontStyle style) => new(fontFamily, MathF.Floor(px * scale), style, GraphicsUnit.Pixel);
        titleFont = Make(15, FontStyle.Bold);
        normalFont = Make(13, FontStyle.Bold);
        smallFont = Make(12, FontStyle.Regular);
        boldSmallFont = Make(12, FontStyle.Bold);

        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = !preview;
        StartPosition = FormStartPosition.Manual;
        AutoScaleMode = AutoScaleMode.None;
        DoubleBuffered = true;
        KeyPreview = true;
        BackColor = bgColor;
        ForeColor = fgColor;

        refreshButton.FlatStyle = FlatStyle.Flat;
        refreshButton.FlatAppearance.BorderSize = 1;
        refreshButton.FlatAppearance.BorderColor = borderColor;
        refreshButton.FlatAppearance.MouseOverBackColor = hoverColor;
        refreshButton.FlatAppearance.MouseDownBackColor = hoverColor;
        refreshButton.BackColor = cardColor;
        refreshButton.ForeColor = secondaryColor;
        refreshButton.Font = smallFont;
        refreshButton.Cursor = Cursors.Hand;
        refreshButton.Text = refresher.AnyRefreshing ? "갱신 중…" : "새로고침";
        refreshButton.Enabled = !refresher.AnyRefreshing;
        if (refresher.AnyRefreshing) statusNote = "사용량을 확인하는 중입니다…";
        refreshButton.Click += async (_, _) => await TriggerRefreshAsync();
        Controls.Add(refreshButton);
        if (!preview) refresher.RefreshCompleted += OnRefreshCompleted;

        var size = ComputePopupSize();
        var bounds = TaskbarLayout.ClampPopupBounds(anchorBar, size, workArea, S(8));
        Bounds = bounds;
        refreshButton.Bounds = new Rectangle(Width - S(14) - S(76), S(14), S(76), S(26));
        ApplyRoundedRegion();

        KeyDown += (_, e) => { if (e.KeyCode == Keys.Escape) Close(); };
        if (!preview) Deactivate += (_, _) => Close();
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

    internal void UpdateUsage(IReadOnlyDictionary<string, UsageReading> nextReadings, IReadOnlySet<string> nextErrors)
    {
        if (IsDisposed) return;
        readings = nextReadings;
        readErrors = nextErrors;
        var nextSize = ComputePopupSize();
        if (nextSize != Size)
        {
            Bounds = TaskbarLayout.ClampPopupBounds(anchorBar, nextSize, workArea, S(8));
            refreshButton.Bounds = new Rectangle(Width - S(14) - S(76), S(14), S(76), S(26));
            ApplyRoundedRegion();
        }
        Invalidate();
    }

    void OnRefreshCompleted(RefreshRunResult result)
    {
        if (IsDisposed || !IsHandleCreated) return;
        try
        {
            BeginInvoke((Action)(() =>
            {
                if (IsDisposed) return;
                statusNote = result.Message;
                statusIsError = !result.Ok;
                refreshButton.Text = "새로고침";
                refreshButton.Enabled = true;
                Invalidate();
            }));
        }
        catch (InvalidOperationException) { }
    }

    async Task TriggerRefreshAsync()
    {
        if (IsDisposed || refresher.AnyRefreshing) return;
        refreshButton.Enabled = false;
        refreshButton.Text = "갱신 중…";
        statusNote = "사용량을 확인하는 중입니다…";
        statusIsError = false;
        Invalidate();
        try
        {
            await refresher.RefreshAllAsync(rows);
        }
        catch (Exception ex)
        {
            if (IsDisposed) return;
            statusNote = "갱신 오류: " + ex.Message;
            statusIsError = true;
            refreshButton.Text = "새로고침";
            refreshButton.Enabled = true;
            Invalidate();
        }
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

        var now = DateTimeOffset.Now;
        var cardW = Width - pad * 2;
        foreach (var row in rows)
        {
            readings.TryGetValue(row.Id, out var reading);
            var hasErr = readErrors.Contains(row.Id);
            var warned = TaskbarLayout.IsProviderWarned(reading, hasErr, now);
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

            var labelText = row.Link is not null ? row.Label + " ↗" : row.Label;
            var labelRect = new Rectangle(cx, cy, S(120), S(20));
            var hovered = row.Link is not null && hoverPoint.HasValue && labelRect.Contains(hoverPoint.Value);
            TextRenderer.DrawText(g, labelText, normalFont, labelRect, hovered ? accentColor : (warned ? attentionColor : fgColor),
                TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding);
            if (row.Link is not null) linkTargets.Add((labelRect, row.Link));

            var badge = reading is null
                ? (hasErr ? "파일 오류" : "조회 대기")
                : reading.Status switch
                {
                    "needs_login" => "로그인 필요",
                    "error" => "갱신 실패",
                    _ => Usage.Stale(reading, now) ? "이전 값" : "정상"
                };
            TextRenderer.DrawText(g, badge, smallFont, new Rectangle(cx + S(120), cy, innerW - S(120), S(20)),
                warned ? attentionColor : mutedColor,
                TextFormatFlags.Right | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding);
            cy += S(28);

            if (windows.Length == 0)
            {
                var emptyText = TaskbarLayout.EmptyStatusText(reading, hasErr);
                TextRenderer.DrawText(g, emptyText, smallFont, new Rectangle(cx, cy, innerW, S(24)),
                    warned ? attentionColor : mutedColor,
                    TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding);
                cy += S(34);
            }
            else
            {
                DateTimeOffset observedAt = default;
                var hasObserved = reading is not null && DateTimeOffset.TryParse(reading.ObservedAt, out observedAt);
                foreach (var win in windows)
                {
                    var rem = TaskbarLayout.RemainingPercent(win.UsedPercent);
                    var winAttn = TaskbarLayout.IsWindowAttention(reading, hasErr, rem, now);
                    var resetPassed = hasObserved && Usage.WindowResetPassed(win, observedAt, now);
                    var leftLabel = $"{win.Label} · {TaskbarLayout.FormatPercent(rem)} 남음";
                    var resetText = resetPassed ? "초기화 지남 · 새로고침 필요"
                        : win.ResetAt is not null ? "재설정 " + KoreaTime(win.ResetAt)
                        : win.ResetLabel is not null ? win.ResetLabel : "";

                    TextRenderer.DrawText(g, leftLabel, boldSmallFont, new Rectangle(cx, cy, innerW / 2 + S(20), S(18)),
                        winAttn ? attentionColor : fgColor,
                        TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding | TextFormatFlags.EndEllipsis);
                    if (resetText.Length > 0)
                    {
                        TextRenderer.DrawText(g, resetText, smallFont, new Rectangle(cx + innerW / 2 - S(10), cy, innerW / 2 + S(10), S(18)),
                            mutedColor,
                            TextFormatFlags.Right | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding | TextFormatFlags.EndEllipsis);
                    }
                    var barRect = new Rectangle(cx, cy + S(21), innerW, Math.Max(3, S(5)));
                    using (var trackBrush = new SolidBrush(borderColor)) g.FillRectangle(trackBrush, barRect);
                    var fillW = (int)Math.Round(barRect.Width * rem / 100.0);
                    if (fillW > 0)
                    {
                        using var fillBrush = new SolidBrush(winAttn ? attentionColor : progressColor);
                        g.FillRectangle(fillBrush, barRect.X, barRect.Y, fillW, barRect.Height);
                    }
                    cy += S(34);
                }
            }

            var footer = reading is not null ? "확인 " + KoreaTime(reading.ObservedAt) : "아직 수집된 기록이 없습니다";
            TextRenderer.DrawText(g, footer, smallFont, new Rectangle(cx, cy, innerW, S(18)), mutedColor,
                TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding);

            y += cardH + S(8);
        }

        if (statusNote.Length > 0)
        {
            TextRenderer.DrawText(g, statusNote, smallFont, new Rectangle(pad, Height - S(24), Width - pad * 2, S(18)),
                statusIsError ? attentionColor : mutedColor,
                TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding | TextFormatFlags.EndEllipsis);
        }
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

    protected override void OnFormClosed(FormClosedEventArgs e)
    {
        base.OnFormClosed(e);
        onClosed();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            if (!preview) refresher.RefreshCompleted -= OnRefreshCompleted;
            titleFont.Dispose();
            normalFont.Dispose();
            smallFont.Dispose();
            boldSmallFont.Dispose();
        }
        base.Dispose(disposing);
    }
}
