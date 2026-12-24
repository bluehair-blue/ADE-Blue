using System.Collections;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace AdeBlue;

// settings/settings.json에서 위젯이 쓰는 값만 읽는다. 규칙은 ADE/src/settings.mjs, Settings.ps1과 같다(환경변수 → settings.json → 기본값).
// Monitor: null(주 모니터), 번호(장치 이름 \\.\DISPLAYn의 n) 또는 장치 이름. TodoSource: 할 일 파일의 전체 경로(없으면 할 일 영역을 그리지 않는다).
// Usage: 보일 사용량 줄(없으면 null). 줄마다 data/usage-<Id>.json을 읽는다.
// Taskbar: 작업 표시줄 상시 사용량 위젯 설정(없으면 기본값: 켜짐, 왼쪽, 여백 0).
sealed record TaskbarSettings(bool Enabled = true, string Position = "left", int Offset = 0);

sealed record WidgetSettings(string? SettingsDir, string RuntimeDir, int Port, string? Font, string? Monitor = null, string? TodoSource = null, IReadOnlyList<UsageRow>? Usage = null, TaskbarSettings? Taskbar = null, string? TodoCloudFolder = null, string? Theme = null)
{
    internal const string DefaultFont="Noto Sans KR", FallbackFont="Malgun Gothic";
    internal IReadOnlyList<UsageRow> UsageRows => Usage ?? [];
    internal TaskbarSettings TaskbarConfig => Taskbar ?? new();
    internal ThemePreference ThemePreference => ThemeEngine.ParsePreference(Theme);

    // Windows의 환경변수 이름은 대소문자를 가리지 않는다(Node, PowerShell과 같게).
    internal static WidgetSettings Read(string root) => Read(root,new Hashtable(Environment.GetEnvironmentVariables(),StringComparer.OrdinalIgnoreCase));

