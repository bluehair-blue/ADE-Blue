namespace AdeBlue;

// 창 하나의 잔여량을 어떻게 보일지. 태스크바 막대, 상세 팝업, 본체 위젯이 모두 이 판정 하나를 쓴다.
enum UsageTone { Normal, Low, Stale, Reset }

// 공급자 상태. 한도 경고와 섞이지 않게 숫자의 색이 아니라 글자로 알린다.
enum UsageNotice { None, Unreadable, Login, Failed, Stale }

// Window가 null이면 자리만 지키고 '–'를 보인다.
sealed record UsageSlot(string Label, UsageWindow? Window);
// Extra는 옆 열에도 들어가지 못한 창이다. 막대는 이것을 +N으로 센다.
sealed record UsageSlots(IReadOnlyList<UsageSlot> Rows, UsageSlot? Side, IReadOnlyList<UsageWindow> Extra);

static class UsageState
{
    internal const double LowRemainingThreshold = 20.0;
    internal const string UnknownText = "–";

    internal static UsageTone ToneOf(UsageReading reading, UsageWindow window, DateTimeOffset now)
    {
        if (Usage.WindowResetPassed(window, now)) return UsageTone.Reset;
        // 잔여량은 초기화 전까지 줄기만 한다. 오래된 '부족'은 여전히 사실이고 오래된 '넉넉함'만 믿을 수 없다.
        if (IsLow(window, now)) return UsageTone.Low;
        return Usage.Stale(reading, now) ? UsageTone.Stale : UsageTone.Normal;
    }

    static bool IsLow(UsageWindow window, DateTimeOffset now)
    {
        var remaining = TaskbarLayout.RemainingPercent(window.UsedPercent);
        if (remaining >= LowRemainingThreshold) return false;
        return TaskbarLayout.RemainingTimeRatio(window, now) is not { } ratio || remaining <= ratio * 100.0;
    }

    internal static UsageNotice NoticeOf(UsageReading? reading, bool readError, DateTimeOffset now)
    {
        if (readError) return UsageNotice.Unreadable;
        if (reading is null) return UsageNotice.None;
        if (reading.Status == "needs_login") return UsageNotice.Login;
        // 두 시간 안의 조회 실패는 값이 아직 유효하므로 팝업 배지에서만 알린다.
        if (!Usage.Stale(reading, now)) return UsageNotice.None;
        return reading.Status == "error" ? UsageNotice.Failed : UsageNotice.Stale;
    }

    // 두 글자를 넘으면 막대에서 이름이 짧은 공급자의 옆 칸을 침범한다.
    internal static string NoticeWord(UsageNotice notice) => notice switch
    {
        UsageNotice.Unreadable => "오류",
        UsageNotice.Login => "인증",
        UsageNotice.Failed => "실패",
        UsageNotice.Stale => "이전",
        _ => ""
    };

    internal static bool NeedsAction(UsageNotice notice) => notice is UsageNotice.Unreadable or UsageNotice.Login or UsageNotice.Failed;

    // 보일 창이 하나도 없을 때의 문구를 눈에 띄게 할지.
    internal static bool EmptyNeedsAction(UsageReading? reading, bool readError) => readError || reading?.Status is "needs_login" or "error";

    internal static (string Text, bool Urgent) PopupBadge(UsageReading? reading, bool readError, DateTimeOffset now)
    {
        if (readError) return ("파일 오류", true);
        if (reading is null) return ("조회 대기", false);
        return reading.Status switch
        {
            "needs_login" => ("로그인 필요", true),
            "error" => ("갱신 실패", true),
            _ when Usage.Stale(reading, now) => ("이전 값", false),
            "partial" => ("일부 확인", false),
            _ => ("정상", false)
        };
    }

    internal static string RemainingText(double remaining, UsageTone tone) => tone switch
    {
        UsageTone.Reset => UnknownText,
        // 파랑과 주황은 명도가 거의 같아 색만으로는 경고가 갈리지 않는다.
        UsageTone.Low => $"! {TaskbarLayout.FormatPercent(remaining)} 남음",
        _ => $"{TaskbarLayout.FormatPercent(remaining)} 남음"
    };

    // 조금이라도 남았으면 1px은 채우고, 다 차지 않았으면 1px은 비운다.
    internal static int GaugeFill(int width, double remaining, UsageTone tone)
        => tone == UsageTone.Reset || remaining <= 0 ? 0
            : remaining >= 100 ? width
            : Math.Clamp((int)Math.Round(width * remaining / 100.0), 1, Math.Max(1, width - 1));

    // 막대의 자리는 파일의 순서가 아니라 라벨로 정한다. 첫 줄은 5시간, 둘째 줄은 주간이고, 남는 창 하나를 옆 열에 둔다.
    internal static UsageSlots SlotsOf(UsageReading reading, DateTimeOffset now)
    {
        var rest = reading.Windows.ToList();
        if (rest.Count == 1 && reading.Status != "partial")
            return new([new(ShortLabel(rest[0].Label), rest[0])], null, []);

        UsageWindow? Take(Func<UsageWindow, bool> match)
        {
            var index = rest.FindIndex(w => match(w));
            if (index < 0) return null;
            var found = rest[index];
            rest.RemoveAt(index);
            return found;
        }
        UsageSlot Row(string label, UsageWindow? own)
        {
            if (own is not null) return new(label, own);
            var other = Take(w => ModelOf(w.Label) is null);
            return other is null ? new(label, null) : new(ShortLabel(other.Label), other);
        }
        var fiveHour = Take(w => ShortLabel(w.Label) == "5h");
        var weekly = Take(w => ShortLabel(w.Label) == "주");
        UsageSlot[] rows = [Row("5h", fiveHour), Row("주", weekly)];

        // 잔여만 보면 초기화가 임박한 창이 진짜 경고를 가린다. 경고를 먼저, 초기화가 지난 창은 맨 뒤에 둔다.
        var others = rest
            .OrderBy(w => ToneOf(reading, w, now) switch { UsageTone.Low => 0, UsageTone.Reset => 2, _ => 1 })
            .ThenBy(w => TaskbarLayout.RemainingPercent(w.UsedPercent))
            .ToArray();
        return new(rows, others.Length == 0 ? null : new(SideName(others[0].Label), others[0]), others.Length == 0 ? [] : others[1..]);
    }

    internal static string ShortLabel(string label)
    {
        var text = label.Trim();
        if (text.Contains("5시간", StringComparison.Ordinal) || text.StartsWith("5h", StringComparison.OrdinalIgnoreCase)) return "5h";
        if (ModelOf(text) is not null) return SideName(text);
        if (text.Contains("주간", StringComparison.Ordinal) || text.StartsWith("7d", StringComparison.OrdinalIgnoreCase)) return "주";
        return text.Length <= 2 ? text : text[..2];
    }

    // "Fable 주간"처럼 모델 이름이 앞에 붙은 주간 창이면 그 이름.
    internal static string? ModelOf(string label)
    {
        var text = label.Trim();
        var cut = text.IndexOf("주간", StringComparison.Ordinal);
        return cut > 0 ? text[..cut].Trim() : null;
    }

    internal static string SideName(string label)
    {
        var name = (ModelOf(label) ?? label).Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() ?? label;
        return name.Length <= 6 ? name : name[..5] + "…";
    }
}
