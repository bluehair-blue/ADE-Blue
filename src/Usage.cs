using System.Text.Json;

namespace AdeNext;

record UsageWindow(string Label, double UsedPercent, string? ResetAt = null, string? ResetLabel = null);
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
    internal static bool WindowResetPassed(UsageWindow window, DateTimeOffset observedAt, DateTimeOffset now)
        => window.ResetAt is not null && DateTimeOffset.TryParse(window.ResetAt, out var resetAt) && observedAt < resetAt && resetAt <= now;
    internal static bool ResetPassed(UsageReading value, DateTimeOffset now)
    {
        if (!DateTimeOffset.TryParse(value.ObservedAt, out var observedAt)) return false;
        foreach (var window in value.Windows)
            if (WindowResetPassed(window, observedAt, now)) return true;
        return false;
    }
    internal static string Detail(UsageReading? value, DateTimeOffset now)
    {
        if (value is null) return "연결 상태를 확인하고 있습니다";
        var prefix = value.Status switch
        {
            "needs_login" => "로그인 필요 · ",
            "error" => "갱신 실패 · ",
            _ => Stale(value, now) ? "이전 값 · " : ResetPassed(value, now) ? "초기화 지남 · " : ""
        };
        return prefix + value.Detail;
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
        if (!Detail(withReset, observed.AddMinutes(31)).StartsWith("초기화 지남 · ", StringComparison.Ordinal)) throw new Exception("Detail missing reset-passed prefix");
        if (!Detail(withReset, observed.AddHours(3)).StartsWith("이전 값 · ", StringComparison.Ordinal)) throw new Exception("Stale prefix should supersede reset-passed");
        void Refused(string json, string id, string message) { try { Parse(json, id); } catch (InvalidDataException) { return; } throw new Exception(message); }
        Refused(JsonSerializer.Serialize(reading with { Windows = [new("주간", 101)] }, Program.Json), "claude", "Invalid usage percentage accepted");
        Refused(text, "other", "Usage file for another row accepted");
    }
}