    internal static WidgetSettings Read(string root,IDictionary env)
    {
        string? Env(string name) => env[name] as string is { Length: >0 } value ? value : null;
        var dir=Env("ADE_SETTINGS_DIR") is { } named ? ExpandPath(root,named,env) : Path.Combine(root,"settings");
        var file=Path.Combine(dir,"settings.json");
        JsonElement settings=default;
        if(File.Exists(file)){
            try{settings=JsonDocument.Parse(File.ReadAllText(file).TrimStart('\uFEFF')).RootElement.Clone();}
            catch(JsonException error){throw new InvalidDataException($"{file}: {error.Message}");}
            if(settings.ValueKind!=JsonValueKind.Object)throw new InvalidDataException($"{file}: 최상위는 객체여야 합니다.");
        }
        JsonElement? Field(JsonElement parent,string name) => parent.ValueKind==JsonValueKind.Object&&parent.TryGetProperty(name,out var value)&&Filled(value)?value:null;
        var runtime=Env("ADE_RUNTIME_DIR")??Field(settings,"runtimeDir")?.ToString()??"runtime";
        var port=Env("ADE_PORT") is { } envPort ? ParsePort(envPort,"ADE_PORT") : Field(settings,"port") is { } filePort ? ParsePort(filePort.ToString(),"settings.json port") : 47950;
        string? font=null,monitor=null,todo=null,todoCloudFolder=null,theme=null;List<UsageRow>? rows=null;TaskbarSettings? taskbar=null;
        if(Field(settings,"widget") is { } widget){
            if(widget.ValueKind!=JsonValueKind.Object)throw new InvalidDataException("settings.json widget: 객체여야 합니다.");
            if(Field(widget,"font") is { } fontValue){
                if(fontValue.ValueKind!=JsonValueKind.String||string.IsNullOrWhiteSpace(fontValue.GetString()))throw new InvalidDataException("settings.json widget.font: 비어 있지 않은 글자여야 합니다.");
                font=fontValue.GetString();
            }
            if(Field(widget,"theme") is { } themeValue){
                var rawTheme=themeValue.ValueKind==JsonValueKind.String?themeValue.GetString()?.Trim().ToLowerInvariant():null;
                if(rawTheme is not ("system" or "light" or "dark"))throw new InvalidDataException("settings.json widget.theme: \"system\", \"light\", \"dark\" 가운데 하나여야 합니다.");
                theme=rawTheme;
            }
            if(Field(widget,"monitor") is { } monitorValue){
                monitor=monitorValue.ValueKind switch {
                    JsonValueKind.Number when monitorValue.TryGetInt32(out var number)&&number>0 => number.ToString(),
                    // 숫자만 적은 글자는 번호로 읽는다("02"는 2). 0은 번호가 아니다.
                    JsonValueKind.String when monitorValue.GetString()!.Trim() is { Length: >0 } text && text.All(char.IsAsciiDigit) =>
                        int.TryParse(text,out var number)&&number>0 ? number.ToString() : throw new InvalidDataException("settings.json widget.monitor: 번호는 1 이상입니다."),
                    JsonValueKind.String when !string.IsNullOrWhiteSpace(monitorValue.GetString()) => monitorValue.GetString()!.Trim(),
                    _ => throw new InvalidDataException("settings.json widget.monitor: \"primary\", 1 이상의 번호, 장치 이름(\\\\.\\DISPLAY2 꼴) 가운데 하나여야 합니다.")
                };
                if(string.Equals(monitor,"primary",StringComparison.OrdinalIgnoreCase))monitor=null;
            }
            if(Field(widget,"todo") is { } todoValue){
                if(todoValue.ValueKind!=JsonValueKind.Object)throw new InvalidDataException("settings.json widget.todo: 객체여야 합니다.");
                if(Field(todoValue,"source") is { } source){
                    if(source.ValueKind!=JsonValueKind.String||string.IsNullOrWhiteSpace(source.GetString()))throw new InvalidDataException("settings.json widget.todo.source: 파일 경로 글자여야 합니다.");
                    todo=ExpandPath(root,source.GetString()!.Trim(),env);
                }
                if(Field(todoValue,"cloudFolder") is { } cloud){
                    if(cloud.ValueKind!=JsonValueKind.String||string.IsNullOrWhiteSpace(cloud.GetString()))throw new InvalidDataException("settings.json widget.todo.cloudFolder: 폴더 경로 글자여야 합니다.");
                    todoCloudFolder=ExpandPath(root,cloud.GetString()!.Trim(),env);
                }
            }
            if(Field(widget,"usage") is { } usageValue){
                if(usageValue.ValueKind!=JsonValueKind.Array)throw new InvalidDataException("settings.json widget.usage: 목록이어야 합니다.");
                rows=[];
                foreach(var item in usageValue.EnumerateArray()){
                    string? Text(string name)=>Field(item,name) is { } value ? value.ValueKind==JsonValueKind.String&&!string.IsNullOrWhiteSpace(value.GetString()) ? value.GetString()!.Trim()
                        : throw new InvalidDataException($"settings.json widget.usage의 {name}: 비어 있지 않은 글자여야 합니다.") : null;
                    if(item.ValueKind!=JsonValueKind.Object)throw new InvalidDataException("settings.json widget.usage: 항목은 { \"id\", \"label\", \"link\" } 객체입니다.");
                    var id=Text("id");var label=Text("label");var link=Text("link");
                    if(id is null||!UsageRow.ValidId(id))throw new InvalidDataException($"settings.json widget.usage의 id \"{id}\": 영문 소문자·숫자·-·_로 1~32자입니다.");
                    if(label is null)throw new InvalidDataException($"settings.json widget.usage의 {id}: label이 필요합니다.");
                    if(link is not null&&!(Uri.TryCreate(link,UriKind.Absolute,out var uri)&&uri.Scheme is "https" or "http"))throw new InvalidDataException($"settings.json widget.usage의 {id}: link는 http(s) 주소입니다.");
                    if(rows.Any(row=>row.Id==id))throw new InvalidDataException($"settings.json widget.usage: id \"{id}\"가 두 번 있습니다.");
                    rows.Add(new(id,label,link));
                }
            }
            if(Field(widget,"taskbar") is { } taskbarValue){
                if(taskbarValue.ValueKind!=JsonValueKind.Object)throw new InvalidDataException("settings.json widget.taskbar: 객체여야 합니다.");
                var enabled=true;var position="left";var offset=0;
                if(Field(taskbarValue,"enabled") is { } enabledValue){
                    if(enabledValue.ValueKind is not (JsonValueKind.True or JsonValueKind.False))throw new InvalidDataException("settings.json widget.taskbar.enabled: true나 false여야 합니다.");
                    enabled=enabledValue.GetBoolean();
                }
                if(Field(taskbarValue,"position") is { } positionValue){
                    if(positionValue.ValueKind!=JsonValueKind.String||positionValue.GetString()?.Trim().ToLowerInvariant() is not ("left" or "right"))
                        throw new InvalidDataException("settings.json widget.taskbar.position: \"left\" 또는 \"right\"여야 합니다.");
                    position=positionValue.GetString()!.Trim().ToLowerInvariant();
                }
                if(Field(taskbarValue,"offset") is { } offsetValue){
                    if(offsetValue.ValueKind!=JsonValueKind.Number||!offsetValue.TryGetInt32(out var parsedOffset)||parsedOffset<0||parsedOffset>2000)
                        throw new InvalidDataException("settings.json widget.taskbar.offset: 0~2000의 정수여야 합니다.");
                    offset=parsedOffset;
                }
                taskbar=new(enabled,position,offset);
            }
        }
        return new(dir,ExpandPath(root,runtime,env),port,font,monitor,todo,rows is { Count: >0 } ? rows : null,taskbar,todoCloudFolder,theme);
    }

