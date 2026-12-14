using System.Diagnostics;
using System.Drawing.Drawing2D;

namespace AdeNext;

sealed partial class Widget
{
    sealed record SelectedTaskKey(string Section,string? Id,string Project,string Action,string? ThreadId,string? ProjectPath);
    const string DefaultStartButtonTooltip="Pi CLI에 지시하면 프로젝트를 자동으로 연결합니다. Ctrl+Shift+M은 최근 작업 화면을 엽니다.";
    readonly Button monitorButton=new();
    readonly List<(Rectangle Rect,string Provider)> usageLinks=[];
    readonly List<(Rectangle Rect,string Section,string Label,int HiddenCount)> toggleButtons=[];
    readonly Dictionary<string,List<string>> usageLabels=[];
    readonly Dictionary<string,List<Rectangle>> usageGaugeBounds=[];
    readonly List<string> drawnSections=[];
    readonly List<string> usageWarned=[];
    Rectangle taskViewport,scrollTrack,scrollThumb;
    Point? hoverPoint;
    ActionItem? selectedAction;
    SelectedTaskKey? selectedTaskKey;
    bool scrollDragging,suppressClick,expandUserActions,expandAgentActions,pendingHoverSync,monitorButtonHovered;
    const int ToggleButtonHeight=30,ToggleButtonGap=8;
    // taskScroll, taskContentHeight, viewHeight는 논리 픽셀이다. 사각형 필드(taskViewport 등)는 마우스와 맞추려고 실제 픽셀로 둔다.
    int taskScroll,taskContentHeight,viewHeight,dragY,dragOffset,designRevision,paintedDesignRevision,renderedCardCount;
    string paintedReviewText="",paintedTitle="";

    internal static bool IsActionable(ActionItem? item)
        => item is not null&&(item.ProjectPath is not null||!string.IsNullOrWhiteSpace(item.ThreadId));

    void UpdateStartButtonAppearance()
    {
        if(selectedAction is { } item){
            monitorButton.ForeColor=blue;
            monitorButton.FlatAppearance.BorderSize=1;
            monitorButton.FlatAppearance.BorderColor=blue;
            tip.SetToolTip(monitorButton,$"선택한 작업 이어가기 ({item.Project})\n{item.Action}");
        }else{
            monitorButton.ForeColor=monitorButtonHovered?blue:secondary;
            monitorButton.FlatAppearance.BorderSize=0;
            tip.SetToolTip(monitorButton,DefaultStartButtonTooltip);
        }
    }
    void SelectTask(string section,ActionItem item)
    {
        var key=new SelectedTaskKey(section,item.Id,item.Project,item.Action,item.ThreadId,item.ProjectPath);
        if(ReferenceEquals(selectedAction,item)&&selectedTaskKey==key)return;
        selectedAction=item;selectedTaskKey=key;
        UpdateStartButtonAppearance();designRevision++;Invalidate();
    }
    void ClearSelectedTask()
    {
        if(selectedAction is null&&selectedTaskKey is null)return;
        selectedAction=null;selectedTaskKey=null;
        UpdateStartButtonAppearance();designRevision++;Invalidate();
    }
    void SyncSelectedTask()
    {
        if(selectedTaskKey is null){selectedAction=null;UpdateStartButtonAppearance();return;}
        var items=selectedTaskKey.Section=="내가 할 일"?snapshot?.UserActions:selectedTaskKey.Section=="에이전트가 이어갈 일"?snapshot?.CodexActions:null;
        if(items is null||items.Length==0){ClearSelectedTask();return;}
        var expanded=selectedTaskKey.Section=="내가 할 일"?expandUserActions:expandAgentActions;
        var visible=items.Take(VisibleActionCount(items,expanded)).ToArray();
        ActionItem? matched=null;
        if(selectedAction is not null&&visible.Any(item=>ReferenceEquals(item,selectedAction)))matched=selectedAction;
        if(matched is null){
            var sameContent=visible.Where(item=>item.Project==selectedTaskKey.Project&&item.Action==selectedTaskKey.Action&&item.ThreadId==selectedTaskKey.ThreadId&&item.ProjectPath==selectedTaskKey.ProjectPath).ToArray();
            if(sameContent.Length==1)matched=sameContent[0];
            else if(sameContent.Length>1)matched=sameContent.FirstOrDefault(item=>item.Id==selectedTaskKey.Id)??sameContent[0];
        }
        if(matched is null||!IsActionable(matched)){ClearSelectedTask();return;}
        selectedAction=matched;
        selectedTaskKey=new SelectedTaskKey(selectedTaskKey.Section,matched.Id,matched.Project,matched.Action,matched.ThreadId,matched.ProjectPath);
        UpdateStartButtonAppearance();
    }

