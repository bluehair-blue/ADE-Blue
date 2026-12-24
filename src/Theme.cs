using System.Text.Json;

namespace AdeBlue;

enum ThemeMode { Light, Dark }
enum ThemePreference { System, Light, Dark }

// 3-Tier(Primitive -> Semantic -> Component)에서 해석된 런타임 불변 색상 묶음.
// 표면·글자 토큰은 WinForms BackColor/WebView2/TextRenderer 제약을 지키기 위해 불투명(A=255)만 허용한다.
sealed record ThemeTokens(
    ThemeMode Mode,
    bool IsLegacyV1,
    bool EdgeFreeDarkCards,
    Color Canvas,
    Color CanvasTop,
    Color CanvasBottom,
    Color Card,
    Color CardProject,
    Color CardHover,
    Color Placeholder,
    Color TextPrimary,
    Color TextSecondary,
    Color TextMuted,
    Color BorderSubtle,
    Color BorderStrong,
    Color BorderSpecular,
    Color AccentFill,
    Color AccentInk,
    Color AccentOnFill,
    Color Attention,
    Color ManualCard,
    Color ManualCardHover,
    Color ManualBorder,
    Color ManualAccent,
    Color ManualSecondary,
    Color ManualMuted,
    Color CardShadowPrimary,
    Color CardShadowSecondary,
    Color CardSpecularSession,
    Color CardSpecularProject,
    Color ButtonStartFill,
    Color ButtonStartBorder,
    Color ButtonStartInk,
    Color ButtonThemeHoverFill,
    Color ButtonThemeBorder,
    Color ScrollbarThumb,
    Color ScrollbarThumbAmbient,
    Color GaugeTrack,
    Color GaugeFill,
    Color TaskbarFg,
    Color TaskbarSecondary,
    Color TaskbarMuted,
    Color TaskbarProgress,
    Color TaskbarAttention,
    Color TaskbarHoverFill,
    Color TaskbarHoverBorder,
    Color TaskbarDivider,
    Color TaskbarTrack,
    Color WebBg)
{
    internal bool IsDark => Mode == ThemeMode.Dark;
    internal bool HasContactShadow => CardShadowPrimary.A > 0;
}

sealed class ThemeEngine
{
    readonly ThemeTokens light;
    readonly ThemeTokens dark;
    internal bool IsLegacyV1 { get; }
    internal IReadOnlyList<(string Mode, string Key, double RequestedC, double MappedC)> GamutAudit { get; }

    ThemeEngine(ThemeTokens light, ThemeTokens dark, bool isLegacyV1, IReadOnlyList<(string, string, double, double)> gamutAudit)
    {
        this.light = light;
        this.dark = dark;
        IsLegacyV1 = isLegacyV1;
        GamutAudit = gamutAudit;
    }

    internal ThemeTokens Resolve(ThemeMode mode) => mode == ThemeMode.Dark ? dark : light;
    internal ThemeTokens Resolve(ThemePreference preference, bool systemAppDark) => preference switch
    {
        ThemePreference.Light => light,
        ThemePreference.Dark => dark,
        _ => systemAppDark ? dark : light
    };

    // Windows 앱 테마(AppsUseLightTheme): 위젯 본체·팝업·관제 창에 사용.
    internal static bool IsSystemAppDark()
    {
        try
        {
            using var key = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
            return key?.GetValue("AppsUseLightTheme") is int v && v == 0;
        }
        catch { return false; }
    }

    // Windows 작업 표시줄 테마(SystemUsesLightTheme): 작업 표시줄 상시 바 전용(Windows 11 혼합 테마 보존).
    internal static bool IsSystemTaskbarLight()
    {
        try
        {
            using var key = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
            return key?.GetValue("SystemUsesLightTheme") is int v && v != 0;
        }
        catch { return false; }
    }

    internal static ThemePreference ParsePreference(string? raw)
        => raw?.Trim().ToLowerInvariant() switch
        {
            "light" => ThemePreference.Light,
            "dark" => ThemePreference.Dark,
            "system" => ThemePreference.System,
            _ => ThemePreference.System
        };

    internal static ThemePreference? TryReadOverride(string dataDir)
    {
        try
        {
            var path = Path.Combine(dataDir, "theme-preference.txt");
            if (!File.Exists(path)) return null;
            var text = Program.ReadShared(path).TrimStart('\uFEFF').Trim().ToLowerInvariant();
            return text switch
            {
                "light" => ThemePreference.Light,
                "dark" => ThemePreference.Dark,
                "system" => ThemePreference.System,
                _ => null
            };
        }
        catch { return null; }
    }