    // Node의 filled와 같다: null과 빈 글자만 빈 값이다.
    static bool Filled(JsonElement value) => value.ValueKind switch { JsonValueKind.Null or JsonValueKind.Undefined => false, JsonValueKind.String => value.GetString()!.Length>0, _ => true };

    static int ParsePort(string value,string source)
        => Regex.IsMatch(value,@"\A[0-9]+\z")&&int.TryParse(value,out var port)&&port<=65535 ? port : throw new InvalidDataException($"{source}: 포트는 0~65535의 정수여야 합니다.");

    // ~와 %이름%을 풀고 상대 경로는 저장소 루트에서 푼다. 없는 %이름%은 그대로 둔다.
    internal static string ExpandPath(string root,string value,IDictionary env)
    {
        var text=Regex.Replace(value,"%([^%]+)%",match=>env[match.Groups[1].Value] as string??match.Value);
        if(text=="~"||Regex.IsMatch(text,@"^~[\\/]")){
            var home=env["USERPROFILE"] as string is { Length: >0 } profile ? profile : env["HOME"] as string is { Length: >0 } h ? h : Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            text=home+text[1..];
        }
        // 드라이브 없이 \로 시작하는 경로는 Node의 path.resolve처럼 저장소의 드라이브에서 푼다.
        if(Regex.IsMatch(text,@"^[\\/](?![\\/])"))text=Path.GetPathRoot(root)!.TrimEnd('\\')+text;
        var full=Path.GetFullPath(Path.Combine(root,text));
        return full.Length>3?full.TrimEnd('\\','/'):full;
    }

    // 정한 글꼴(없으면 Noto Sans KR)이 이 PC에 없으면 맑은 고딕을 쓴다.
    internal string FontFamily() => Family(Font);
    internal static string Family(string? font) => Installed(font??DefaultFont) ? font??DefaultFont : FallbackFont;

    // 없는 글꼴은 GDI+가 다른 글꼴로 바꿔 준다. 이름은 한국어 Windows에서 한글로 올 수 있어 영어 이름도 본다.
    static bool Installed(string name)
    {
        using var probe=new Font(name,10);
        return string.Equals(probe.Name,name,StringComparison.OrdinalIgnoreCase)||string.Equals(probe.FontFamily.GetName(1033),name,StringComparison.OrdinalIgnoreCase);
    }
}

// Id는 파일 이름 usage-<Id>.json에 들어가므로 경로 문자를 막는다.
sealed record UsageRow(string Id, string Label, string? Link = null)
{
    internal static bool ValidId(string id) => Regex.IsMatch(id,@"\A[a-z0-9][a-z0-9_-]{0,31}\z");
}
