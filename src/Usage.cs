using System.Text.Json;
using System.Text.Json.Serialization;

namespace AdeBlue;

// usedPercent가 빠진 파일을 0% 사용(100% 남음)으로 읽지 않게 필수로 둔다.
record UsageWindow(string Label, [property: JsonRequired] double UsedPercent, string? ResetAt = null, string? ResetLabel = null);
record UsageReading(int SchemaVersion, string Provider, string Kind, string Status, string ObservedAt,
    UsageWindow[] Windows, string Detail, string Source, string? CheckedAt = null);

static class Usage
{
    // id는 설정의 사용량 줄(widget.usage)이다. 파일 안의 provider가 그 id와 같아야 한다.
    internal static UsageReading Parse(string text, string id)
    {
        var value = JsonSerializer.Deserialize<UsageReading>(text, Program.Json) ?? throw new InvalidDataException();
        if (value.SchemaVersion != 1 || value.Provider != id ||
            value.Kind != "subscription" ||
            value.Status is not ("ok" or "partial" or "needs_login" or "error") ||
            !DateTimeOffset.TryParse(value.ObservedAt, out _) || value.Windows is null || value.Windows.Length > 4 ||
            value.Detail is null || value.Source is null)
            throw new InvalidDataException("Invalid usage reading");
        foreach (var window in value.Windows)
            if (string.IsNullOrWhiteSpace(window.Label) || !double.IsFinite(window.UsedPercent) || window.UsedPercent is < 0 or > 100 ||
                (window.ResetAt is not null && !DateTimeOffset.TryParse(window.ResetAt, out _)))
                throw new InvalidDataException("Invalid usage window");
        if (value.Status == "ok" && value.Windows.Length == 0)
            throw new InvalidDataException("Missing verified usage");
        return value;
    }
    internal static bool Stale(UsageReading value, DateTimeOffset now)
        => now - DateTimeOffset.Parse(value.ObservedAt) > TimeSpan.FromHours(2);
    // 초기화 시각이 지난 창의 값은 그 뒤에 읽었더라도 앞 창의 것이다. Claude 서버는 초기화하고 1분쯤(실측 51~65초) 앞 창의 값과 지난 시각을 그대로 준다.
    internal static bool WindowResetPassed(UsageWindow window, DateTimeOffset now)
        => DateTimeOffset.TryParse(window.ResetAt, out var resetAt) && resetAt <= now;
    internal static bool ResetPassed(UsageReading value, DateTimeOffset now)
        => value.Windows.Any(window => WindowResetPassed(window, now));
    // 위젯이 스스로 새로 읽을 때가 되고 흐른 시간. 0 이하면 아직이다. 초기화된 뒤에는 서버가 새 값을 주도록 2분 기다린다.
    internal static TimeSpan Overdue(UsageReading value, DateTimeOffset now)
        => value.Windows.Where(window => window.ResetAt is not null).Select(window => now - DateTimeOffset.Parse(window.ResetAt!) - TimeSpan.FromMinutes(2))
            .Append(now - DateTimeOffset.Parse(value.ObservedAt) - TimeSpan.FromHours(2)).Max();
    internal static string Detail(UsageReading? value, DateTimeOffset now)
    {
        if (value is null) return "연결 상태를 확인하고 있습니다";
        var reset = ResetPassed(value, now);
        var state = value.Status switch
        {
            "needs_login" => "로그인 필요",
            "error" => "갱신 실패",
            _ => Stale(value, now) ? "이전 값" : reset ? "초기화 지남" : ""
        };
        // detail은 창마다의 수치를 이어 적은 글이라, 초기화가 지난 창이 있으면 앞 창의 수치가 섞인다.
        return reset ? state : state.Length > 0 ? state + " · " + value.Detail : value.Detail;
    }
    internal static void SelfTest()
    {
        var reading = new UsageReading(1, "claude", "subscription", "ok", DateTimeOffset.Now.ToString("o"),
            [new("주간", 4)], "주간 4% 사용", "claude_cli_usage");
        var text = JsonSerializer.Serialize(reading, Program.Json);
        var parsed = Parse(text, "claude");
        if (parsed.Windows.Length != 1 || parsed.Windows[0].UsedPercent != 4) throw new Exception("Usage round-trip failed");
        var observed = DateTimeOffset.Parse(reading.ObservedAt);
        if (Stale(reading, observed.AddMinutes(61))) throw new Exception("61-minute reading marked stale");
        if (!Stale(reading, observed.AddMinutes(121))) throw new Exception("Stale reading failed");
        var withReset = reading with { Windows = [new("5시간", 50, observed.AddMinutes(30).ToString("o"))] };
        if (ResetPassed(withReset, observed.AddMinutes(29))) throw new Exception("Future reset marked passed");
        if (!ResetPassed(withReset, observed.AddMinutes(30))) throw new Exception("Elapsed reset not detected");
        if (Overdue(withReset, observed.AddMinutes(31)) != TimeSpan.FromMinutes(-1) || Overdue(withReset, observed.AddMinutes(33)) != TimeSpan.FromMinutes(1)) throw new Exception("Refresh must wait two minutes past the reset");
        foreach (var open in new[] { reading, reading with { Windows = [new("5시간", 50, observed.AddHours(4).ToString("o"))] } })
            if (Overdue(open, observed.AddMinutes(119)) != TimeSpan.FromMinutes(-1) || Overdue(open, observed.AddMinutes(121)) != TimeSpan.FromMinutes(1)) throw new Exception("Refresh must follow the two-hour rule");
        if (Overdue(withReset, observed.AddMinutes(200)) != TimeSpan.FromMinutes(168)) throw new Exception("Refresh must count from whichever came first, the reset or the two-hour rule");
        var acrossReset = reading with { Windows = [new("5시간", 20, observed.AddSeconds(-20).ToString("o"))] };
        if (!ResetPassed(acrossReset, observed) || Overdue(acrossReset, observed.AddMinutes(2)) != TimeSpan.FromSeconds(20)) throw new Exception("Reading taken just after a reset still carries the previous window");
        if (Detail(withReset, observed.AddMinutes(31)) != "초기화 지남") throw new Exception("Detail must name a passed reset and drop the previous window's numbers");
        if (Detail(withReset, observed.AddHours(3)) != "이전 값") throw new Exception("Stale state should supersede reset-passed and still drop the numbers");
        if (Detail(reading, observed) != "주간 4% 사용" || Detail(reading, observed.AddHours(3)) != "이전 값 · 주간 4% 사용") throw new Exception("Detail should keep the numbers of a window that is still open");
        void Refused(string json, string id, string message) { try { Parse(json, id); } catch (Exception error) when (error is InvalidDataException or JsonException) { return; } throw new Exception(message); }
        Refused(text.Replace("\"usedPercent\": 4,", ""), "claude", "Usage window without usedPercent accepted as 0% used");
        Refused(JsonSerializer.Serialize(reading with { Windows = [new("주간", 101)] }, Program.Json), "claude", "Invalid usage percentage accepted");
        Refused(text, "other", "Usage file for another row accepted");
    }
}