    internal static void WriteOverride(string dataDir, ThemePreference preference)
    {
        try
        {
            Directory.CreateDirectory(dataDir);
            var target = Path.Combine(dataDir, "theme-preference.txt");
            var temp = target + ".tmp";
            var value = preference switch { ThemePreference.Light => "light", ThemePreference.Dark => "dark", _ => "system" };
            File.WriteAllText(temp, value);
            File.Move(temp, target, overwrite: true);
        }
        catch { }
    }

    internal static ThemeEngine Load(string root) => LoadFromFile(Path.Combine(root, "theme.json"));

    // 사용자가 theme.json을 편집하다 구문 오류를 냈을 때 라이브 위젯 기동이 완전히 막히지 않게 쓰는 안전 기본값.
    internal static ThemeEngine Fallback()
    {
        var lightTokens = new ThemeTokens(
            ThemeMode.Light, false, false,
            Color.FromArgb(227, 231, 237), Color.FromArgb(229, 233, 239), Color.FromArgb(224, 229, 235),
            Color.FromArgb(254, 254, 254), Color.FromArgb(248, 250, 252), Color.FromArgb(240, 244, 252), Color.FromArgb(240, 242, 246),
            Color.FromArgb(20, 24, 31), Color.FromArgb(57, 63, 74), Color.FromArgb(83, 89, 100),
            Color.FromArgb(202, 208, 217), Color.FromArgb(128, 146, 184), Color.FromArgb(202, 208, 217),
            Color.FromArgb(18, 89, 248), Color.FromArgb(7, 74, 224), Color.FromArgb(253, 253, 254), Color.FromArgb(162, 72, 6),
            Color.FromArgb(251, 249, 245), Color.FromArgb(247, 242, 234), Color.FromArgb(207, 199, 188), Color.FromArgb(158, 72, 10),
            Color.FromArgb(62, 58, 52), Color.FromArgb(89, 85, 79),
            Color.FromArgb(16, 18, 24, 34), Color.FromArgb(8, 18, 24, 34), Color.FromArgb(0, 0, 0, 0), Color.FromArgb(0, 0, 0, 0),
            Color.FromArgb(254, 254, 254), Color.FromArgb(18, 89, 248), Color.FromArgb(7, 74, 224),
            Color.FromArgb(19, 20, 24, 31), Color.FromArgb(41, 20, 24, 31),
            Color.FromArgb(105, 113, 126), Color.FromArgb(64, 105, 113, 126), Color.FromArgb(195, 201, 212), Color.FromArgb(18, 89, 248),
            Color.FromArgb(20, 24, 31), Color.FromArgb(57, 63, 74), Color.FromArgb(83, 89, 100), Color.FromArgb(7, 74, 224), Color.FromArgb(162, 72, 6),
            Color.FromArgb(20, 0, 0, 0), Color.FromArgb(32, 0, 0, 0), Color.FromArgb(46, 0, 0, 0), Color.FromArgb(42, 0, 0, 0),
            Color.FromArgb(254, 254, 254));
        var darkTokens = new ThemeTokens(
            ThemeMode.Dark, false, true,
            Color.FromArgb(17, 18, 19), Color.FromArgb(18, 18, 20), Color.FromArgb(16, 17, 18),
            Color.FromArgb(34, 35, 37), Color.FromArgb(29, 30, 32), Color.FromArgb(43, 45, 50), Color.FromArgb(28, 29, 31),
            Color.FromArgb(241, 242, 244), Color.FromArgb(203, 204, 208), Color.FromArgb(186, 188, 192),
            Color.FromArgb(44, 45, 47), Color.FromArgb(87, 94, 112), Color.FromArgb(81, 82, 86),
            Color.FromArgb(39, 104, 251), Color.FromArgb(143, 184, 254), Color.FromArgb(253, 253, 254), Color.FromArgb(245, 163, 103),
            Color.FromArgb(24, 25, 27), Color.FromArgb(35, 36, 40), Color.FromArgb(44, 45, 47), Color.FromArgb(245, 163, 103),
            Color.FromArgb(203, 204, 208), Color.FromArgb(183, 185, 189),
            Color.FromArgb(0, 0, 0, 0), Color.FromArgb(0, 0, 0, 0), Color.FromArgb(135, 81, 82, 86), Color.FromArgb(76, 81, 82, 86),
            Color.FromArgb(33, 34, 37), Color.FromArgb(39, 104, 251), Color.FromArgb(241, 242, 244),
            Color.FromArgb(23, 241, 242, 244), Color.FromArgb(41, 241, 242, 244),
            Color.FromArgb(120, 122, 127), Color.FromArgb(64, 120, 122, 127), Color.FromArgb(41, 42, 45), Color.FromArgb(39, 104, 251),
            Color.FromArgb(241, 242, 244), Color.FromArgb(203, 204, 208), Color.FromArgb(186, 188, 192), Color.FromArgb(143, 184, 254), Color.FromArgb(245, 163, 103),
            Color.FromArgb(26, 255, 255, 255), Color.FromArgb(36, 255, 255, 255), Color.FromArgb(52, 255, 255, 255), Color.FromArgb(46, 255, 255, 255),
            Color.FromArgb(24, 25, 27));
        return new ThemeEngine(lightTokens, darkTokens, isLegacyV1: false, []);
    }