    void InitializeDesign()
    {
        monitorButton.FlatStyle=FlatStyle.Flat;monitorButton.FlatAppearance.BorderSize=0;
        monitorButton.FlatAppearance.MouseOverBackColor=cardHover;monitorButton.FlatAppearance.MouseDownBackColor=cardHover;
        monitorButton.BackColor=placeholder;monitorButton.ForeColor=secondary;monitorButton.Font=small;
        monitorButton.Cursor=Cursors.Hand;monitorButton.TabIndex=0;monitorButton.AccessibleName="Pi와 관제로 작업 시작";
        monitorButton.Text="작업 시작";
        monitorButton.MouseEnter+=(_,_)=>{monitorButtonHovered=true;UpdateStartButtonAppearance();};
        monitorButton.MouseLeave+=(_,_)=>{monitorButtonHovered=false;UpdateStartButtonAppearance();};
        monitorButton.Click+=(_,_)=>TriggerStartWork(useSelection:true);
        UpdateStartButtonAppearance();
        Controls.Add(monitorButton);
        MouseMove+=(_,e)=>MovePointer(e.Location);
        MouseLeave+=(_,_)=>{if(!scrollDragging){hoverPoint=null;Cursor=Cursors.Default;Invalidate();}};
        MouseWheel+=(_,e)=>{if(taskViewport.Contains(e.Location))ScrollTasks(taskScroll-e.Delta/120*72);};
        MouseDown+=(_,e)=>{
            if(e.Button!=MouseButtons.Left||!scrollTrack.Contains(e.Location))return;
            suppressClick=true;
            if(!scrollThumb.Contains(e.Location))ScrollTasks(taskScroll+(e.Y<scrollThumb.Top?-1:1)*viewHeight);
            else {scrollDragging=true;dragY=e.Y;dragOffset=taskScroll;Capture=true;}
        };
        MouseUp+=(_,_)=>{scrollDragging=false;Capture=false;};
        MouseClick+=(_,e)=>{
            if(e.Button!=MouseButtons.Left||e.Clicks>=2)return;
            if(suppressClick){suppressClick=false;return;}
            HandleLeftClick(e.Location);
        };
        MouseDoubleClick+=(_,e)=>{
            if(e.Button!=MouseButtons.Left||scrollTrack.Contains(e.Location))return;
            HandleDoubleClick(e.Location);
        };
        KeyDown+=(_,e)=>{
            if(e.KeyCode==Keys.Escape&&selectedAction is not null){ClearSelectedTask();e.Handled=true;e.SuppressKeyPress=true;return;}
            if(e.KeyCode==Keys.Enter&&selectedAction is { } item){e.Handled=true;e.SuppressKeyPress=true;OpenTaskPiSession(item);return;}
            var next=e.KeyCode switch {Keys.PageDown=>taskScroll+viewHeight,Keys.PageUp=>taskScroll-viewHeight,Keys.Home=>0,Keys.End=>taskContentHeight,_=>taskScroll};
            if(next!=taskScroll){ScrollTasks(next);e.Handled=true;}
        };
    }
    void HandleLeftClick(Point location)
    {
        var link=usageLinks.FirstOrDefault(t=>t.Rect.Contains(location));
        if(link.Provider is not null&&usageRows.FirstOrDefault(row=>row.Id==link.Provider)?.Link is { } address){
            Process.Start(new ProcessStartInfo(address){UseShellExecute=true});return;
        }
        var toggle=toggleButtons.FirstOrDefault(t=>t.Rect.Contains(location));
        if(toggle.Section is not null){
            ToggleSection(toggle.Section);return;
        }
        // 실행 가능한 카드(projectPath 또는 threadId 있음)는 클릭으로 선택 토글한다. 빈 영역 클릭은 선택 해제.
        var target=clickable.FirstOrDefault(t=>t.Rect.Contains(location));
        if(IsActionable(target.Item)){
            if(ReferenceEquals(selectedAction,target.Item))ClearSelectedTask();
            else SelectTask(target.Section,target.Item);
            return;
        }
        ClearSelectedTask();
    }
    void HandleDoubleClick(Point location)
    {
        if(usageLinks.Any(t=>t.Rect.Contains(location))||toggleButtons.Any(t=>t.Rect.Contains(location)))return;
        var target=clickable.FirstOrDefault(t=>t.Rect.Contains(location));
        if(!IsActionable(target.Item))return;
        SelectTask(target.Section,target.Item);
        OpenTaskPiSession(target.Item);
    }
    void ToggleSection(string section)
    {
        bool collapsed;
        if(section=="내가 할 일"){expandUserActions=!expandUserActions;collapsed=!expandUserActions;}
        else if(section=="에이전트가 이어갈 일"){expandAgentActions=!expandAgentActions;collapsed=!expandAgentActions;}
        else return;
        if(collapsed){
            if(section=="내가 할 일")taskScroll=0;
            else if(snapshot is not null){
                // 접은 구역의 머리가 뷰포트 위로 벗어나 있지 않도록 스크롤을 상단 기준으로 당긴다.
                using var bitmap=new Bitmap(1,1);using var g=Graphics.FromImage(bitmap);
                var agentTop=SectionHeight(g,snapshot.UserActions,expandUserActions)+24;
                if(taskScroll>agentTop)taskScroll=agentTop;
            }
            SyncSelectedTask();
        }
        designRevision++;
        pendingHoverSync=hoverPoint.HasValue;
        Invalidate();
    }
    void MovePointer(Point point)
    {
        if(scrollDragging){
            var travel=Math.Max(1,scrollTrack.Height-scrollThumb.Height);
            ScrollTasks(dragOffset+(point.Y-dragY)*Math.Max(0,taskContentHeight-viewHeight)/travel);return;
        }
        if(hoverPoint!=point){hoverPoint=point;Invalidate();}
        var link=usageLinks.FirstOrDefault(t=>t.Rect.Contains(point));
        var toggle=toggleButtons.FirstOrDefault(t=>t.Rect.Contains(point));
        var target=clickable.FirstOrDefault(t=>t.Rect.Contains(point));
        Cursor=link.Provider is not null||toggle.Section is not null||IsActionable(target.Item)?Cursors.Hand:Cursors.Default;
        var provider=usageTargets.FirstOrDefault(t=>t.Rect.Contains(point)).Provider;
        if(provider is not null){tip.SetToolTip(this,UsageTooltip(provider));if(link.Provider is null)Cursor=Cursors.Help;return;}
        if(settingsError is not null&&!TodoShown&&reviewTimeBounds.Contains(point)){tip.SetToolTip(this,settingsError+"\n고친 뒤 위젯을 다시 켭니다.");Cursor=Cursors.Help;return;}
        if(toggle.Section is not null){tip.SetToolTip(this,toggle.HiddenCount>0?$"나머지 할 일 {toggle.HiddenCount}개 펼치기":$"상위 {Program.DefaultVisibleActions}개만 보기");return;}
        tip.SetToolTip(this,target.Item is null?"오른쪽 클릭: 메뉴":CardTooltip(target.Item));
    }
    static string CardTooltip(ActionItem item)
    {
        var lines=new List<string?>{item.Project,item.Action,item.Reason,item.Evidence};
        if(IsActionable(item))lines.Add("클릭: 선택 후 '작업 시작' · 더블클릭/오른쪽 클릭 '프로젝트로 이동': Pi 세션 열기 · 완료 처리");
        else lines.Add("오른쪽 클릭: 완료 처리(목록에서 숨기기)");
        return string.Join("\n",lines.Where(line=>line is not null));
    }
    void ScrollTasks(int offset)
    {
        var next=Math.Clamp(offset,0,Math.Max(0,taskContentHeight-viewHeight));
        if(next==taskScroll)return;taskScroll=next;designRevision++;Invalidate();
    }
    // 배치는 100% 기준의 논리 픽셀로 계산하고, 그릴 때 사각형마다 P()로 한 번만 키운다. 모서리마다 반올림이 한 번이라 어느 배율에서도
    // 실제 위치가 논리 위치 × 배율에서 1px 안에 든다. 줄 높이와 글자 폭은 100% 글꼴로 재므로 줄 바꿈도 배율마다 같다.
    const int LW = DesignWidth;
    int LHt => (int)Math.Round(Height / scale);
    Rectangle P(int x,int y,int w,int h) => new(S(x),S(y),S(x+w)-S(x),S(y+h)-S(y));
    Rectangle P(Rectangle r) => P(r.X,r.Y,r.Width,r.Height);
    int CardWidth => LW - 64;
    Font Measure(Font font)
        => ReferenceEquals(font,small)?measureSmall:ReferenceEquals(font,normal)?measureNormal:ReferenceEquals(font,bold)?measureBold:
           ReferenceEquals(font,heading)?measureHeading:ReferenceEquals(font,titleFont)?measureTitle:ReferenceEquals(font,captionFont)?measureCaption:font;
    int LH(Graphics g,Font font) => LineHeight(g,Measure(font));
    int TW(Graphics g,string text,Font font) => TextWidth(g,text,Measure(font));
    int CardHeight(Graphics g,ActionItem item)
    {
        var innerWidth=CardWidth-32;
        var titleCount=Math.Clamp(TitleLines(g,item.Action,Measure(titleFont),innerWidth).Length,1,2);
        var reasonCount=Math.Min(2,TitleLines(g,item.Reason??"",Measure(small),innerWidth).Length);
        var s=LH(g,small);var th=LH(g,titleFont);
        var height=12+s+8+titleCount*th+Math.Max(0,titleCount-1)*2;
        if(reasonCount>0)height+=6+reasonCount*s+Math.Max(0,reasonCount-1)*2;
        return height+14;
    }
    static string[] TitleLines(Graphics g,string text,Font font,int width)
    {
        var lines=new List<string>();var current="";
        foreach(var word in text.Split((char[]?)null,StringSplitOptions.RemoveEmptyEntries)){
            var candidate=current.Length==0?word:current+" "+word;
            if(current.Length>0&&TextWidth(g,candidate,font)>width){lines.Add(current);current=word;}else current=candidate;
        }
        if(current.Length>0)lines.Add(current);
        return lines.ToArray();
    }
    static int VisibleActionCount(ActionItem[] items,bool expanded) => expanded?items.Length:Math.Min(items.Length,Program.DefaultVisibleActions);
    static bool HasSectionToggle(ActionItem[] items) => items.Length>Program.DefaultVisibleActions;
    int SectionHeight(Graphics g,ActionItem[] items,bool expanded)
    {
        var head=LH(g,normal)+12;
        if(items.Length==0)return head+LH(g,captionFont);
        var visible=VisibleActionCount(items,expanded);
        var cards=0;
        for(var i=0;i<visible;i++)cards+=CardHeight(g,items[i]);
        cards+=Math.Max(0,visible-1)*8;
        if(HasSectionToggle(items))cards+=ToggleButtonGap+ToggleButtonHeight;
        return head+cards;
    }
    int UsageHeight(Graphics g)
    {
        if(usageRows.Count==0)return 0;
        var n=LH(g,normal);var s=LH(g,small);
        var total=n+16;
        for(var i=0;i<usageRows.Count;i++){
            usage.TryGetValue(usageRows[i].Id,out var reading);
            var count=Math.Max(1,reading?.Windows.Length??0);
            total+=count*(s+13)+Math.Max(0,count-1)*12;
            if(i<usageRows.Count-1)total+=18;
        }
        return total;
    }
    // 할 일 영역이 없을 때 위젯의 논리 높이: 제목 줄, 사용량(있으면), 아래 여백.
    int? FitHeight(Graphics g)
    {
        if(TodoShown)return null;
        var top=HeaderBottom(g);
        return usageRows.Count>0?top+30+UsageHeight(g)+28:top+28;
    }
    // 제목 줄의 아래. 설정 오류를 알릴 때는 그 한 줄까지.
    int HeaderBottom(Graphics g)
    {
        var h=LH(g,heading);var bottom=28+Math.Max(h,36);
        return settingsError is not null&&!TodoShown?Math.Max(bottom,28+h+10+LH(g,small)):bottom;
    }
    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);var g=e.Graphics;g.SmoothingMode=SmoothingMode.AntiAlias;
        using var gradient=new LinearGradientBrush(ClientRectangle,backgroundTop,backgroundBottom,LinearGradientMode.Vertical);
        g.FillRectangle(gradient,ClientRectangle);
        clickable.Clear();toggleButtons.Clear();usageTargets.Clear();usageLinks.Clear();usageLabels.Clear();usageGaugeBounds.Clear();drawnSections.Clear();usageWarned.Clear();textOverflow.Clear();renderedCardCount=0;
        var s=LH(g,small);var hHeight=LH(g,heading);
        // 할 일 출처가 없으면 제목 자리에 이름을 쓰고 갱신 줄과 할 일 구역을 그리지 않는다. 사용량 줄이 없으면 사용량 영역도 없다.
        var todo=TodoShown;
        paintedTitle=todo?"오늘의 할 일":"ADE Next";
        Line(g,paintedTitle,heading,foreground,new(28,28,LW-56-138,hHeight));
        monitorButton.Bounds=P(LW-28-130,28+Math.Max(0,(hHeight-36)/2),130,36);
        // 할 일이 없을 때 사용량은 제목 줄 아래부터 그린다. 줄이 많아 작업 영역을 넘으면 아래가 잘리고 제목을 덮지 않는다.
        var usageHeight=UsageHeight(g);
        var usageTop=Math.Max(LHt-28-usageHeight,todo?0:HeaderBottom(g)+30);
        var usageArea=new Rectangle(28,usageRows.Count>0?usageTop:LHt,LW-56,usageHeight);usageBounds=usageRows.Count>0?P(usageArea):Rectangle.Empty;
        reviewTimeBounds=Rectangle.Empty;taskViewport=Rectangle.Empty;scrollTrack=Rectangle.Empty;scrollThumb=Rectangle.Empty;
        paintedReviewText="";taskContentHeight=0;viewHeight=0;
        if(!todo&&settingsError is not null){
            var notice=new Rectangle(28,28+hHeight+10,LW-56,s);reviewTimeBounds=P(notice);
            paintedReviewText="설정을 읽지 못함 · 마우스를 올려 이유 보기";
            Line(g,paintedReviewText,small,attention,notice);
        }
        if(todo){
            var review=new Rectangle(28,28+hHeight+10,LW-56,s);reviewTimeBounds=P(review);
            var reviewed=snapshot is null?"할 일 파일을 읽지 못함":"갱신 "+KoreaTime(snapshotTime);
            if(paused)reviewed+=" · 일시정지";
            if(snapshot is not null&&readError is not null)reviewed+=" · 새 내용을 읽지 못함";
            paintedReviewText=reviewed;
            Line(g,reviewed,small,readError is not null?attention:muted,review);
            var taskTop=review.Bottom+30;
            var view=new Rectangle(28,taskTop,LW-56,Math.Max(1,usageArea.Top-28-taskTop));
            viewHeight=view.Height;taskViewport=P(view);
            var user=snapshot?.UserActions??[];var codex=snapshot?.CodexActions??[];
            taskContentHeight=SectionHeight(g,user,expandUserActions)+(codex.Length>0?24+SectionHeight(g,codex,expandAgentActions):0);
            taskScroll=Math.Clamp(taskScroll,0,Math.Max(0,taskContentHeight-viewHeight));
            var drawing=g.Save();g.SetClip(taskViewport);
            var y=DrawTasks(g,"내가 할 일",user,view.Top-taskScroll,expandUserActions);
            if(codex.Length>0)DrawTasks(g,"에이전트가 이어갈 일",codex,y+24,expandAgentActions);
            if(taskContentHeight>viewHeight){
                var track=new Rectangle(view.Right-5,view.Top,5,view.Height);scrollTrack=P(track);
                var h=Math.Max(28,view.Height*view.Height/taskContentHeight);
                scrollThumb=P(track.Left,track.Top+taskScroll*(track.Height-h)/Math.Max(1,taskContentHeight-view.Height),5,h);
                using var scrollBrush=new SolidBrush(border);g.FillRectangle(scrollBrush,scrollThumb);
            }
            g.Restore(drawing);
        }else taskScroll=0;
        if(usageRows.Count>0)DrawAccounts(g,usageArea);
        if(preview){
            using var image=new Bitmap(monitorButton.Width,monitorButton.Height);
            monitorButton.DrawToBitmap(image,new(0,0,monitorButton.Width,monitorButton.Height));
            g.DrawImageUnscaled(image,monitorButton.Location);
        }
        var changed=paintedHash!=loadedHash||paintedUsageHash!=usageHash||paintedDesignRevision!=designRevision;
        paintedHash=loadedHash;paintedUsageHash=usageHash;
        paintedDesignRevision=designRevision;
        if(pendingHoverSync){
            pendingHoverSync=false;
            if(!preview&&IsHandleCreated&&hoverPoint is { } pt)
                try{BeginInvoke((Action)(()=>{if(!IsDisposed&&hoverPoint is { } cur)MovePointer(cur);}));}catch(InvalidOperationException){}
        }
        if(!preview&&changed)WriteRuntime();
    }
    int DrawTasks(Graphics g,string title,ActionItem[] items,int y,bool expanded)
    {
        drawnSections.Add(title);
        var n=LH(g,normal);var s=LH(g,small);
        var titleStyle=items.Length>0?bold:normal;var titleW=TW(g,title,titleStyle);
        Line(g,title,titleStyle,items.Length>0?secondary:muted,new(28,y,titleW+4,n));
        Line(g,items.Length.ToString(),small,muted,new(28+titleW+12,y+3,30,s));
        y+=n+12;var width=CardWidth;
        if(items.Length==0){Line(g,snapshot is null?"읽은 할 일 없음":"지금 확인할 일 없음",captionFont,muted,new(28,y,width,LH(g,captionFont)));return y+LH(g,captionFont);}
        var th=LH(g,titleFont);
        var visibleCount=VisibleActionCount(items,expanded);
        for(var i=0;i<visibleCount;i++){
            renderedCardCount++;
            var item=items[i];var h=CardHeight(g,item);var r=new Rectangle(28,y,width,h);var drawn=P(r);
            var selected=ReferenceEquals(selectedAction,item);
            var hovered=hoverPoint.HasValue&&taskViewport.Contains(hoverPoint.Value)&&drawn.Contains(hoverPoint.Value);
            FillRounded(g,selected||hovered?cardHover:card,drawn,S(2));
            if(selected)DrawRounded(g,blue,Math.Max(1f,scale),Rectangle.Inflate(drawn,-1,-1),S(2));
            using var stripe=new SolidBrush(selected||hovered?blue:progress);
            g.FillRectangle(stripe,selected?P(r.Left,y+8,3,h-16):P(r.Left,y+14,2,h-28));
            Line(g,$"{i+1:00}",small,secondary,new(44,y+12,22,s));
            var status=item.Status switch {"blocked"=>"막힘","decision"=>"확인 필요","uncertain"=>"검토 필요",_=>"다음 작업"};
            var statusW=TW(g,status,small)+4;
            Line(g,status,small,item.Status is "blocked" or "decision"?attention:muted,new(r.Right-16-statusW,y+12,statusW,s),true);
            Line(g,item.Project,small,secondary,new(70,y+12,Math.Max(20,r.Right-16-statusW-8-70),s));
            var top=y+12+s+8;var innerWidth=width-32;
            var lines=TitleLines(g,item.Action,Measure(titleFont),innerWidth);
            var titleCount=Math.Clamp(lines.Length,1,2);
            for(var line=0;line<titleCount&&line<lines.Length;line++)
                Line(g,lines[line]+(line==1&&lines.Length>2?"…":""),titleFont,foreground,new(44,top+line*(th+2),innerWidth,th));
            var reasonTop=top+titleCount*th+Math.Max(0,titleCount-1)*2+6;
            var reasonLines=TitleLines(g,item.Reason??"",Measure(small),innerWidth);
            var reasonCount=Math.Min(2,reasonLines.Length);
            for(var line=0;line<reasonCount;line++)
                Line(g,reasonLines[line]+(line==1&&reasonLines.Length>2?"…":""),small,muted,new(44,reasonTop+line*(s+2),innerWidth,s));
            var visible=Rectangle.Intersect(drawn,taskViewport);if(visible.Height>0)clickable.Add((visible,title,item));
            y+=h+8;
        }
        y-=8;
        if(HasSectionToggle(items)){
            y+=ToggleButtonGap;
            var hidden=expanded?0:items.Length-visibleCount;
            var label=expanded?"접기":$"더보기 (+{hidden})";
            var btnRect=new Rectangle(28,y,width,ToggleButtonHeight);
            var drawnBtn=P(btnRect);
            var btnHovered=hoverPoint.HasValue&&taskViewport.Contains(hoverPoint.Value)&&drawnBtn.Contains(hoverPoint.Value);
            FillRounded(g,btnHovered?cardHover:placeholder,drawnBtn,S(2));
            CenteredLine(g,label,small,btnHovered?blue:secondary,btnRect);
            var visibleBtn=Rectangle.Intersect(drawnBtn,taskViewport);
            if(visibleBtn.Height>0)toggleButtons.Add((visibleBtn,title,label,hidden));
            y+=ToggleButtonHeight;
        }
        return y;
    }
    void DrawAccounts(Graphics g,Rectangle area)
    {
        var n=LH(g,normal);var s=LH(g,small);var y=area.Top;
        Line(g,"사용량",normal,secondary,new(28,y,220,n));Line(g,"막대는 남은 한도",small,muted,new(LW-188,y+4,160,s),true);
        y+=n+16;
        for(var pi=0;pi<usageRows.Count;pi++){
            var row=usageRows[pi];var provider=row.Id;
            usage.TryGetValue(provider,out var reading);var start=y;
            var stale=reading is null||usageReadErrors.Contains(provider)||reading.Status is "error" or "needs_login"||Usage.Stale(reading,DateTimeOffset.Now);
            // 이름은 막대 앞의 칸에 들어간다. 주소가 있으면 ↗를 붙이고 이름을 누르면 연다.
            var linkBounds=P(28,y,100,n+8);var hovered=row.Link is not null&&hoverPoint.HasValue&&linkBounds.Contains(hoverPoint.Value);
            Line(g,row.Label,normal,hovered?blue:secondary,new(28,y+2,row.Link is null?104:80,n));
            if(row.Link is not null){Line(g,"↗",small,hovered?blue:muted,new(110,y+5,18,s));usageLinks.Add((linkBounds,provider));}
            var labels=new List<string>();var gauges=new List<Rectangle>();
            var windows=reading?.Windows??[];
            if(windows.Length==0){
                var label=usageReadErrors.Contains(provider)?"파일을 읽지 못함":reading?.Status switch{"needs_login"=>"로그인 필요","error"=>"조회 실패",_=>"조회 대기"};
                var warn=reading?.Status is "needs_login" or "error"||usageReadErrors.Contains(provider);
                if(warn)usageWarned.Add(provider);
                labels.Add(label);Line(g,label,small,warn?attention:muted,new(140,y,LW-168,s));
                var gauge=P(140,y+s+8,LW-168,5);gauges.Add(gauge);
                using var track=new SolidBrush(border);g.FillRectangle(track,gauge);
                y+=s+13;
            }else{
                if(stale)usageWarned.Add(provider);
                for(var wi=0;wi<windows.Length;wi++){
                    var window=windows[wi];
                    var label=$"{window.Label} · {100-window.UsedPercent:0.#}% 남음";
                    if(stale)label="이전 · "+label;
                    labels.Add(label);Line(g,label,small,stale?attention:muted,new(140,y,LW-168,s));
                    var gauge=P(140,y+s+8,LW-168,5);gauges.Add(gauge);
                    using var track=new SolidBrush(border);g.FillRectangle(track,gauge);
                    using var fill=new SolidBrush(stale?muted:progress);g.FillRectangle(fill,gauge.X,gauge.Y,(float)(gauge.Width*(100-window.UsedPercent)/100),gauge.Height);
                    y+=s+13;
                    if(wi<windows.Length-1)y+=12;
                }
            }
            usageLabels[provider]=labels;usageGaugeBounds[provider]=gauges;
            usageTargets.Add((P(28,start,LW-56,y-start),provider));
            if(pi<usageRows.Count-1)y+=18;
        }
    }
    static int TextWidth(Graphics g,string text,Font font)=>TextRenderer.MeasureText(g,text,font,new Size(int.MaxValue,int.MaxValue),TextFormatFlags.SingleLine|TextFormatFlags.NoPadding).Width;
    // 미리보기(렌더와 검사)에서는 그린 글자가 칸보다 높거나, 100%에서는 들어가던 글자가 배율 때문에 잘리는 경우를 적어 둔다.
    readonly List<string> textOverflow=[];
    void Line(Graphics g,string text,Font font,Color color,Rectangle logical,bool right=false)
    {
        var rect=P(logical);
        var flags=TextFormatFlags.SingleLine|TextFormatFlags.EndEllipsis|TextFormatFlags.NoPadding|TextFormatFlags.PreserveGraphicsClipping|TextFormatFlags.VerticalCenter|(right?TextFormatFlags.Right:TextFormatFlags.Left);
        if(preview){
            var drawn=TextRenderer.MeasureText(g,text,font,new Size(int.MaxValue,int.MaxValue),TextFormatFlags.SingleLine|TextFormatFlags.NoPadding);
            if(drawn.Height>rect.Height+1)textOverflow.Add($"높이 {drawn.Height}>{rect.Height}: {text}");
            else if(drawn.Width>rect.Width&&TW(g,text,font)<=logical.Width)textOverflow.Add($"폭 {drawn.Width}>{rect.Width}: {text}");
        }
        TextRenderer.DrawText(g,text,font,rect,color,flags);
    }

    void CenteredLine(Graphics g,string text,Font font,Color color,Rectangle logical)
    {
        var rect=P(logical);
        var flags=TextFormatFlags.SingleLine|TextFormatFlags.EndEllipsis|TextFormatFlags.NoPadding|TextFormatFlags.PreserveGraphicsClipping|TextFormatFlags.VerticalCenter|TextFormatFlags.HorizontalCenter;
        if(preview){
            var drawn=TextRenderer.MeasureText(g,text,font,new Size(int.MaxValue,int.MaxValue),TextFormatFlags.SingleLine|TextFormatFlags.NoPadding);
            if(drawn.Height>rect.Height+1)textOverflow.Add($"높이 {drawn.Height}>{rect.Height}: {text}");
            else if(drawn.Width>rect.Width&&TW(g,text,font)<=logical.Width)textOverflow.Add($"폭 {drawn.Width}>{rect.Width}: {text}");
        }
        TextRenderer.DrawText(g,text,font,rect,color,flags);
    }

    internal void TestScroll(int offset){if(!preview)throw new InvalidOperationException();ScrollTasks(offset);}
    internal void TestHover(Point point){if(!preview)throw new InvalidOperationException();MovePointer(point);}
    internal bool TestPointerIsHand(){if(!preview)throw new InvalidOperationException();return Cursor==Cursors.Hand;}
    internal void TestWheel(Point point,int delta){if(!preview)throw new InvalidOperationException();OnMouseWheel(new MouseEventArgs(MouseButtons.None,0,point.X,point.Y,delta));}
    internal void TestClick(Point point){if(!preview)throw new InvalidOperationException();OnMouseClick(new MouseEventArgs(MouseButtons.Left,1,point.X,point.Y,0));}
    internal void TestKeyDown(Keys key){if(!preview)throw new InvalidOperationException();OnKeyDown(new KeyEventArgs(key));}
    internal ActionItem? TestSelectedAction(){if(!preview)throw new InvalidOperationException();return selectedAction;}
}
