using System.Diagnostics;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace AdeBlue;

sealed partial class AgentMonitor
{
    readonly Button notice=new(){Dock=DockStyle.Top,Height=44,Visible=false};
    internal string TargetTitle {get;private set;}="";
    Task<CoreWebView2Environment>? profile;
    Task<CoreWebView2Environment> Profile(){
        if(profile?.IsFaulted==true || profile?.IsCanceled==true)profile=null;
        return profile??=CoreWebView2Environment.CreateAsync(null,profileDirectory??Path.Combine(root,"data","monitor-webview"));
    }
    internal void ShowNotice(string text){notice.Text=text+"   ×";notice.Visible=true;notice.BringToFront();}
    static string? Field(JsonElement item,string key)=>item.TryGetProperty(key,out var v)&&v.ValueKind==JsonValueKind.String?v.GetString():null;
    static async Task<JsonElement> Read(HttpClient http,string url){
        using var json=JsonDocument.Parse(await http.GetStringAsync(url));return json.RootElement.Clone();
    }
    // Windows refuses a closed loopback port only after about 2 seconds, so a short client timeout can arrive
    // before the refusal. Both mean the service is not running yet and must be started.
    internal static bool ServiceUnavailable(Exception e)
        => e is HttpRequestException{StatusCode:null} || e is TaskCanceledException{InnerException:TimeoutException};
    // 서버가 꺼져 있어 새로 켰으면 true.
    internal static async Task<bool> EnsureService(HttpClient http,MonitorTarget target){
        async Task<bool> Healthy(){
            try{
                if(Field(await Read(http,target.Address+"/api/health"),"service")!=target.Service)
                    throw new IOException("설정된 포트에서 다른 서비스가 응답했습니다.");
                return true;
            }catch(Exception e) when(ServiceUnavailable(e)){return false;}
        }
        if(await Healthy())return false;
        // 위젯이 켜는 서버는 ADE뿐이다. 구버전 채팅 서버와 레거시 모니터는 퇴역했다.
        if(target.Service!="project-ade")throw new InvalidDataException("ADE 관제만 열 수 있습니다.");
        var start=new ProcessStartInfo("node.exe"){WorkingDirectory=target.ServerRoot,UseShellExecute=false,CreateNoWindow=true};
        start.ArgumentList.Add(Path.Combine(target.ServerRoot,"src","server.mjs"));start.Environment["ADE_PORT"]=new Uri(target.Address).Port.ToString();
        using var process=Process.Start(start)??throw new IOException("서비스를 시작할 수 없습니다.");
        var timer=Stopwatch.StartNew();
        while(!await Healthy()){
            if(process.HasExited)throw new IOException("로컬 서비스가 시작 중 종료되었습니다. 종료 코드 "+process.ExitCode);
            if(timer.ElapsedMilliseconds>30000)throw new IOException("로컬 서비스가 30초 안에 응답하지 않았습니다.");
            await Task.Delay(200);
        }
        return true;
    }
    static async Task WaitForPage(WebView2 page,string ready){
        var timer=Stopwatch.StartNew();
        while(timer.ElapsedMilliseconds<12000){
            if(await page.CoreWebView2.ExecuteScriptAsync(ready)=="true")return;
            await Task.Delay(100);
        }
        throw new IOException("요청한 화면의 로드를 확인할 수 없습니다.");
    }
    void Display(bool focusBrowser=true){
        message.Visible=false;browser.Visible=true;browser.BringToFront();
        if(focusBrowser)browser.Focus();
        notice.Visible=false;
    }
    internal async Task RouteAsync(MonitorRequest request){
        var project=request.ProjectId;var id=request.SessionId;
        if(request.TargetType is not ("monitor" or "pi" or "pi-resume" or "session"))throw new InvalidDataException("지원하지 않는 화면 요청입니다.");
        if(request.TargetType is "monitor" or "pi" && id!=null)throw new InvalidDataException("세션 열기를 선택하세요.");
        if(request.TargetType=="pi-resume"){
            if(project is null&&string.IsNullOrWhiteSpace(id))throw new InvalidDataException("프로젝트 또는 세션을 선택하세요.");
            var integration=AdeIntegration.Read(root)??throw new InvalidDataException("ADE 연결 설정을 확인하세요.");
            var resumeTarget=integration.Target();
            if(project is not null&&integration.Project is not null&&integration.Project!=project)throw new InvalidDataException("Pi 실행 프로젝트를 확인하세요.");
            var effectiveProject=project??integration.Project;
            using(var check=new HttpClient{Timeout=TimeSpan.FromSeconds(5)}){
                await EnsureService(check,resumeTarget);
                var health=await Read(check,resumeTarget.Address+"/api/health");
                if(!health.TryGetProperty("piResumeFresh",out var cap)||cap.ValueKind!=JsonValueKind.Number||cap.GetInt32()<1)
                    throw new InvalidOperationException("실행 중인 ADE 서버가 이전 버전입니다. ADE 서버를 재시작한 뒤 다시 시도하세요.");
            }
            await EnsureBrowserAsync();
            if(IsDisposed||!browserReady)return;
            currentAddress=resumeTarget.Address;
            if(loadedUiRevision=="")loadedUiRevision=MonitorTarget.UiRevision(resumeTarget.ServerRoot);
            WatchUi(resumeTarget.ServerRoot);
            Display(focusBrowser:false);

            // ADE 서버가 띄우는 Windows Terminal이 전경 포커스를 받을 수 있게 허용한다.
            Native.AllowSetForegroundWindow(-1);

            var payload=new Dictionary<string,object?>{["layout"]="tab"};
            if(effectiveProject is not null)payload["projectId"]=effectiveProject;
            if(!string.IsNullOrWhiteSpace(id))payload["threadId"]=id;
            if(project is not null)payload["onMissing"]="fresh";

            JsonElement resumed;
            using(var resumeHttp=new HttpClient{Timeout=TimeSpan.FromSeconds(55)})
            using(var content=new StringContent(JsonSerializer.Serialize(payload),Encoding.UTF8,"application/json")){
                HttpResponseMessage response;
                try{response=await resumeHttp.PostAsync(resumeTarget.Address+"/api/pi/resume",content);}
                catch(TaskCanceledException){
                    throw new TimeoutException("Pi 콘솔 열기 응답 대기 시간이 지났습니다. 중복 실행하지 말고 Windows Terminal 창을 확인하세요.");
                }
                using(response){
                    var body=await response.Content.ReadAsStringAsync();
                    if(!response.IsSuccessStatusCode){
                        string? detail=null;
                        try{using var errDoc=JsonDocument.Parse(body);detail=Field(errDoc.RootElement,"error");}catch{}
                        throw new InvalidOperationException(string.IsNullOrWhiteSpace(detail)?$"Pi 콘솔 열기 실패 ({(int)response.StatusCode})":detail);
                    }
                    using var okDoc=JsonDocument.Parse(body);
                    resumed=okDoc.RootElement.Clone();
                }
            }

            var resolvedProject=Field(resumed,"projectId")??project;
            var convKey=Field(resumed,"conversationKey");
            var surfaceId=resumed.TryGetProperty("surface",out var surf)&&surf.ValueKind==JsonValueKind.Object?Field(surf,"id"):null;
            var freshSession=resumed.TryGetProperty("freshSession",out var freshProp)&&freshProp.ValueKind==JsonValueKind.True;
            var resumeMessage=Field(resumed,"message");

            var query=new List<string>();
            if(!string.IsNullOrWhiteSpace(surfaceId))query.Add("surface="+Uri.EscapeDataString(surfaceId));
            query.Add("follow=pi");
            if(!string.IsNullOrWhiteSpace(resolvedProject))query.Add("project="+Uri.EscapeDataString(resolvedProject));
            if(!string.IsNullOrWhiteSpace(convKey))query.Add("session="+Uri.EscapeDataString(convKey));
            else if(freshSession)query.Add("fresh=1");
            var resumeUrl=new Uri(resumeTarget.Address+"/monitor.html?"+string.Join("&",query));

            pendingPiSurface=false;
            routedToTarget=true;
            if(browser.Source?.AbsoluteUri==resumeUrl.AbsoluteUri)browser.Reload();
            else browser.Source=resumeUrl;
            Text="ADE Blue · 관제";
            if(freshSession&&!string.IsNullOrWhiteSpace(resumeMessage))ShowNotice(resumeMessage);
            return;
        }
        if(request.TargetType=="pi" || request.TargetType=="monitor" && project==null){
            // 관제 화면이 이미 떠 있으면 연결 새로 고침은 서버를 확인하지 않는다(쉬는 서버를 주기 확인이 깨우지 않게).
            // 사용자가 열어 달라고 한 때에는 멈춘 서버부터 켜고, 떠 있던 화면은 새 서버에서 다시 읽는다.
            var loaded=browserReady && currentAddress!=null;bool revived;
            using(var check=new HttpClient{Timeout=TimeSpan.FromSeconds(5)})revived=await EnsureService(check,MonitorTarget.Resolve(root));
            await RefreshConnectionAsync(navigateHome:request.TargetType=="monitor",reload:revived && loaded);
            if(!browserReady || currentAddress==null)throw new IOException(message.Text);
            Display();
            if(request.TargetType=="pi"){await OpenCommandSurfaceAsync(project);return;}
            await WaitForPage(browser,"document.readyState==='complete' && location.protocol==='http:' && !new URLSearchParams(location.search).has('session')");
            return;
        }
        using var http=new HttpClient{Timeout=TimeSpan.FromSeconds(5)};
        var target=AdeIntegration.Read(root)?.Target()??throw new InvalidDataException("ADE 연결 설정을 확인하세요.");
        await EnsureService(http,target);
        var state=await Read(http,target.Address+"/api/state");
        if(project!=null && !state.GetProperty("projects").EnumerateArray().Any(p=>Field(p,"id")==project))
            throw new InvalidDataException("프로젝트를 찾을 수 없습니다.");
        var title=project??"관제";string? key=null;
        if(request.TargetType=="session"){
            if(string.IsNullOrWhiteSpace(id))throw new InvalidDataException("세션 ID가 필요합니다.");
            var list=await Read(http,target.Address+"/api/sessions");
            var matches=list.GetProperty("sessions").EnumerateArray().Where(s=>
                (Field(s,"key")==id || Field(s,"sessionId")==id) && (project==null||Field(s,"matchedProjectId")==project)).ToArray();
            if(matches.Length!=1)throw new InvalidDataException("대상 세션을 하나로 식별할 수 없습니다. 프로젝트와 세션 ID를 확인하세요.");
            title=Field(matches[0],"title")??id;key=Field(matches[0],"key");project=Field(matches[0],"matchedProjectId");
        }
        var url=new Uri(target.Address+"/monitor.html?follow=off"+(project==null?"":"&project="+Uri.EscapeDataString(project))
            +(key==null?"":"&session="+Uri.EscapeDataString(key)));
        var ready=key!=null?$"document.querySelector('{MonitorSelectors.SessionReaderOpen}')?.dataset.{MonitorSelectors.SessionLoadedKey}==="+JsonSerializer.Serialize(key):
            $"Boolean(document.querySelector('{MonitorSelectors.ProjectName}') && new URLSearchParams(location.search).get('project')==="+JsonSerializer.Serialize(project)+")";
        pendingPiSurface=false;
        await EnsureBrowserAsync();
        if(IsDisposed||!browserReady)return;
        currentAddress=target.Address;
        if(loadedUiRevision=="")loadedUiRevision=MonitorTarget.UiRevision(target.ServerRoot);
        WatchUi(target.ServerRoot);
        routedToTarget=true;
        var alreadyReady=browser.Source?.GetLeftPart(UriPartial.Authority)==url.GetLeftPart(UriPartial.Authority)
            && await browser.CoreWebView2.ExecuteScriptAsync(ready)=="true";
        if(!alreadyReady){
            if(browser.Source?.AbsoluteUri==url.AbsoluteUri)browser.Reload();
            else browser.Source=url;
            await WaitForPage(browser,ready);
        }
        TargetTitle=title;Display();Text="ADE Blue · 관제";
    }
}