    internal static ThemeEngine LoadFromFile(string path)
    {
        if (!File.Exists(path)) throw new InvalidDataException("Missing theme: " + path);
        using var doc = JsonDocument.Parse(File.ReadAllText(path).TrimStart('\uFEFF'));
        var root = doc.RootElement;
        if (root.ValueKind != JsonValueKind.Object) throw new InvalidDataException("theme.json: 최상위는 객체여야 합니다.");
        if (root.TryGetProperty("modes", out var modes) && modes.ValueKind == JsonValueKind.Object)
            return LoadV2(root, modes);
        return LoadLegacyV1(root);
    }

    static ThemeEngine LoadV2(JsonElement root, JsonElement modes)
    {
        var primitives = new Dictionary<string, string>(StringComparer.Ordinal);
        if (root.TryGetProperty("primitives", out var primEl) && primEl.ValueKind == JsonValueKind.Object)
        {
            foreach (var p in primEl.EnumerateObject())
                if (p.Value.ValueKind == JsonValueKind.String) primitives[p.Name] = p.Value.GetString()!;
        }
        var audit = new List<(string, string, double, double)>();
        if (!modes.TryGetProperty("light", out var lightEl) || lightEl.ValueKind != JsonValueKind.Object)
            throw new InvalidDataException("theme.json: modes.light가 필요합니다.");
        if (!modes.TryGetProperty("dark", out var darkEl) || darkEl.ValueKind != JsonValueKind.Object)
            throw new InvalidDataException("theme.json: modes.dark가 필요합니다.");
        var lightTokens = ResolveV2Mode(ThemeMode.Light, primitives, lightEl, audit);
        var darkTokens = ResolveV2Mode(ThemeMode.Dark, primitives, darkEl, audit);
        return new ThemeEngine(lightTokens, darkTokens, isLegacyV1: false, audit);
    }

    static ThemeTokens ResolveV2Mode(ThemeMode mode, Dictionary<string, string> primitives, JsonElement modeEl, List<(string, string, double, double)> audit)
    {
        var modeName = mode == ThemeMode.Dark ? "dark" : "light";
        var semantic = ReadStringMap(modeEl, "semantic");
        var component = ReadStringMap(modeEl, "component");
        var web = ReadStringMap(modeEl, "web");

        string ResolveRaw(string expr, int depth)
        {
            if (depth > 8) throw new InvalidDataException($"theme.json ({modeName}): 순환 토큰 참조 {expr}");
            var trimmed = expr.Trim();
            if (trimmed.StartsWith('{') && trimmed.EndsWith('}'))
            {
                var refKey = trimmed[1..^1].Trim();
                if (refKey.StartsWith("primitives.", StringComparison.Ordinal))
                {
                    var k = refKey["primitives.".Length..];
                    if (primitives.TryGetValue(k, out var pv)) return ResolveRaw(pv, depth + 1);
                }
                else if (refKey.StartsWith("semantic.", StringComparison.Ordinal))
                {
                    var k = refKey["semantic.".Length..];
                    if (semantic.TryGetValue(k, out var sv)) return ResolveRaw(sv, depth + 1);
                }
                else if (refKey.StartsWith("component.", StringComparison.Ordinal))
                {
                    var k = refKey["component.".Length..];
                    if (component.TryGetValue(k, out var cv)) return ResolveRaw(cv, depth + 1);
                }
                else if (refKey.StartsWith("web.", StringComparison.Ordinal))
                {
                    var k = refKey["web.".Length..];
                    if (web.TryGetValue(k, out var wv)) return ResolveRaw(wv, depth + 1);
                }
                throw new InvalidDataException($"theme.json ({modeName}): 알 수 없는 토큰 참조 {expr}");
            }
            return trimmed;
        }

        Color ParseToken(Dictionary<string, string> table, string key, bool requireOpaque, Color? fallback = null)
        {
            if (!table.TryGetValue(key, out var raw))
            {
                if (fallback is { } fb) return fb;
                throw new InvalidDataException($"theme.json ({modeName}): 필수 토큰 누락 {key}");
            }
            var resolved = ResolveRaw(raw, 0);
            var parsed = Oklch.ParseWithGamut(resolved);
            audit.Add((modeName, key, parsed.RequestedChroma, parsed.MappedChroma));
            if (requireOpaque && parsed.Color.A != 255)
                throw new InvalidDataException($"theme.json ({modeName}): {key}는 불투명(A=255)이어야 합니다.");
            return parsed.Color;
        }

        var canvas = ParseToken(semantic, "surface.canvas", requireOpaque: true);
        var canvasTop = ParseToken(semantic, "surface.canvasTop", requireOpaque: true, canvas);
        var canvasBottom = ParseToken(semantic, "surface.canvasBottom", requireOpaque: true, canvas);
        var card = ParseToken(semantic, "surface.card", requireOpaque: true);
        var cardProject = ParseToken(semantic, "surface.cardProject", requireOpaque: true, card);
        var cardHover = ParseToken(semantic, "surface.cardHover", requireOpaque: true);
        var placeholder = ParseToken(semantic, "surface.placeholder", requireOpaque: true);
        var textPrimary = ParseToken(semantic, "text.primary", requireOpaque: true);
        var textSecondary = ParseToken(semantic, "text.secondary", requireOpaque: true);
        var textMuted = ParseToken(semantic, "text.muted", requireOpaque: true);
        var borderSubtle = ParseToken(semantic, "border.subtle", requireOpaque: true);
        var borderStrong = ParseToken(semantic, "border.strong", requireOpaque: true, borderSubtle);
        var borderSpecular = ParseToken(semantic, "border.specular", requireOpaque: true, borderSubtle);
        var accentFill = ParseToken(semantic, "accent.fill", requireOpaque: true);
        var accentInk = ParseToken(semantic, "accent.ink", requireOpaque: true, accentFill);
        var accentOnFill = ParseToken(semantic, "accent.onFill", requireOpaque: true);
        var attention = ParseToken(semantic, "status.attention", requireOpaque: true);

        return new ThemeTokens(
            Mode: mode,
            IsLegacyV1: false,
            EdgeFreeDarkCards: mode == ThemeMode.Dark,
            Canvas: canvas,
            CanvasTop: canvasTop,
            CanvasBottom: canvasBottom,
            Card: card,
            CardProject: cardProject,
            CardHover: cardHover,
            Placeholder: placeholder,
            TextPrimary: textPrimary,
            TextSecondary: textSecondary,
            TextMuted: textMuted,
            BorderSubtle: borderSubtle,
            BorderStrong: borderStrong,
            BorderSpecular: borderSpecular,
            AccentFill: accentFill,
            AccentInk: accentInk,
            AccentOnFill: accentOnFill,
            Attention: attention,
            ManualCard: ParseToken(component, "card.manual.surface", requireOpaque: true, placeholder),
            ManualCardHover: ParseToken(component, "card.manual.hover", requireOpaque: true, cardHover),
            ManualBorder: ParseToken(component, "card.manual.border", requireOpaque: true, borderSubtle),
            ManualAccent: ParseToken(component, "card.manual.accent", requireOpaque: true, attention),
            ManualSecondary: ParseToken(component, "card.manual.secondary", requireOpaque: true, textSecondary),
            ManualMuted: ParseToken(component, "card.manual.muted", requireOpaque: true, textMuted),
            CardShadowPrimary: ParseToken(component, "card.shadowPrimary", requireOpaque: false, Color.FromArgb(0, 0, 0, 0)),
            CardShadowSecondary: ParseToken(component, "card.shadowSecondary", requireOpaque: false, Color.FromArgb(0, 0, 0, 0)),
            CardSpecularSession: ParseToken(component, "card.specularSession", requireOpaque: false, Color.FromArgb(0, borderSpecular)),
            CardSpecularProject: ParseToken(component, "card.specularProject", requireOpaque: false, Color.FromArgb(0, borderSpecular)),
            ButtonStartFill: ParseToken(component, "button.start.fill", requireOpaque: true, card),
            ButtonStartBorder: ParseToken(component, "button.start.border", requireOpaque: true, accentFill),
            ButtonStartInk: ParseToken(component, "button.start.ink", requireOpaque: true, mode == ThemeMode.Dark ? textPrimary : accentInk),
            ButtonThemeHoverFill: ParseToken(component, "button.theme.hoverFill", requireOpaque: false, Color.FromArgb(20, textPrimary)),
            ButtonThemeBorder: ParseToken(component, "button.theme.border", requireOpaque: false, Color.FromArgb(40, textPrimary)),
            ScrollbarThumb: ParseToken(component, "scrollbar.thumb", requireOpaque: true, textSecondary),
            ScrollbarThumbAmbient: ParseToken(component, "scrollbar.thumbAmbient", requireOpaque: false, Color.FromArgb(64, textSecondary)),
            GaugeTrack: ParseToken(component, "gauge.track", requireOpaque: true, borderSubtle),
            GaugeFill: ParseToken(component, "gauge.fill", requireOpaque: true, accentFill),
            TaskbarFg: ParseToken(component, "taskbar.fg", requireOpaque: true, textPrimary),
            TaskbarSecondary: ParseToken(component, "taskbar.secondary", requireOpaque: true, textSecondary),
            TaskbarMuted: ParseToken(component, "taskbar.muted", requireOpaque: true, textMuted),
            TaskbarProgress: ParseToken(component, "taskbar.progress", requireOpaque: true, mode == ThemeMode.Dark ? accentInk : accentFill),
            TaskbarAttention: ParseToken(component, "taskbar.attention", requireOpaque: true, attention),
            TaskbarHoverFill: ParseToken(component, "taskbar.hoverFill", requireOpaque: false, mode == ThemeMode.Dark ? Color.FromArgb(26, 255, 255, 255) : Color.FromArgb(20, 0, 0, 0)),
            TaskbarHoverBorder: ParseToken(component, "taskbar.hoverBorder", requireOpaque: false, mode == ThemeMode.Dark ? Color.FromArgb(36, 255, 255, 255) : Color.FromArgb(32, 0, 0, 0)),
            TaskbarDivider: ParseToken(component, "taskbar.divider", requireOpaque: false, mode == ThemeMode.Dark ? Color.FromArgb(52, 255, 255, 255) : Color.FromArgb(46, 0, 0, 0)),
            TaskbarTrack: ParseToken(component, "taskbar.track", requireOpaque: false, mode == ThemeMode.Dark ? Color.FromArgb(46, 255, 255, 255) : Color.FromArgb(42, 0, 0, 0)),
            WebBg: ParseToken(web, "bg", requireOpaque: true, mode == ThemeMode.Dark ? canvas : card)
        );
    }

    static Dictionary<string, string> ReadStringMap(JsonElement parent, string property)
    {
        var map = new Dictionary<string, string>(StringComparer.Ordinal);
        if (!parent.TryGetProperty(property, out var el) || el.ValueKind != JsonValueKind.Object)
            return map;
        foreach (var p in el.EnumerateObject())
            if (p.Value.ValueKind == JsonValueKind.String) map[p.Name] = p.Value.GetString()!;
        return map;
    }

    // 구형 평면 13~28키 v1 theme.json 하위 호환 어댑터(단일 휴리스틱을 이 어댑터 내부에만 격리한다).
    static ThemeEngine LoadLegacyV1(JsonElement root)
    {
        var flat = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var p in root.EnumerateObject())
            if (p.Value.ValueKind == JsonValueKind.String) flat[p.Name] = p.Value.GetString()!;
        var audit = new List<(string, string, double, double)>();
        Color Req(string k)
        {
            if (!flat.TryGetValue(k, out var raw)) throw new InvalidDataException("Missing theme key: " + k);
            var parsed = Oklch.ParseWithGamut(raw);
            audit.Add(("v1", k, parsed.RequestedChroma, parsed.MappedChroma));
            return parsed.Color;
        }
        Color Opt(string k, Color fallback)
        {
            if (!flat.TryGetValue(k, out var raw)) return fallback;
            var parsed = Oklch.ParseWithGamut(raw);
            audit.Add(("v1", k, parsed.RequestedChroma, parsed.MappedChroma));
            return parsed.Color;
        }

        if (!flat.TryGetValue("background", out var bgRaw)) throw new InvalidDataException("Missing theme key: background");
        var bgParsed = Oklch.ParseWithGamut(bgRaw);
        var isDark = bgParsed.Lightness < 0.50;
        var mode = isDark ? ThemeMode.Dark : ThemeMode.Light;
        var bg = bgParsed.Color;
        var bgTop = Req("backgroundTop");
        var bgBot = Req("backgroundBottom");
        var card = Req("card");
        var cardHover = Req("cardHover");
        var placeholder = Req("placeholder");
        var fg = Req("foreground");
        var sec = Req("secondary");
        var mut = Req("muted");
        var acc = Req("accent");
        var prog = Req("progress");
        var bdr = Req("border");
        var attn = Req("attention");
        var spec = Opt("specular", bdr);

        var tokens = new ThemeTokens(
            Mode: mode,
            IsLegacyV1: true,
            EdgeFreeDarkCards: false,
            Canvas: bg,
            CanvasTop: bgTop,
            CanvasBottom: bgBot,
            Card: card,
            CardProject: Opt("cardProject", card),
            CardHover: cardHover,
            Placeholder: placeholder,
            TextPrimary: fg,
            TextSecondary: sec,
            TextMuted: mut,
            BorderSubtle: bdr,
            BorderStrong: Opt("outline", bdr),
            BorderSpecular: spec,
            AccentFill: acc,
            AccentInk: acc,
            AccentOnFill: Opt("accentInk", isDark ? bg : Color.White),
            Attention: attn,
            ManualCard: Opt("manualCard", placeholder),
            ManualCardHover: Opt("manualCardHover", cardHover),
            ManualBorder: Opt("manualBorder", bdr),
            ManualAccent: Opt("manualAccent", attn),
            ManualSecondary: Opt("manualSecondary", sec),
            ManualMuted: Opt("manualMuted", mut),
            CardShadowPrimary: Color.FromArgb(0, 0, 0, 0),
            CardShadowSecondary: Color.FromArgb(0, 0, 0, 0),
            CardSpecularSession: isDark ? Color.FromArgb(140, spec) : Color.FromArgb(0, spec),
            CardSpecularProject: isDark ? Color.FromArgb(75, spec) : Color.FromArgb(0, spec),
            ButtonStartFill: Opt("controlFill", cardHover),
            ButtonStartBorder: Opt("controlBorder", acc),
            ButtonStartInk: isDark ? fg : acc,
            ButtonThemeHoverFill: Color.FromArgb(20, fg),
            ButtonThemeBorder: Color.FromArgb(40, fg),
            ScrollbarThumb: Opt("scrollThumb", sec),
            ScrollbarThumbAmbient: Color.FromArgb(64, Opt("scrollThumb", sec)),
            GaugeTrack: Opt("gaugeTrack", bdr),
            GaugeFill: prog,
            TaskbarFg: isDark ? fg : Color.FromArgb(237, 241, 247),
            TaskbarSecondary: isDark ? sec : Color.FromArgb(182, 194, 212),
            TaskbarMuted: isDark ? mut : Color.FromArgb(145, 158, 178),
            TaskbarProgress: isDark ? prog : Color.FromArgb(98, 176, 255),
            TaskbarAttention: isDark ? attn : Color.FromArgb(228, 186, 100),
            TaskbarHoverFill: Color.FromArgb(26, 255, 255, 255),
            TaskbarHoverBorder: Color.FromArgb(36, 255, 255, 255),
            TaskbarDivider: Color.FromArgb(52, 255, 255, 255),
            TaskbarTrack: Color.FromArgb(46, 255, 255, 255),
            WebBg: Color.FromArgb(255, bg)
        );
        var lightTaskbarVariant = tokens with
        {
            TaskbarFg = Color.FromArgb(24, 28, 36),
            TaskbarSecondary = Color.FromArgb(52, 60, 74),
            TaskbarMuted = Color.FromArgb(84, 94, 110),
            TaskbarProgress = Color.FromArgb(37, 99, 210),
            TaskbarAttention = Color.FromArgb(180, 83, 9),
            TaskbarHoverFill = Color.FromArgb(20, 0, 0, 0),
            TaskbarHoverBorder = Color.FromArgb(32, 0, 0, 0),
            TaskbarDivider = Color.FromArgb(46, 0, 0, 0),
            TaskbarTrack = Color.FromArgb(42, 0, 0, 0)
        };
        return new ThemeEngine(lightTaskbarVariant, tokens, isLegacyV1: true, audit);
    }
}
