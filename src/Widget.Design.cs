using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.Globalization;

namespace AdeBlue;

enum CardKind { Session, ProjectNew, ManualProject, Note }

// WinForms 기본 점선 포커스 사각형이 둥근 오너드로우 버튼 모서리 밖으로 삐져나오는 것을 막는다(자체 둥근 포커스 링 사용).
sealed class FocusCleanButton : Button
{
    protected override bool ShowFocusCues => false;
}

sealed partial class Widget
{
    sealed record SelectedTaskKey(string Section,string? Id,string Project,string Action,string? ThreadId,string? ProjectPath);
    const string DefaultStartButtonTooltip="Pi CLI에 지시하면 프로젝트를 자동으로 연결합니다. Ctrl+Shift+M은 최근 작업 화면을 엽니다.";
    readonly Button monitorButton=new FocusCleanButton();
    readonly Button themeButton=new FocusCleanButton();
    readonly List<(Rectangle Rect,string Provider)> usageLinks=[];
    readonly List<(Rectangle Rect,string Section,string Label,int HiddenCount)> toggleButtons=[];
    readonly Dictionary<string,List<string>> usageLabels=[];
    readonly Dictionary<string,List<Rectangle>> usageGaugeBounds=[];
    readonly List<string> drawnSections=[];
    readonly List<string> drawnCardKinds=[];
    readonly List<string> drawnCardMetas=[];
    readonly List<string> drawnCardTitles=[];
    readonly List<string> drawnCardReasons=[];
    readonly List<(string Kind,Rectangle Box,int Stroke)> drawnIconBoxes=[];
    readonly List<string> usageWarned=[];
    readonly List<string> drawnUsageTexts=[];
    readonly List<string> pairedAgentIds=[];
    readonly Dictionary<(Font Font,int Width,int MaxLines,string Text),string[]> wrapCache=[];
    readonly Dictionary<Font,(float Top,float Bottom,float Center,int CellHeight)> fontInkMetrics=[];
    Color[]? canvasRows;
    Rectangle taskViewport,scrollTrack,scrollThumb;
    Point? hoverPoint;
    ActionItem? selectedAction;
    SelectedTaskKey? selectedTaskKey;
    bool scrollDragging,suppressClick,expandUserActions,expandAgentActions,pendingHoverSync,monitorButtonHovered,themeButtonHovered,drawnFadeTop,drawnFadeBottom;
    int drawnFadeTopPx,drawnFadeBottomPx;
    string? lastNotice,lastTooltipText;
    int tooltipUpdateCount;
    // 라이트·다크 동일 곡률(CardRadius=4, Windows 11 표준 & Cross-Mode Parity), Intra 16px / Inter 32px(2.0x) 게슈탈트 비율.
    const int MarginX=24,HeaderTop=24,CardPadX=15,CardPadTop=12,CardPadBottom=12,CardRadius=4,CardGap=14,SectionGap=32,ScrollThumbWidth=4;
    const int ToggleButtonHeight=34,ToggleButtonGap=12,DockPadTop=44,TaskToDockGap=16,ThemeButtonSize=36,HeaderButtonGap=8;
    const int ReviewTopGap=10,ReviewBottomGap=28,SectionTitleBottomGap=18;
    const int UsageTitleBottomGap=16,UsageBarGap=9,UsageBarHeight=5,UsageWindowGap=16,UsageProviderGap=32;
    // taskScroll, taskContentHeight, viewHeight는 논리 픽셀이다. 사각형 필드(taskViewport 등)는 마우스와 맞추려고 실제 픽셀로 둔다.
    int taskScroll,taskContentHeight,viewHeight,dragY,dragOffset,designRevision,paintedDesignRevision,renderedCardCount;
    string paintedReviewText="",paintedTitle="";

    internal static bool IsManualItem(ActionItem? item)
    {
        if(item is null)return false;
        if(string.Equals(item.Origin,"manual",StringComparison.OrdinalIgnoreCase))return true;
        if(item.Origin is not null)return false;
        return (item.Id?.StartsWith("manual-",StringComparison.OrdinalIgnoreCase)??false)
            || string.Equals(item.Evidence?.Trim(),"Claude 요청함",StringComparison.OrdinalIgnoreCase);
    }
    static bool IsInboxSource(ActionItem item)
        => IsManualItem(item)||(item.Evidence?.Contains("요청함",StringComparison.OrdinalIgnoreCase)??false);
    internal static CardKind KindOf(ActionItem item)
        => !string.IsNullOrWhiteSpace(item.ThreadId) ? CardKind.Session
         : item.ProjectPath is not null ? (IsManualItem(item) ? CardKind.ManualProject : CardKind.ProjectNew)
         : CardKind.Note;
    internal static bool IsActionable(ActionItem? item)
        => item is not null&&(item.ProjectPath is not null||!string.IsNullOrWhiteSpace(item.ThreadId));

    Color BgAtLogicalY(float logicalY)
    {
        var t=Math.Clamp(logicalY/Math.Max(1f,LHt),0f,1f);
        static int Lerp(int a,int b,float f)=>Math.Clamp((int)Math.Round(a+(b-a)*f),0,255);
        return Color.FromArgb(Lerp(backgroundTop.R,backgroundBottom.R,t),Lerp(backgroundTop.G,backgroundBottom.G,t),Lerp(backgroundTop.B,backgroundBottom.B,t));
    }

    void UpdateStartButtonAppearance()
    {
        if(activeLaunchKey is not null){
            monitorButton.Text="여는 중…";
            monitorButton.AccessibleName="Pi 세션을 여는 중입니다";
            tip.SetToolTip(monitorButton,"Pi 세션과 관제 연결을 준비하는 중입니다…");
        }else if(selectedAction is { } item){
            var isSession=KindOf(item)==CardKind.Session;
            monitorButton.Text=isSession?"이어서 시작":"새 콘솔 시작";
            monitorButton.AccessibleName=isSession?$"선택한 Pi 세션 이어가기 ({item.Project})":$"선택한 프로젝트의 새 Pi 콘솔 열기 ({item.Project})";
            tip.SetToolTip(monitorButton,$"{(isSession?"선택한 Pi 세션 이어가기":"새 Pi 콘솔로 작업 시작")} ({item.Project})\n{item.Action}");
        }else{
            monitorButton.Text="작업 시작";
            monitorButton.AccessibleName="Pi와 관제로 작업 시작";
            tip.SetToolTip(monitorButton,DefaultStartButtonTooltip);
        }
        monitorButton.Invalidate();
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
    // 사용자 decision 카드와 동일 threadId를 공유하는 대기 에이전트(status=="next")를 사용자 카드 reason 줄로 인라인 접기한다.
    // blocked 카드는 고유한 막힘 원인(reason) 보존을 위해 접지 않는다.
    (ActionItem[] Users,ActionItem[] Agents,Dictionary<ActionItem,ActionItem> PairedAgents) BuildDisplaySections()
    {
        var users=snapshot?.UserActions??[];
        var rawAgents=snapshot?.CodexActions??[];
        var paired=new Dictionary<ActionItem,ActionItem>(ReferenceEqualityComparer.Instance);
        if(users.Length==0||rawAgents.Length==0)return (users,rawAgents,paired);
        var claimed=new HashSet<int>();
        foreach(var u in users){
            if(!string.Equals(u.Status,"decision",StringComparison.OrdinalIgnoreCase))continue;
            if(string.IsNullOrWhiteSpace(u.ThreadId))continue;
            for(var ai=0;ai<rawAgents.Length;ai++){
                if(claimed.Contains(ai))continue;
                var a=rawAgents[ai];
                if(!string.Equals(a.Status,"next",StringComparison.OrdinalIgnoreCase))continue;
                if(string.Equals(u.ThreadId.Trim(),a.ThreadId?.Trim(),StringComparison.OrdinalIgnoreCase)){
                    paired[u]=a;
                    claimed.Add(ai);
                    break;
                }
            }
        }
        if(claimed.Count==0)return (users,rawAgents,paired);
        var remainingAgents=rawAgents.Where((_,i)=>!claimed.Contains(i)).ToArray();
        return (users,remainingAgents,paired);
    }
    void SyncSelectedTask()
    {
        if(selectedTaskKey is null){selectedAction=null;UpdateStartButtonAppearance();return;}
        var (dispUsers,dispAgents,_)=BuildDisplaySections();
        var items=selectedTaskKey.Section=="내가 할 일"?dispUsers:selectedTaskKey.Section=="에이전트가 이어갈 일"?dispAgents:null;
        if(items is null||items.Length==0){ClearSelectedTask();return;}
        var expanded=selectedTaskKey.Section=="내가 할 일"?expandUserActions:expandAgentActions;
        var visible=items.Take(VisibleActionCount(items,expanded)).ToArray();
        ActionItem? matched=null;
        if(selectedAction is not null&&visible.Any(item=>ReferenceEquals(item,selectedAction)))matched=selectedAction;
        if(matched is null&&selectedTaskKey.Id is { Length:>0 } id&&id.StartsWith("manual-",StringComparison.OrdinalIgnoreCase))
            matched=visible.FirstOrDefault(item=>string.Equals(item.Id,id,StringComparison.OrdinalIgnoreCase));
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

    bool ShowThemeToggle => themeEngine is not null && !themeEngine.IsLegacyV1;
    void UpdateThemeButtonAppearance()
    {
        if(theme is null)return;
        themeButton.Visible=ShowThemeToggle;
        themeButton.AccessibleName=theme.IsDark?"라이트 모드로 전환":"다크 모드로 전환";
        tip.SetToolTip(themeButton,theme.IsDark?"라이트 모드로 전환 (오른쪽 클릭 메뉴에서 시스템 자동 복귀)":"다크 모드로 전환 (오른쪽 클릭 메뉴에서 시스템 자동 복귀)");
        themeButton.Invalidate();
    }

    void InitializeDesign()
    {
        monitorButton.FlatStyle=FlatStyle.Flat;monitorButton.FlatAppearance.BorderSize=0;
        monitorButton.FlatAppearance.MouseOverBackColor=Color.Transparent;monitorButton.FlatAppearance.MouseDownBackColor=Color.Transparent;
        monitorButton.BackColor=backgroundTop;monitorButton.ForeColor=foreground;monitorButton.Font=buttonFont;
        monitorButton.Cursor=Cursors.Hand;monitorButton.TabIndex=0;monitorButton.AccessibleName="Pi와 관제로 작업 시작";
        monitorButton.Text="작업 시작";
        monitorButton.Paint+=PaintStartButton;
        monitorButton.MouseEnter+=(_,_)=>{monitorButtonHovered=true;monitorButton.Invalidate();};
        monitorButton.MouseLeave+=(_,_)=>{monitorButtonHovered=false;monitorButton.Invalidate();};
        monitorButton.GotFocus+=(_,_)=>monitorButton.Invalidate();
        monitorButton.LostFocus+=(_,_)=>monitorButton.Invalidate();
        monitorButton.Click+=(_,_)=>TriggerStartWork(useSelection:true);
        UpdateStartButtonAppearance();
        Controls.Add(monitorButton);

        themeButton.FlatStyle=FlatStyle.Flat;themeButton.FlatAppearance.BorderSize=0;
        themeButton.FlatAppearance.MouseOverBackColor=Color.Transparent;themeButton.FlatAppearance.MouseDownBackColor=Color.Transparent;
        themeButton.BackColor=backgroundTop;themeButton.ForeColor=muted;themeButton.Text="";
        themeButton.Cursor=Cursors.Hand;themeButton.TabIndex=1;
        themeButton.Paint+=PaintThemeButton;
        themeButton.MouseEnter+=(_,_)=>{themeButtonHovered=true;themeButton.Invalidate();};
        themeButton.MouseLeave+=(_,_)=>{themeButtonHovered=false;themeButton.Invalidate();};
        themeButton.GotFocus+=(_,_)=>themeButton.Invalidate();
        themeButton.LostFocus+=(_,_)=>themeButton.Invalidate();
        themeButton.Click+=(_,_)=>ToggleLightDarkTheme();
        UpdateThemeButtonAppearance();
        Controls.Add(themeButton);
        MouseMove+=(_,e)=>MovePointer(e.Location);
        MouseLeave+=(_,_)=>{if(!scrollDragging){hoverPoint=null;lastTooltipText=null;Cursor=Cursors.Default;Invalidate();}};
        MouseWheel+=(_,e)=>{if(taskViewport.Contains(e.Location))ScrollTasks(taskScroll-e.Delta/120*72);};
        MouseDown+=(_,e)=>{
            if(e.Button!=MouseButtons.Left||!scrollTrack.Contains(e.Location))return;
            suppressClick=true;
            if(!scrollThumb.Contains(e.Location))ScrollTasks(taskScroll+(e.Y<scrollThumb.Top?-1:1)*viewHeight);
            else {scrollDragging=true;dragY=e.Y;dragOffset=taskScroll;Capture=true;Invalidate();}
        };
        MouseUp+=(_,_)=>{if(scrollDragging){scrollDragging=false;Capture=false;Invalidate();}};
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
            if(e.KeyCode==Keys.Escape&&place!=WidgetPlace.Desktop){Restore("escape",returnForeground:true);e.Handled=true;e.SuppressKeyPress=true;return;}
            // Enter는 자식 버튼 포커스 여부와 무관하게 ProcessCmdKey에서 먼저 처리한다.
            var next=e.KeyCode switch {Keys.PageDown=>taskScroll+viewHeight,Keys.PageUp=>taskScroll-viewHeight,Keys.Home=>0,Keys.End=>taskContentHeight,_=>taskScroll};
            if(next!=taskScroll){ScrollTasks(next);e.Handled=true;}
        };
    }

    protected override bool ProcessCmdKey(ref Message msg,Keys keyData)
    {
        // 올라간 위젯은 포커스를 가진 창이라 Alt+F4가 막대와 알림 아이콘까지 끝낸다. 되돌리는 것으로 받는다.
        if(keyData==(Keys.Alt|Keys.F4)&&place!=WidgetPlace.Desktop){Restore("alt-f4",returnForeground:true);return true;}
        if(TodoShown&&keyData is Keys.Down or Keys.Up&&MoveTaskSelection(keyData==Keys.Down?1:-1))return true;
        // 테마 버튼에 포커스가 남아 있어도 카드가 선택된 상태면 Enter는 선택 카드 실행으로 라우팅한다.
        if(TodoShown&&keyData==Keys.Enter&&selectedAction is { } item&&!monitorButton.Focused){OpenTaskPiSession(item);return true;}
        // Delete 완료 처리는 위젯에 포커스가 있고 카드가 명시적으로 선택된 상태에서만 발동한다.
        if(TodoShown&&keyData==Keys.Delete&&selectedAction is { } delItem&&selectedTaskKey is { } delKey&&(ContainsFocus||preview)){
            DismissCard(delKey.Section,delItem);
            return true;
        }
        // Ctrl+Z는 헤더 5초 안내가 사라진 뒤에도 세션 Undo 스택이 살아있는 동안 직전 완료 1건을 복원한다.
        if(TodoShown&&keyData==(Keys.Control|Keys.Z)&&(ContainsFocus||preview)&&UndoLastDismiss())return true;
        return base.ProcessCmdKey(ref msg,keyData);
    }

    int HairlinePx => Math.Max(1,(int)MathF.Floor(scale));
    int SelectedStrokePx => Math.Max(2,(int)MathF.Round(1.5f*scale,MidpointRounding.AwayFromZero));

    void RefreshTypographyMetrics()
    {
        wrapCache.Clear();
        fontInkMetrics.Clear();
        foreach(var font in new[]{small,normal,bold,buttonFont}){
            if(font is not null)fontInkMetrics[font]=MeasureFontInk(font);
        }
    }
    // GDI+ FontFamily에는 대문자 높이가 없어 글꼴·배율당 한 번 실제 렌더 잉크 범위를 계측해 캐시한다.
    static (float Top,float Bottom,float Center,int CellHeight) MeasureFontInk(Font font)
    {
        const TextFormatFlags flags=TextFormatFlags.SingleLine|TextFormatFlags.NoPadding|TextFormatFlags.Top|TextFormatFlags.Left;
        Size cell;
        using(var probe=new Bitmap(1,1))using(var pg=Graphics.FromImage(probe))
            cell=TextRenderer.MeasureText(pg,"가나다H",font,new Size(int.MaxValue,int.MaxValue),flags);
        using var bmp=new Bitmap(Math.Max(64,cell.Width+16),Math.Max(32,cell.Height+8),System.Drawing.Imaging.PixelFormat.Format32bppArgb);
        using var g=Graphics.FromImage(bmp);
        g.Clear(Color.White);
        TextRenderer.DrawText(g,"가나다H",font,new Rectangle(0,0,bmp.Width,bmp.Height),Color.Black,Color.White,flags);
        var minY=bmp.Height;var maxY=-1;
        for(var y=0;y<bmp.Height;y++){
            for(var x=0;x<bmp.Width;x++){
                var c=bmp.GetPixel(x,y);
                if(c.R<220||c.G<220||c.B<220){
                    if(y<minY)minY=y;
                    if(y>maxY)maxY=y;
                }
            }
        }
        if(maxY<minY)return (0f,cell.Height-1,cell.Height/2f,cell.Height);
        return (minY,maxY,(minY+maxY)/2f,cell.Height);
    }
    (float Top,float Bottom,float Center,int CellHeight) InkOf(Font font)
        => fontInkMetrics.TryGetValue(font,out var m)?m:(fontInkMetrics[font]=MeasureFontInk(font));
    float OpticalCenterY(Rectangle rectPx,Font font)
    {
        var ink=InkOf(font);
        var cellTop=rectPx.Top+(rectPx.Height-ink.CellHeight)/2;
        return cellTop+ink.Center;
    }
    int OpticalTextTopY(Rectangle rectPx,Font font)
    {
        var ink=InkOf(font);
        return (int)MathF.Round(rectPx.Top+rectPx.Height/2f-ink.Center);
    }
    int BaselineAlignTopY(Rectangle referenceRectPx,Font referenceFont,Font targetFont)
    {
        var refInk=InkOf(referenceFont);
        var tgtInk=InkOf(targetFont);
        var refCellTop=referenceRectPx.Top+(referenceRectPx.Height-refInk.CellHeight)/2;
        var refBottom=refCellTop+refInk.Bottom;
        return (int)MathF.Round(refBottom-tgtInk.Bottom);
    }

    void PaintStartButton(object? sender,PaintEventArgs e)
    {
        var g=e.Graphics;
        g.SmoothingMode=SmoothingMode.AntiAlias;
        var bounds=monitorButton.ClientRectangle;
        if(bounds.Width<=2||bounds.Height<=2)return;
        var topColor=BgAtLogicalY(monitorButton.Top/Math.Max(0.1f,scale));
        var bottomColor=BgAtLogicalY(monitorButton.Bottom/Math.Max(0.1f,scale));
        using(var bgBrush=new LinearGradientBrush(bounds,topColor,bottomColor,LinearGradientMode.Vertical))
            g.FillRectangle(bgBrush,bounds);

        var hasSel=selectedAction is not null;
        var isSession=selectedAction is { } sel&&KindOf(sel)==CardKind.Session;
        var fill=hasSel?accentFill:(monitorButtonHovered?cardHover:controlFill);
        var borderCol=hasSel?accentFill:(monitorButtonHovered?accentFill:controlBorder);
        var ink=hasSel?accentOnFill:controlInk;
        var iconCol=hasSel?accentOnFill:accentInk;
        var radius=S(CardRadius);
        var penW=HairlinePx;
        FillAndStrokeRounded(g,fill,borderCol,penW,bounds,radius);
        if(!hasSel&&theme.CardSpecularSession.A>0)
            FillRule(g,theme.CardSpecularSession,radius,penW,Math.Max(0,bounds.Width-radius*2),1);
        if(monitorButton.Focused){
            var ringInset=penW+Math.Max(2,S(2));
            var ring=new RectangleF(bounds.X+ringInset,bounds.Y+ringInset,MathF.Max(2f,bounds.Width-ringInset*2),MathF.Max(2f,bounds.Height-ringInset*2));
            DrawRounded(g,hasSel?accentOnFill:accentInk,Math.Max(1.5f,1.5f*scale),ring,Math.Max(1,radius-S(1)));
        }

        var iconSize=Math.Max(11,S(12));
        var gap=Math.Max(5,S(6));
        var label=monitorButton.Text;
        var textSize=TextRenderer.MeasureText(g,label,buttonFont,new Size(int.MaxValue,int.MaxValue),TextFormatFlags.SingleLine|TextFormatFlags.NoPadding);
        var totalW=iconSize+gap+textSize.Width;
        var startX=Math.Max(S(8),(bounds.Width-totalW)/2);
        var iconY=MathF.Round((bounds.Height-iconSize)/2f);
        if(hasSel){
            if(isSession)DrawPlayIcon(g,iconCol,startX,iconY,iconSize);
            else DrawPlusGlyph(g,iconCol,startX,iconY,iconSize);
        }else{
            DrawTerminalIcon(g,iconCol,startX,iconY,iconSize);
        }
        var textTop=OpticalTextTopY(bounds,buttonFont);
        var textRect=new Rectangle(startX+iconSize+gap,textTop,Math.Max(10,bounds.Width-(startX+iconSize+gap)-S(4)),Math.Max(textSize.Height,bounds.Height-textTop));
        TextRenderer.DrawText(g,label,buttonFont,textRect,ink,TextFormatFlags.SingleLine|TextFormatFlags.NoPadding|TextFormatFlags.Left|TextFormatFlags.Top);
    }

    // 헤더 우측 Low-Salience Tertiary 고스트 테마 토글(평시 무테, 호버·포커스 시 은은한 면·선 점등, 클릭 1회로 Light ↔ Dark 핫스왑).
    void PaintThemeButton(object? sender,PaintEventArgs e)
    {
        var g=e.Graphics;
        g.SmoothingMode=SmoothingMode.AntiAlias;
        var bounds=themeButton.ClientRectangle;
        if(bounds.Width<=2||bounds.Height<=2)return;
        var topColor=BgAtLogicalY(themeButton.Top/Math.Max(0.1f,scale));
        var bottomColor=BgAtLogicalY(themeButton.Bottom/Math.Max(0.1f,scale));
        using(var bgBrush=new LinearGradientBrush(bounds,topColor,bottomColor,LinearGradientMode.Vertical))
            g.FillRectangle(bgBrush,bounds);

        var radius=S(CardRadius);
        var penW=HairlinePx;
        if(themeButtonHovered||themeButton.Focused)
            FillAndStrokeRounded(g,theme.ButtonThemeHoverFill,themeButton.Focused?accentFill:theme.ButtonThemeBorder,penW,bounds,radius);
        var iconCol=themeButtonHovered||themeButton.Focused?foreground:muted;
        var box=ParityIconBox(13,penW);
        var ix=(bounds.Width-box)/2;
        var iy=(bounds.Height-box)/2;
        if(theme.IsDark)DrawSunIcon(g,iconCol,ix,iy,box,penW);
        else DrawMoonIcon(g,iconCol,ix,iy,box);
    }

    bool MoveTaskSelection(int delta)
    {
        if(snapshot is null)return false;
        var (dispUsers,dispAgents,paired)=BuildDisplaySections();
        var list=new List<(string Section,ActionItem Item,int TopLogical,int BottomLogical)>();
        using var bmp=new Bitmap(1,1);using var g=Graphics.FromImage(bmp);
        var y=0;
        void Collect(string section,ActionItem[] items,bool expanded)
        {
            y+=SectionHeaderHeight(g);
            if(items.Length==0){y+=LH(g,captionFont);return;}
            var visible=VisibleActionCount(items,expanded);
            for(var i=0;i<visible;i++){
                var h=CardHeight(g,items[i],paired.ContainsKey(items[i]));
                if(IsActionable(items[i]))list.Add((section,items[i],y,y+h));
                y+=h+(i<visible-1?CardGap:0);
            }
            if(HasSectionToggle(items))y+=ToggleButtonGap+ToggleButtonHeight;
        }
        Collect("내가 할 일",dispUsers,expandUserActions);
        if(dispAgents.Length>0){y+=SectionGap;Collect("에이전트가 이어갈 일",dispAgents,expandAgentActions);}
        if(list.Count==0)return false;
        var idx=selectedAction is null?-1:list.FindIndex(x=>ReferenceEquals(x.Item,selectedAction));
        var nextIdx=idx<0?(delta>0?0:list.Count-1):Math.Clamp(idx+delta,0,list.Count-1);
        var picked=list[nextIdx];
        SelectTask(picked.Section,picked.Item);
        if(viewHeight>0){
            var fadeMargin=taskContentHeight>viewHeight?Math.Min(42,viewHeight/3):0;
            if(picked.TopLogical<taskScroll+fadeMargin)ScrollTasks(picked.TopLogical-fadeMargin);
            else if(picked.BottomLogical>taskScroll+viewHeight-fadeMargin)ScrollTasks(picked.BottomLogical-viewHeight+fadeMargin);
        }
        return true;
    }

    void HandleLeftClick(Point location)
    {
        ClearStaleFailedFeedbackOnInteraction();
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
        ClearStaleFailedFeedbackOnInteraction();
        if(usageLinks.Any(t=>t.Rect.Contains(location))||toggleButtons.Any(t=>t.Rect.Contains(location)))return;
        var target=clickable.FirstOrDefault(t=>t.Rect.Contains(location));
        if(target.Item is null)return;
        if(!IsActionable(target.Item)){
            const string msg="이 할 일에는 연결된 프로젝트나 Pi 세션이 없습니다.\n오른쪽 클릭: 완료 처리";
            lastNotice=msg;
            if(!preview&&IsHandleCreated){
                var tipPt=new Point(Math.Clamp(location.X,S(MarginX),Width-S(40)),Math.Max(taskViewport.Top,location.Y+S(12)));
                tip.Show(msg,this,tipPt,5000);
            }
            return;
        }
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
                var (dispUsers,_,paired)=BuildDisplaySections();
                using var bitmap=new Bitmap(1,1);using var g=Graphics.FromImage(bitmap);
                var agentTop=SectionHeight(g,dispUsers,expandUserActions,paired)+SectionGap;
                if(taskScroll>agentTop)taskScroll=agentTop;
            }
            SyncSelectedTask();
        }
        designRevision++;
        pendingHoverSync=hoverPoint.HasValue;
        Invalidate();
    }
    void SetTooltip(string? text)
    {
        var next=text??"";
        if(string.Equals(next,lastTooltipText,StringComparison.Ordinal))return;
        lastTooltipText=next;
        tooltipUpdateCount++;
        tip.SetToolTip(this,next);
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
        if(provider is not null){SetTooltip(UsageTooltip(provider));if(link.Provider is null)Cursor=Cursors.Help;return;}
        if(settingsError is not null&&!TodoShown&&reviewTimeBounds.Contains(point)){SetTooltip(settingsError+"\n고친 뒤 위젯을 다시 켭니다.");Cursor=Cursors.Help;return;}
        if(TodoShown&&reviewTimeBounds.Contains(point)&&!string.IsNullOrWhiteSpace(paintedHeartbeatTooltip)){SetTooltip(paintedHeartbeatTooltip);Cursor=Cursors.Help;return;}
        if(toggle.Section is not null){SetTooltip(toggle.HiddenCount>0?$"나머지 할 일 {toggle.HiddenCount}개 펼치기":$"상위 {Program.DefaultVisibleActions}개만 보기");return;}
        if(target.Item is null){SetTooltip("오른쪽 클릭: 메뉴");return;}
        var (_,_,paired)=BuildDisplaySections();
        paired.TryGetValue(target.Item,out var pairedAgent);
        launchStates.TryGetValue(LaunchKeyOf(target.Item),out var launchFb);
        SetTooltip(CardTooltip(target.Item,pairedAgent,launchFb));
    }
    static string CardTooltip(ActionItem item,ActionItem? pairedAgent=null,CardLaunchFeedback? launchFb=null)
    {
        var lines=new List<string?>{item.Project,item.Action,item.Reason};
        if(pairedAgent is not null){
            lines.Add($"→ 이어서 에이전트: {pairedAgent.Action}");
            if(!string.IsNullOrWhiteSpace(pairedAgent.Reason))lines.Add($"  ({pairedAgent.Reason})");
        }
        if(launchFb is { Status: CardLaunchStatus.Failed, Message: { Length:>0 } err })
            lines.Add($"실행 실패: {err}");
        lines.Add(item.Evidence);
        lines.Add(KindOf(item) switch{
            CardKind.Session=>"클릭: 선택 · 더블클릭: Pi 세션 이어가기 · Delete: 완료 · 오른쪽 클릭: 메뉴",
            CardKind.ProjectNew=>"클릭: 선택 · 더블클릭: 이 프로젝트의 새 Pi 콘솔 열기 · Delete: 완료 · 오른쪽 클릭: 메뉴",
            CardKind.ManualProject=>"요청함 할 일 · 더블클릭: 연결된 프로젝트의 새 Pi 콘솔 열기 · Delete: 완료 · 오른쪽 클릭: 메뉴",
            _=>"일반 일정/메모(연결된 프로젝트 없음) · 오른쪽 클릭: 완료 처리(목록에서 숨기기)"
        });
        return string.Join("\n",lines.Where(line=>!string.IsNullOrWhiteSpace(line)));
    }
    void ScrollTasks(int offset)
    {
        var next=Math.Clamp(offset,0,Math.Max(0,taskContentHeight-viewHeight));
        if(next==taskScroll)return;taskScroll=next;designRevision++;Invalidate();
    }
    // 배치는 100% 기준의 논리 픽셀로 계산하고, 그릴 때 사각형마다 P()로 한 번만 키운다.
    const int LW=DesignWidth;
    int LHt => (int)Math.Round(Height/scale);
    Rectangle P(int x,int y,int w,int h) => new(S(x),S(y),S(x+w)-S(x),S(y+h)-S(y));
    Rectangle P(Rectangle r) => P(r.X,r.Y,r.Width,r.Height);
    int ContentWidth => LW-MarginX*2;
    int CardWidth => ContentWidth;
    Font Measure(Font font)
        => ReferenceEquals(font,small)?measureSmall:ReferenceEquals(font,normal)?measureNormal:ReferenceEquals(font,bold)?measureBold:
           ReferenceEquals(font,heading)?measureHeading:ReferenceEquals(font,titleFont)?measureTitle:ReferenceEquals(font,titleRegular)?measureTitleRegular:
           ReferenceEquals(font,buttonFont)?measureButton:ReferenceEquals(font,captionFont)?measureCaption:font;
    int LH(Graphics g,Font font) => LineHeight(g,Measure(font));
    int TW(Graphics g,string text,Font font) => TextWidth(g,text,Measure(font));
    int SectionHeaderHeight(Graphics g) => LH(g,bold)+SectionTitleBottomGap;

    int CardHeight(Graphics g,ActionItem item,bool hasPairedAgent=false)
    {
        var innerWidth=CardWidth-CardPadX*2;
        var tFont=KindOf(item)==CardKind.Note?titleRegular:titleFont;
        var titleCount=Math.Clamp(WrapLines(g,item.Action,Measure(tFont),innerWidth,2).Length,1,2);
        var hasReason=hasPairedAgent||!string.IsNullOrWhiteSpace(item.Reason);
        var s=LH(g,small);var th=LH(g,tFont);
        var height=CardPadTop+s+6+titleCount*th+Math.Max(0,titleCount-1)*2;
        if(hasReason)height+=5+s;
        return height+CardPadBottom;
    }
    string[] WrapLines(Graphics g,string text,Font font,int maxWidth,int maxLines)
    {
        var key=(font,maxWidth,maxLines,text);
        if(wrapCache.TryGetValue(key,out var cached))return cached;
        if(wrapCache.Count>=256)wrapCache.Clear();
        var result=WrapLinesCore(g,text,font,maxWidth,maxLines);
        wrapCache[key]=result;
        return result;
    }
    static bool HasBalancedBrackets(string text)
    {
        var stack=new Stack<char>();
        foreach(var ch in text){
            if(ch is '(' or '[' or '{' or '「' or '『' or '〈')stack.Push(ch);
            else if(ch is ')' or ']' or '}' or '」' or '』' or '〉'){
                if(stack.Count==0)return false;
                var open=stack.Pop();
                if((open=='('&&ch!=')')||(open=='['&&ch!=']')||(open=='{'&&ch!='}')||(open=='「'&&ch!='」')||(open=='『'&&ch!='』')||(open=='〈'&&ch!='〉'))return false;
            }
        }
        return stack.Count==0;
    }
    static string CleanHeadForEllipsis(string head)
    {
        var s=head.TrimEnd();
        while(s.Length>0&&(s[^1] is ',' or '·' or '/' or '-' or '—' or ':' or ';' or '(' or '[' or '{' or '「' or '『' or '〈'))
            s=s[..^1].TrimEnd();
        // 앞머리에 닫히지 않은 여는 괄호가 1개 이상 남았으면 모두 벗겨 안전하게 자른다.
        while(!HasBalancedBrackets(s)){
            var lastOpen=s.LastIndexOfAny(['(','[','{','「','『','〈']);
            if(lastOpen<=0)break;
            var trimmed=s[..lastOpen].TrimEnd(' ',',','·','/','-','—',':',';');
            if(trimmed.Length==0||trimmed.Length==s.Length)break;
            s=trimmed;
        }
        return s;
    }
    // 2줄 이상 제목이 넘칠 때 한국어 SOV 끝 술어(1~2어절)를 보존하는 안전 중간 말줄임.
    // 괄호 짝이 안 맞거나 기호 파편이 남는 꼬리는 버리고 기존 끝 말줄임으로 폴백한다.
    static string? TryMiddleEllipsisLine(Graphics g,string currentLine,string[] allWords,int nextWordIndex,Font font,int finalFitWidth)
    {
        if(allWords.Length<3||nextWordIndex>=allWords.Length)return null;
        var maxTailW=(int)(finalFitWidth*0.45);
        var minHeadW=(int)(finalFitWidth*0.36);
        string? bestTail=null;
        for(var take=1;take<=Math.Min(3,allWords.Length-nextWordIndex);take++){
            var rawTail=string.Join(" ",allWords[^take..]).TrimStart(',','·','/','-','—',':',';',' ');
            if(rawTail.Length==0||!HasBalancedBrackets(rawTail))continue;
            var tw=TextWidth(g,rawTail,font);
            if(tw<=maxTailW){
                bestTail=rawTail;
                // 1어절만으로 4자 이상이면 충분히 의미를 전달하므로 과도하게 길어지기 전에 멈추되, 2어절("결정해 회신", "실기 확인")이 적당히 짧으면 함께 살린다.
                if(take>=2||(take==1&&rawTail.Length>=7))break;
            }else break;
        }
        if(bestTail is null)return null;
        var sep="… "+bestTail;
        var sepW=TextWidth(g,sep,font);
        var headBudget=finalFitWidth-sepW;
        if(headBudget<minHeadW)return null;
        var headBase=FitHeadBeforeSeparator(g,currentLine,font,headBudget);
        var cleanHead=CleanHeadForEllipsis(headBase);
        if(cleanHead.Length==0||TextWidth(g,cleanHead+sep,font)>finalFitWidth)return null;
        return cleanHead+sep;
    }
    static string FitHeadBeforeSeparator(Graphics g,string text,Font font,int budget)
    {
        var trimmed=text.TrimEnd();
        if(trimmed.Length==0)return "";
        if(TextWidth(g,trimmed,font)<=budget)return trimmed;
        var parts=trimmed.Split(' ',StringSplitOptions.RemoveEmptyEntries);
        for(var count=parts.Length-1;count>=1;count--){
            var cand=string.Join(" ",parts.Take(count)).TrimEnd();
            if(TextWidth(g,cand,font)<=budget)return cand;
        }
        var (head,_)=SplitFirstToken(g,trimmed,font,budget);
        return head.TrimEnd();
    }
    static string[] WrapLinesCore(Graphics g,string text,Font font,int maxWidth,int maxLines)
    {
        if(string.IsNullOrWhiteSpace(text)||maxLines<=0)return [];
        var words=text.Split((char[]?)null,StringSplitOptions.RemoveEmptyEntries);
        if(words.Length==0)return [];
        // 배율별 GDI 힌팅 차이를 흡수하도록 논리 폭에서 안전 여유를 두고 줄바꿈한다.
        var nonFinalWidth=Math.Max(20,maxWidth-6);
        var ellipsisW=TextWidth(g,"…",font);
        var finalFitWidth=Math.Max(16,maxWidth-4);
        var finalEllipsisBudget=Math.Max(12,finalFitWidth-ellipsisW);
        var lines=new List<string>(maxLines);
        var wi=0;
        string? pending=null;
        while(lines.Count<maxLines&&(pending is not null||wi<words.Length)){
            var isLast=lines.Count==maxLines-1;
            var limit=isLast?finalFitWidth:nonFinalWidth;
            var cur="";
            while(pending is not null||wi<words.Length){
                var token=pending??words[wi];
                var fromPending=pending is not null;
                var candidate=cur.Length==0?token:cur+" "+token;
                if(TextWidth(g,candidate,font)<=limit){
                    cur=candidate;
                    if(fromPending)pending=null; else wi++;
                    continue;
                }
                if(cur.Length>0){
                    if(!isLast)break;
                    // 2줄 이상 제목에서는 끝 술어를 보존하는 안전 중간 말줄임을 먼저 시도한다.
                    var middle=maxLines>=2?TryMiddleEllipsisLine(g,cur,words,wi,font,finalFitWidth):null;
                    lines.Add(middle??FitWordOrGraphemeWithEllipsis(g,cur,font,finalEllipsisBudget));
                    return lines.ToArray();
                }
                // 단일 어절이 한 줄 폭보다 길면 텍스트 요소(grapheme) 단위로 안전 분할한다.
                var splitBudget=isLast?finalEllipsisBudget:limit;
                var (head,tail)=SplitFirstToken(g,token,font,splitBudget);
                if(isLast){
                    lines.Add(head.TrimEnd()+"…");
                    return lines.ToArray();
                }
                cur=head;
                if(tail.Length>0){pending=tail;if(!fromPending)wi++;}
                else{if(fromPending)pending=null; else wi++;}
                break;
            }
            if(cur.Length>0){
                var hasMore=pending is not null||wi<words.Length;
                if(isLast&&hasMore){
                    var middle=maxLines>=2?TryMiddleEllipsisLine(g,cur,words,wi,font,finalFitWidth):null;
                    lines.Add(middle??FitWordOrGraphemeWithEllipsis(g,cur,font,finalEllipsisBudget));
                }else lines.Add(cur);
            }
        }
        return lines.ToArray();
    }
    static (string Head,string Tail) SplitFirstToken(Graphics g,string token,Font font,int maxWidth)
    {
        var elems=new List<string>();
        var e=StringInfo.GetTextElementEnumerator(token);
        while(e.MoveNext())elems.Add(e.GetTextElement());
        if(elems.Count<=1)return (token,"");
        var lo=1;var hi=elems.Count;var best=1;
        while(lo<=hi){
            var mid=(lo+hi)/2;
            var prefix=string.Concat(elems.Take(mid));
            if(TextWidth(g,prefix,font)<=maxWidth){best=mid;lo=mid+1;}
            else hi=mid-1;
        }
        return (string.Concat(elems.Take(best)),string.Concat(elems.Skip(best)));
    }
    static string FitWordOrGraphemeWithEllipsis(Graphics g,string text,Font font,int budgetWithoutEllipsis)
    {
        var trimmed=text.TrimEnd();
        if(trimmed.Length==0)return "…";
        if(TextWidth(g,trimmed,font)<=budgetWithoutEllipsis)return trimmed+"…";
        // 어절 단위로 먼저 줄이고, 첫 어절 자체가 넘치면 grapheme 단위로 줄인다.
        var parts=trimmed.Split(' ',StringSplitOptions.RemoveEmptyEntries);
        for(var count=parts.Length-1;count>=1;count--){
            var cand=string.Join(" ",parts.Take(count)).TrimEnd();
            if(TextWidth(g,cand,font)<=budgetWithoutEllipsis)return cand+"…";
        }
        var (head,_)=SplitFirstToken(g,trimmed,font,budgetWithoutEllipsis);
        return head.TrimEnd()+"…";
    }
    static string FitLineToActualWidth(Graphics g,string line,Font drawFont,int maxPxWidth)
    {
        if(line.Length==0||TextWidth(g,line,drawFont)<=maxPxWidth)return line;
        var midIdx=line.IndexOf("… ",StringComparison.Ordinal);
        if(midIdx>0){
            var sep=line[midIdx..];
            var sepW=TextWidth(g,sep,drawFont);
            var headBudget=maxPxWidth-sepW;
            if(headBudget>=Math.Max(20,maxPxWidth/4)){
                var shrunk=CleanHeadForEllipsis(FitHeadBeforeSeparator(g,line[..midIdx],drawFont,headBudget));
                if(shrunk.Length>0&&TextWidth(g,shrunk+sep,drawFont)<=maxPxWidth)return shrunk+sep;
            }
            // 중간 말줄임이 물리 폭에 안 맞으면 앞부분만으로 단일 끝 말줄임 처리해 이중 말줄임("A… B…")을 방지한다.
            var headOnly=CleanHeadForEllipsis(line[..midIdx]);
            var ellW2=TextWidth(g,"…",drawFont);
            return FitWordOrGraphemeWithEllipsis(g,headOnly,drawFont,Math.Max(8,maxPxWidth-ellW2));
        }
        var core=line.EndsWith('…')?line[..^1].TrimEnd():line.TrimEnd();
        var ellW=TextWidth(g,"…",drawFont);
        var budget=Math.Max(8,maxPxWidth-ellW);
        return FitWordOrGraphemeWithEllipsis(g,core,drawFont,budget);
    }
    static int VisibleActionCount(ActionItem[] items,bool expanded) => expanded?items.Length:Math.Min(items.Length,Program.DefaultVisibleActions);
    static bool HasSectionToggle(ActionItem[] items) => items.Length>Program.DefaultVisibleActions;
    int SectionHeight(Graphics g,ActionItem[] items,bool expanded,Dictionary<ActionItem,ActionItem>? paired=null)
    {
        var head=SectionHeaderHeight(g);
        if(items.Length==0)return head+LH(g,captionFont);
        var visible=VisibleActionCount(items,expanded);
        var cards=0;
        for(var i=0;i<visible;i++)cards+=CardHeight(g,items[i],paired is not null&&paired.ContainsKey(items[i]));
        cards+=Math.Max(0,visible-1)*CardGap;
        if(HasSectionToggle(items))cards+=ToggleButtonGap+ToggleButtonHeight;
        return head+cards;
    }
    int UsageHeight(Graphics g)
    {
        if(usageRows.Count==0)return 0;
        var s=LH(g,small);
        var rowH=s+UsageBarGap+UsageBarHeight;
        var total=s+UsageTitleBottomGap;
        for(var i=0;i<usageRows.Count;i++){
            usage.TryGetValue(usageRows[i].Id,out var reading);
            var count=Math.Max(1,reading?.Windows.Length??0);
            total+=count*rowH+Math.Max(0,count-1)*UsageWindowGap;
            if(i<usageRows.Count-1)total+=UsageProviderGap;
        }
        return total;
    }
    int? FitHeight(Graphics g)
    {
        if(TodoShown)return null;
        var top=HeaderBottom(g);
        return usageRows.Count>0?top+28+UsageHeight(g)+28:top+28;
    }
    int HeaderBottom(Graphics g)
    {
        var h=LH(g,heading);var bottom=HeaderTop+Math.Max(h,36);
        return settingsError is not null&&!TodoShown?Math.Max(bottom,HeaderTop+h+ReviewTopGap+LH(g,small)):bottom;
    }
    protected override void OnPaint(PaintEventArgs e)
    {
        using var perf=StallProbe.Measure("OnPaint");
        base.OnPaint(e);var g=e.Graphics;g.SmoothingMode=SmoothingMode.AntiAlias;
        using var gradient=new LinearGradientBrush(ClientRectangle,backgroundTop,backgroundBottom,LinearGradientMode.Vertical);
        g.FillRectangle(gradient,ClientRectangle);
        // 바탕화면 우측 끝 도킹 경계선(정수 1px/2px).
        FillRule(g,border,0,0,HairlinePx,Height);

        clickable.Clear();drawnCards.Clear();toggleButtons.Clear();usageTargets.Clear();usageLinks.Clear();usageLabels.Clear();usageGaugeBounds.Clear();
        drawnSections.Clear();drawnCardKinds.Clear();drawnCardMetas.Clear();drawnCardTitles.Clear();drawnCardReasons.Clear();drawnIconBoxes.Clear();usageWarned.Clear();drawnUsageTexts.Clear();pairedAgentIds.Clear();textOverflow.Clear();
        renderedCardCount=0;drawnFadeTop=false;drawnFadeBottom=false;drawnFadeTopPx=0;drawnFadeBottomPx=0;
        paintedHeartbeatState=HeartbeatState.Ok;paintedHeartbeatTooltip=null;

        var s=LH(g,small);var hHeight=LH(g,heading);
        var todo=TodoShown;
        paintedTitle=todo?"오늘의 할 일":"ADE Blue";
        var headerRightReserved=ShowThemeToggle ? 132+HeaderButtonGap+ThemeButtonSize+12 : 132+12;
        Line(g,paintedTitle,heading,foreground,new(MarginX,HeaderTop,ContentWidth-headerRightReserved,hHeight));
        var btnY=HeaderTop+Math.Max(0,(hHeight-36)/2);
        monitorButton.Bounds=P(LW-MarginX-132,btnY,132,36);
        if(ShowThemeToggle)
            themeButton.Bounds=P(LW-MarginX-132-HeaderButtonGap-ThemeButtonSize,btnY,ThemeButtonSize,ThemeButtonSize);
        else
            themeButton.Bounds=Rectangle.Empty;

        var usageHeight=UsageHeight(g);
        var usageTop=Math.Max(LHt-28-usageHeight,todo?0:HeaderBottom(g)+28);
        var usageArea=new Rectangle(MarginX,usageRows.Count>0?usageTop:LHt,ContentWidth,usageHeight);
        usageBounds=usageRows.Count>0?P(usageArea):Rectangle.Empty;
        reviewTimeBounds=Rectangle.Empty;taskViewport=Rectangle.Empty;scrollTrack=Rectangle.Empty;scrollThumb=Rectangle.Empty;
        paintedReviewText="";taskContentHeight=0;viewHeight=0;

        // Unified Canvas: 사용량 영역도 단일 캔버스 배경을 공유한다(별도 도크 배경·가로선 없음).

        if(!todo&&settingsError is not null){
            var notice=new Rectangle(MarginX,HeaderTop+hHeight+ReviewTopGap,ContentWidth,s);reviewTimeBounds=P(notice);
            paintedReviewText="설정을 읽지 못함 · 마우스를 올려 이유 보기";
            Line(g,paintedReviewText,small,attention,notice);
        }
        if(todo){
            var reviewY=HeaderTop+hHeight+ReviewTopGap;
            var review=new Rectangle(MarginX,reviewY,ContentWidth,s);reviewTimeBounds=P(review);
            var (hbState,hbText,hbTip)=EvaluateHeartbeat(paused,snapshot,readError,snapshotTime,todoRefreshStatus,DateTimeOffset.Now,preview?null:widgetActiveSince);
            paintedHeartbeatState=hbState;
            paintedHeartbeatTooltip=hbTip;
            paintedReviewText=transientHeaderNotice??hbText;
            var dotR=Math.Max(3f,3f*scale);
            var dotX=S(MarginX);
            var dotCenterY=OpticalCenterY(P(review),small);
            var dotY=MathF.Round(dotCenterY-dotR);
            if(hbState==HeartbeatState.Paused){
                // 일시정지는 지연 상태(빈 고리)와 형태가 겹치지 않게 정수 스냅 세로 막대 2개(||)로 그린다.
                var barW=Math.Max(1,HairlinePx);
                var barH=Math.Max(6,S(7));
                var barGap=Math.Max(2,S(2));
                var barY=(int)MathF.Round(dotCenterY-barH/2f);
                FillRule(g,muted,dotX,barY,barW,barH);
                FillRule(g,muted,dotX+barW+barGap,barY,barW,barH);
            }else if(hbState==HeartbeatState.Delayed){
                using var dotPen=new Pen(muted,Math.Max(1.2f,1.2f*scale));g.DrawEllipse(dotPen,dotX,dotY,dotR*2,dotR*2);
            }else{
                using var dotBrush=new SolidBrush(hbState==HeartbeatState.Error?attention:progress);
                g.FillEllipse(dotBrush,dotX,dotY,dotR*2,dotR*2);
            }
            var reviewColor=transientHeaderNotice is not null?accentInk:(hbState==HeartbeatState.Error?attention:muted);
            Line(g,paintedReviewText,small,reviewColor,new(MarginX+12,reviewY,ContentWidth-12,s));

            // headerDivider 제거(Redundant Rule Stacking 해소) → 갱신 시각 아래 28px 여백 후 첫 섹션 시작.
            var taskTop=review.Bottom+ReviewBottomGap;
            var taskBottom=usageRows.Count>0?usageArea.Top-DockPadTop:LHt-28;
            var view=new Rectangle(MarginX,taskTop,ContentWidth,Math.Max(1,taskBottom-taskTop));
            viewHeight=view.Height;taskViewport=P(view);
            var (user,codex,paired)=BuildDisplaySections();
            foreach(var pa in paired.Values)if(!string.IsNullOrWhiteSpace(pa.Id))pairedAgentIds.Add(pa.Id);
            var rawContentHeight=SectionHeight(g,user,expandUserActions,paired)+(codex.Length>0?SectionGap+SectionHeight(g,codex,expandAgentActions):0);
            taskContentHeight=(usageRows.Count>0&&rawContentHeight>viewHeight)?rawContentHeight+TaskToDockGap:rawContentHeight;
            taskScroll=Math.Clamp(taskScroll,0,Math.Max(0,taskContentHeight-viewHeight));
            var topFadeLogical=0;var bottomFadeLogical=0;
            if(taskContentHeight>viewHeight){
                var maxScroll=taskContentHeight-viewHeight;
                if(taskScroll>0)topFadeLogical=Math.Min(32,Math.Min(view.Height/3,Math.Max(12,taskScroll)));
                if(taskScroll<maxScroll){
                    var targetFade=Math.Clamp((int)Math.Round(view.Height*0.12),28,42);
                    bottomFadeLogical=Math.Min(targetFade,Math.Min(view.Height/3,Math.Max(12,maxScroll-taskScroll)));
                }
            }
            var topFadeRect=topFadeLogical>0?P(view.Left,view.Top,view.Width,topFadeLogical):Rectangle.Empty;
            var bottomFadeRect=bottomFadeLogical>0?P(view.Left,view.Bottom-bottomFadeLogical,view.Width,bottomFadeLogical):Rectangle.Empty;
            var hitTop=taskViewport.Top+topFadeRect.Height/2;
            var hitBottom=taskViewport.Bottom-bottomFadeRect.Height/2;
            var interactiveViewport=new Rectangle(taskViewport.Left,hitTop,taskViewport.Width,Math.Max(0,hitBottom-hitTop));

            var drawing=g.Save();g.SetClip(taskViewport);
            var y=DrawTasks(g,"내가 할 일",user,view.Top-taskScroll,expandUserActions,interactiveViewport,paired);
            if(codex.Length>0)DrawTasks(g,"에이전트가 이어갈 일",codex,y+SectionGap,expandAgentActions,interactiveViewport);
            if(topFadeRect.Height>0){drawnFadeTop=true;drawnFadeTopPx=topFadeRect.Height;DrawSmoothstepScrim(g,topFadeRect,fromTop:true);}
            if(bottomFadeRect.Height>0){drawnFadeBottom=true;drawnFadeBottomPx=bottomFadeRect.Height;DrawSmoothstepScrim(g,bottomFadeRect,fromTop:false);}
            g.Restore(drawing);
            if(taskContentHeight>viewHeight){
                var trackX=LW-MarginX;
                var thumbX=trackX+(MarginX-ScrollThumbWidth)/2;
                var track=new Rectangle(trackX,view.Top,MarginX,view.Height);scrollTrack=P(track);
                var h=Math.Max(32,view.Height*view.Height/taskContentHeight);
                var usableH=Math.Max(1,view.Height-2);
                h=Math.Min(h,usableH);
                var thumbLogicalY=view.Top+1+taskScroll*(usableH-h)/Math.Max(1,taskContentHeight-viewHeight);
                scrollThumb=P(thumbX,thumbLogicalY,ScrollThumbWidth,h);
                // 평시 Low-salience Ambient Chrome → 뷰포트 호버 시 WCAG 3:1 기준색 → 트랙 호버/드래그 시 강조색.
                var trackActive=scrollDragging||(hoverPoint.HasValue&&scrollTrack.Contains(hoverPoint.Value));
                var viewportHovered=hoverPoint.HasValue&&taskViewport.Contains(hoverPoint.Value);
                var thumbColor=trackActive?accentFill:viewportHovered?scrollThumbColor:scrollThumbAmbient;
                var thumbClip=g.Save();
                g.SetClip(new Rectangle(0,taskViewport.Top,Width,taskViewport.Height));
                FillRounded(g,thumbColor,scrollThumb,Math.Max(1,S(2)));
                g.Restore(thumbClip);
            }
        }else taskScroll=0;
        if(usageRows.Count>0)DrawAccounts(g,usageArea);
        if(preview){
            using var image=new Bitmap(monitorButton.Width,monitorButton.Height);
            monitorButton.DrawToBitmap(image,new(0,0,monitorButton.Width,monitorButton.Height));
            g.DrawImageUnscaled(image,monitorButton.Location);
            if(ShowThemeToggle&&themeButton.Width>0&&themeButton.Height>0){
                using var tImg=new Bitmap(themeButton.Width,themeButton.Height);
                themeButton.DrawToBitmap(tImg,new(0,0,themeButton.Width,themeButton.Height));
                g.DrawImageUnscaled(tImg,themeButton.Location);
            }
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

    // 실제 캔버스 세로 그라데이션의 행별 RGB를 1회 캐시해 스크림 종단 RGB 오차를 0으로 고정한다.
    Color[] EnsureCanvasRows()
    {
        var h=Math.Max(1,Height);
        if(canvasRows is { Length: var len }&&len==h)return canvasRows;
        var rows=new Color[h];
        using var col=new Bitmap(1,h);
        using(var cg=Graphics.FromImage(col))
        using(var gb=new LinearGradientBrush(new Rectangle(0,0,1,h),backgroundTop,backgroundBottom,LinearGradientMode.Vertical))
            cg.FillRectangle(gb,0,0,1,h);
        for(var y=0;y<h;y++)rows[y]=col.GetPixel(0,y);
        canvasRows=rows;
        return rows;
    }
    void DrawSmoothstepScrim(Graphics g,Rectangle fadeRect,bool fromTop)
    {
        if(fadeRect.Width<=0||fadeRect.Height<=0)return;
        var rows=EnsureCanvasRows();
        var prevSmooth=g.SmoothingMode;var prevOffset=g.PixelOffsetMode;
        g.SmoothingMode=SmoothingMode.None;g.PixelOffsetMode=PixelOffsetMode.Default;
        try{
            var h=fadeRect.Height;
            using var brush=new SolidBrush(Color.Transparent);
            for(var i=0;i<h;i++){
                var y=fadeRect.Top+i;
                if(y<0||y>=rows.Length)continue;
                var u=fromTop ? 1f-(i+0.5f)/h : (i+0.5f)/h;
                var eased=u*u*(3f-2f*u);
                var alpha=(fromTop&&i==0)||(!fromTop&&i==h-1) ? 255 : Math.Clamp((int)Math.Round(255f*eased),0,255);
                brush.Color=Color.FromArgb(alpha,rows[y]);
                g.FillRectangle(brush,fadeRect.Left,y,fadeRect.Width,1);
            }
        }finally{g.SmoothingMode=prevSmooth;g.PixelOffsetMode=prevOffset;}
    }

    static string KoreaClock(DateTimeOffset time)
    {
        var korea=TimeZoneInfo.ConvertTime(time,TimeZoneInfo.FindSystemTimeZoneById("Korea Standard Time"));
        return korea.ToString("HH:mm",CultureInfo.InvariantCulture);
    }
    // Cold-Boot Graceful Degradation: todo-refresh-status.json 미생성(최초 기동·수동 파일) 또는 부팅·절전 복귀 직후에는 거짓 '갱신 실패' 오경보를 띄우지 않는다.
    internal static (HeartbeatState State,string Text,string? Tooltip) EvaluateHeartbeat(
        bool paused,Snapshot? snapshot,string? readError,DateTimeOffset snapshotTime,TodoRefreshStatus? status,DateTimeOffset now,DateTimeOffset? activeSince=null)
    {
        if(snapshot is null)return (HeartbeatState.Error,"할 일 파일을 읽지 못함",readError??"할 일 파일을 읽을 수 없습니다.");
        var baseText="갱신 "+KoreaTime(snapshotTime);
        if(paused)return (HeartbeatState.Paused,baseText+" · 일시정지","자동 할 일 갱신이 일시정지되어 있습니다.");
        if(readError is not null)return (HeartbeatState.Error,baseText+" · 새 내용을 읽지 못함",readError);
        if(status is null)return (HeartbeatState.Ok,baseText,null);

        var intervalMin=Math.Clamp(status.IntervalMinutes??30,10,180);
        var delayThresh=TimeSpan.FromMinutes(Math.Max(45,intervalMin*1.5));
        var failThresh=TimeSpan.FromMinutes(Math.Max(120,intervalMin*4));
        if(status.Status is "source_error" or "error" or "skipped"){
            var reason=string.IsNullOrWhiteSpace(status.Reason)?"최근 자동 갱신에 실패했습니다.":status.Reason;
            return (HeartbeatState.Error,baseText+" · 갱신 실패",reason);
        }
        if(status.Status=="backoff"){
            var reason=string.IsNullOrWhiteSpace(status.Reason)?"직전 갱신 실패 후 재시도를 기다리고 있습니다.":status.Reason;
            return (HeartbeatState.Delayed,baseText+" · 재시도 대기",reason);
        }
        if(status.CheckedAt is { } checkedAt){
            // 부팅·절전 복귀 직후 어젯밤 checkedAt으로 인한 아침 거짓 실패 경보를 막기 위해 최근 활성 시각으로 경과 기준을 보정한다.
            var effectiveRef=activeSince is { } wake&&wake>checkedAt?wake:checkedAt;
            var age=now-effectiveRef;
            if(age>failThresh)return (HeartbeatState.Error,baseText+" · 갱신 실패",$"마지막 확인({KoreaTime(checkedAt)}) 후 {(int)(now-checkedAt).TotalMinutes}분 경과");
            if(age>delayThresh)return (HeartbeatState.Delayed,baseText+" · 확인 지연",$"마지막 확인({KoreaTime(checkedAt)}) 후 {(int)(now-checkedAt).TotalMinutes}분 경과");
            if(checkedAt-snapshotTime>=TimeSpan.FromMinutes(10))
                return (HeartbeatState.Ok,$"{baseText} · {KoreaClock(checkedAt)} 확인",$"최근 확인 {KoreaTime(checkedAt)} (변화 없음)");
        }
        return (HeartbeatState.Ok,baseText,null);
    }

    int DrawTasks(Graphics g,string title,ActionItem[] items,int y,bool expanded,Rectangle interactiveViewport,Dictionary<ActionItem,ActionItem>? pairedAgents=null)
    {
        drawnSections.Add(title);
        var b=LH(g,bold);var s=LH(g,small);
        var headRectPx=P(MarginX,y,ContentWidth,b);
        var titleRawPx=TextWidth(g,title,bold);
        DrawLinePx(g,title,bold,items.Length>0?secondary:muted,new(headRectPx.Left,headRectPx.Top,titleRawPx+S(2),headRectPx.Height),right:false,allowEllipsis:false);
        var countText=items.Length.ToString();
        var countRawPx=TextWidth(g,countText,small);
        var countGapPx=Math.Max(6,S(8));
        var countX=headRectPx.Left+titleRawPx+countGapPx;
        var countTopY=BaselineAlignTopY(headRectPx,bold,small);
        TextRenderer.DrawText(g,countText,small,new Rectangle(countX,countTopY,countRawPx+S(2),InkOf(small).CellHeight),muted,TextFormatFlags.SingleLine|TextFormatFlags.NoPadding|TextFormatFlags.PreserveGraphicsClipping|TextFormatFlags.Left|TextFormatFlags.Top);
        var ruleStartPx=countX+countRawPx+Math.Max(8,S(10));
        var ruleEndPx=headRectPx.Right;
        if(ruleStartPx<ruleEndPx-S(12)){
            var ruleY=(int)MathF.Round(OpticalCenterY(headRectPx,bold));
            FillRule(g,border,ruleStartPx,ruleY,ruleEndPx-ruleStartPx,HairlinePx);
        }
        y+=SectionHeaderHeight(g);
        var width=CardWidth;
        if(items.Length==0){
            Line(g,snapshot is null?"읽은 할 일 없음":"지금 확인할 일 없음",captionFont,muted,new(MarginX,y,width,LH(g,captionFont)));
            return y+LH(g,captionFont);
        }
        var visibleCount=VisibleActionCount(items,expanded);
        for(var i=0;i<visibleCount;i++){
            renderedCardCount++;
            var item=items[i];
            ActionItem? pairedAgent=null;
            pairedAgents?.TryGetValue(item,out pairedAgent);
            launchStates.TryGetValue(LaunchKeyOf(item),out var launchFb);
            var isLaunching=launchFb is { Status: CardLaunchStatus.Launching };
            var kind=KindOf(item);
            var actionable=kind!=CardKind.Note;
            var h=CardHeight(g,item,pairedAgent is not null);
            var r=new Rectangle(MarginX,y,width,h);
            var drawn=P(r);
            var selected=actionable&&ReferenceEquals(selectedAction,item);
            var hovered=actionable&&hoverPoint.HasValue&&interactiveViewport.Contains(hoverPoint.Value)&&drawn.Contains(hoverPoint.Value);

            var fill=kind switch{
                CardKind.Session=>selected||hovered?cardHover:card,
                CardKind.ProjectNew=>selected||hovered?cardHover:cardProject,
                CardKind.ManualProject=>selected||hovered?manualCardHover:manualCard,
                _=>manualCard
            };
            var borderCol=selected?accentFill:kind switch{
                CardKind.Session=>hovered?outline:border,
                CardKind.ProjectNew=>hovered?outline:border,
                CardKind.ManualProject=>hovered?manualAccent:manualBorder,
                _=>manualBorder
            };
            var penW=selected?SelectedStrokePx:HairlinePx;
            var rad=S(CardRadius);
            var edgeFreeIdle=theme.EdgeFreeDarkCards&&!selected&&!hovered&&(kind is CardKind.Session or CardKind.ProjectNew);
            if(edgeFreeIdle){
                // B-v3b Swiss Instrument: 평시 4면 박스 스트로크 제거 → 순수 ΔL 면 + 상단 1px 루미너스 키라인(실행 중에는 accent.fill 점등).
                FillRounded(g,fill,drawn,rad);
                var rim=isLaunching?accentFill:(kind==CardKind.Session?theme.CardSpecularSession:theme.CardSpecularProject);
                if(rim.A>0)FillRule(g,rim,drawn.Left+rad,drawn.Top,Math.Max(0,drawn.Width-rad*2),HairlinePx);
            }else{
                // 호버(1px)·선택(2px) 시 동일 외곽선(drawn) 안쪽 Strict Inset으로 치환해 카드 크기 팽창과 이중선 방지.
                FillAndStrokeRounded(g,fill,borderCol,penW,drawn,rad);
                if(isLaunching){
                    FillRule(g,accentFill,drawn.Left+rad,drawn.Top,Math.Max(0,drawn.Width-rad*2),HairlinePx);
                }else if(!selected&&!hovered&&(kind is CardKind.Session or CardKind.ProjectNew)){
                    var rim=kind==CardKind.Session?theme.CardSpecularSession:theme.CardSpecularProject;
                    if(rim.A>0)FillRule(g,rim,drawn.Left+rad,drawn.Top+penW,Math.Max(0,drawn.Width-rad*2),HairlinePx);
                }
            }
            // B-v3 Light: 실선 AI 카드 하단 2px Ambient Contact Shadow(저알파 토큰 기반, HairlinePx 배율 동기화).
            if(theme.HasContactShadow&&(kind is CardKind.Session or CardKind.ProjectNew)){
                var sx0=drawn.Left+rad;var sx1=drawn.Right-rad;
                var shH=HairlinePx;
                if(sx1>sx0+4){
                    FillRule(g,theme.CardShadowPrimary,sx0+1,drawn.Bottom,sx1-sx0-2,shH);
                    if(theme.CardShadowSecondary.A>0)FillRule(g,theme.CardShadowSecondary,sx0+3,drawn.Bottom+shH,sx1-sx0-6,shH);
                }
            }

            // 상단 메타 행: 홀/짝 패리티를 맞춘 좌측 벡터 아이콘 패밀리 + 프로젝트명, 우측 예외 상태 또는 유형/동작 안내.
            var innerX=MarginX+CardPadX;
            var innerWidth=width-CardPadX*2;
            var metaY=y+CardPadTop;
            var iconStroke=HairlinePx;
            var iconBox=ParityIconBox(11,iconStroke);
            var metaRectPx=P(innerX,metaY,innerWidth,s);
            var iconX=S(innerX);
            var iconY=(int)MathF.Round(OpticalCenterY(metaRectPx,small)-iconBox/2f);
            if(preview)drawnIconBoxes.Add((kind.ToString(),new Rectangle(iconX,iconY,iconBox,iconBox),iconStroke));
            switch(kind){
                case CardKind.Session:
                    DrawTerminalIcon(g,accentInk,iconX,iconY,iconBox);
                    break;
                case CardKind.ProjectNew:
                    DrawNewConsoleIcon(g,selected||hovered?accentInk:secondary,iconX,iconY,iconBox,iconStroke);
                    break;
                case CardKind.ManualProject:
                    DrawInboxIcon(g,selected||hovered?accentInk:manualAccent,iconX,iconY,iconBox,iconStroke);
                    break;
                default:
                    if(IsInboxSource(item))DrawInboxIcon(g,manualAccent,iconX,iconY,iconBox,iconStroke);
                    else DrawCalendarIcon(g,manualAccent,iconX,iconY,iconBox,iconStroke);
                    break;
            }

            var hasAlertStatus=item.Status is "blocked" or "decision" or "uncertain";
            string rightLabel="";
            Color rightColor=muted;
            var rightArrow=false;
            var rightAlertIcon=false;
            if(launchFb is not null){
                rightLabel=launchFb.Status switch{
                    CardLaunchStatus.Launching=>"여는 중…",
                    CardLaunchStatus.Opened=>"열림",
                    _=>"열지 못함"
                };
                rightColor=launchFb.Status switch{
                    CardLaunchStatus.Launching=>muted,
                    CardLaunchStatus.Opened=>accentInk,
                    _=>attention
                };
            }else if(hasAlertStatus){
                var baseAlert=item.Status switch{"blocked"=>"막힘","decision"=>"확인 필요",_=>"검토 필요"};
                if((selected||hovered)&&actionable&&item.Status is "blocked" or "decision"){
                    var actionWord=kind==CardKind.Session?"이어가기":"새 콘솔";
                    rightLabel=$"{baseAlert} · {actionWord}";
                    rightArrow=true;
                }else{
                    rightLabel=baseAlert;
                }
                rightColor=item.Status is "blocked" or "decision"?attention:secondary;
                rightAlertIcon=item.Status is "blocked" or "decision";
            }else if(kind==CardKind.Session){
                if(selected||hovered){rightLabel="이어가기";rightColor=accentInk;rightArrow=true;}
            }else if(kind==CardKind.ProjectNew){
                rightLabel="새 콘솔";rightColor=selected||hovered?accentInk:muted;rightArrow=selected||hovered;
            }else if(kind==CardKind.ManualProject){
                if(selected||hovered){rightLabel="새 콘솔";rightColor=accentInk;rightArrow=true;}
                else{rightLabel="요청함 · 새 콘솔";rightColor=manualMuted;}
            }else{
                rightLabel=IsInboxSource(item)?"요청함":(title=="에이전트가 이어갈 일"?"메모":"일정");
                rightColor=manualMuted;
            }

            var rightReservedPx=0;
            if(rightLabel.Length>0){
                var labelRawPx=TextWidth(g,rightLabel,small);
                var iconGapPx=Math.Max(4,S(5));
                var arrowPx=Math.Max(8,S(9));
                var sIconPx=Math.Max(9,S(10));
                var rightEndPx=metaRectPx.Right;
                var textRightEdgePx=rightEndPx;
                if(rightArrow){
                    var ax=(float)(rightEndPx-arrowPx);
                    var ay=MathF.Round(OpticalCenterY(metaRectPx,small)-arrowPx/2f);
                    DrawExternalArrowIcon(g,rightColor,ax,ay,arrowPx);
                    textRightEdgePx=rightEndPx-arrowPx-iconGapPx;
                }
                var labelLeftPx=textRightEdgePx-labelRawPx;
                DrawLinePx(g,rightLabel,small,rightColor,new(labelLeftPx-S(2),metaRectPx.Top,labelRawPx+S(2),metaRectPx.Height),right:true,allowEllipsis:false);
                var leftEdgePx=labelLeftPx;
                if(rightAlertIcon){
                    var sx=(float)(labelLeftPx-iconGapPx-sIconPx);
                    var sy=MathF.Round(OpticalCenterY(metaRectPx,small)-sIconPx/2f);
                    if(item.Status=="blocked")DrawBlockedIcon(g,rightColor,sx,sy,sIconPx);
                    else DrawDecisionIcon(g,rightColor,sx,sy,sIconPx);
                    leftEdgePx=(int)MathF.Floor(sx);
                }
                rightReservedPx=Math.Max(0,rightEndPx-leftEdgePx+S(8));
            }

            var projX=innerX+18;
            var projLeftPx=S(projX);
            var projWidthPx=Math.Max(S(20),metaRectPx.Right-rightReservedPx-projLeftPx);
            var projLogicalW=(int)MathF.Floor(projWidthPx/Math.Max(0.1f,scale));
            var projColor=kind switch{
                CardKind.Session or CardKind.ProjectNew=>secondary,
                CardKind.ManualProject=>manualSecondary,
                _=>manualMuted
            };
            DrawLinePx(g,item.Project,small,projColor,new(projLeftPx,metaRectPx.Top,projWidthPx,metaRectPx.Height),right:false,allowEllipsis:true,logicalWidth:projLogicalW);

            var tFont=kind==CardKind.Note?titleRegular:titleFont;
            var th=LH(g,tFont);
            var titleTop=metaY+s+6;
            var lines=WrapLines(g,item.Action,Measure(tFont),innerWidth,2);
            var titleCount=Math.Clamp(lines.Length,1,2);
            var titleCol=kind==CardKind.Note?manualSecondary:foreground;
            var renderedTitleLines=new List<string>(titleCount);
            for(var line=0;line<titleCount&&line<lines.Length;line++){
                var lineRectPx=P(innerX,titleTop+line*(th+2),innerWidth,th);
                var isLastLine=line==titleCount-1;
                var fitted=isLastLine?FitLineToActualWidth(g,lines[line],tFont,lineRectPx.Width):lines[line];
                renderedTitleLines.Add(fitted);
                DrawLinePx(g,fitted,tFont,titleCol,lineRectPx,right:false,allowEllipsis:false);
            }

            var renderedReason="";
            var reasonSource=pairedAgent is not null?$"→ 이어서 에이전트 · {pairedAgent.Action}":item.Reason;
            if(!string.IsNullOrWhiteSpace(reasonSource)){
                var reasonTop=titleTop+titleCount*th+Math.Max(0,titleCount-1)*2+5;
                var reasonCol=kind is CardKind.ManualProject or CardKind.Note?manualMuted:muted;
                var reasonRectPx=P(innerX,reasonTop,innerWidth,s);
                var wrappedReason=WrapLines(g,reasonSource,Measure(small),innerWidth,1);
                renderedReason=wrappedReason.Length>0?FitLineToActualWidth(g,wrappedReason[0],small,reasonRectPx.Width):"";
                if(renderedReason.Length>0)DrawLinePx(g,renderedReason,small,reasonCol,reasonRectPx,right:false,allowEllipsis:false);
            }

            var visible=Rectangle.Intersect(drawn,taskViewport);
            if(visible.Height>0){
                drawnCards.Add(visible);
                drawnCardKinds.Add(kind.ToString());
                drawnCardMetas.Add(rightLabel.Length>0?$"{item.Project} | {rightLabel}":item.Project);
                drawnCardTitles.Add(string.Join("\n",renderedTitleLines));
                drawnCardReasons.Add(renderedReason);
                var hitVisible=Rectangle.Intersect(drawn,interactiveViewport);
                if(hitVisible.Height>0)clickable.Add((hitVisible,title,item));
            }
            y+=h+CardGap;
        }
        y-=CardGap;
        if(HasSectionToggle(items)){
            y+=ToggleButtonGap;
            var hidden=expanded?0:items.Length-visibleCount;
            var label=expanded?"접기":$"더보기 (+{hidden})";
            var btnRect=new Rectangle(MarginX,y,width,ToggleButtonHeight);
            var drawnBtn=P(btnRect);
            var btnHovered=hoverPoint.HasValue&&interactiveViewport.Contains(hoverPoint.Value)&&drawnBtn.Contains(hoverPoint.Value);
            var btnRad=S(CardRadius);
            FillAndStrokeRounded(g,btnHovered?cardHover:placeholder,btnHovered?outline:border,HairlinePx,drawnBtn,btnRad);
            var labelRawPx=TextWidth(g,label,small);
            var chevPx=Math.Max(8,S(9));
            var gapPx=Math.Max(5,S(6));
            var totalPx=labelRawPx+gapPx+chevPx;
            var startPx=drawnBtn.Left+(drawnBtn.Width-totalPx)/2;
            var btnColor=btnHovered?accentInk:secondary;
            var textTopPx=OpticalTextTopY(drawnBtn,small);
            TextRenderer.DrawText(g,label,small,new Rectangle(startPx,textTopPx,labelRawPx+S(2),InkOf(small).CellHeight),btnColor,TextFormatFlags.SingleLine|TextFormatFlags.NoPadding|TextFormatFlags.PreserveGraphicsClipping|TextFormatFlags.Left|TextFormatFlags.Top);
            var chevY=MathF.Round(drawnBtn.Top+(drawnBtn.Height-chevPx*0.48f)/2f);
            DrawChevronIcon(g,btnColor,startPx+labelRawPx+gapPx,chevY,chevPx,up:expanded);
            var visibleBtn=Rectangle.Intersect(drawnBtn,interactiveViewport);
            if(visibleBtn.Height>0)toggleButtons.Add((visibleBtn,title,label,hidden));
            y+=ToggleButtonHeight;
        }
        return y;
    }

    void DrawAccounts(Graphics g,Rectangle area)
    {
        var n=LH(g,normal);var s=LH(g,small);var y=area.Top;
        var rowH=s+UsageBarGap+UsageBarHeight;
        // 통합 캔버스에서 사용량 구획이 할 일의 세 번째 목록처럼 보이지 않도록 한 단계 낮은 타이포 위계로 분리한다.
        Line(g,"사용량",small,muted,new(MarginX,y,220,s));
        y+=s+UsageTitleBottomGap;
        const int GaugeX=128;
        var gaugeW=LW-MarginX-GaugeX;
        for(var pi=0;pi<usageRows.Count;pi++){
            var row=usageRows[pi];var provider=row.Id;
            usage.TryGetValue(provider,out var reading);var start=y;
            var now=DateTimeOffset.Now;var hasErr=usageReadErrors.Contains(provider);
            var notice=UsageState.NoticeOf(reading,hasErr,now);
            var linkBounds=P(MarginX,y,96,Math.Max(24,n+6));
            var hovered=row.Link is not null&&hoverPoint.HasValue&&linkBounds.Contains(hoverPoint.Value);
            var rowPx=P(MarginX,y,96,n);
            var maxLabelPx=row.Link is null?rowPx.Width:S(78);
            var labelRawPx=Math.Min(maxLabelPx,TextWidth(g,row.Label,normal));
            var labelBoxPx=row.Link is null?rowPx.Width:Math.Min(S(82),labelRawPx+S(2));
            DrawLinePx(g,row.Label,normal,hovered?accentInk:secondary,new(rowPx.Left,rowPx.Top,labelBoxPx,rowPx.Height),right:false,allowEllipsis:TextWidth(g,row.Label,normal)>maxLabelPx);
            if(row.Link is not null){
                var arrowPx=Math.Max(8,S(9));
                var arrowGap=Math.Max(4,S(5));
                var arrowY=MathF.Round(OpticalCenterY(rowPx,normal)-arrowPx/2f);
                DrawExternalArrowIcon(g,hovered?accentInk:muted,rowPx.Left+labelRawPx+arrowGap,arrowY,arrowPx);
                usageLinks.Add((linkBounds,provider));
            }
            var labels=new List<string>();var gauges=new List<Rectangle>();
            var windows=reading?.Windows??[];
            if(windows.Length==0){
                var label=hasErr?"파일을 읽지 못함":reading?.Status switch{"needs_login"=>"로그인 필요","error"=>"조회 실패",_=>"조회 대기"};
                var warn=UsageState.EmptyNeedsAction(reading,hasErr);
                if(warn)usageWarned.Add(provider);
                labels.Add(label);Line(g,label,small,warn?attention:muted,new(GaugeX,y,gaugeW,s));
                var gauge=P(GaugeX,y+s+UsageBarGap,gaugeW,UsageBarHeight);gauges.Add(gauge);
                FillRounded(g,gaugeTrack,gauge,Math.Max(1,S(2)));
                y+=rowH;
            }else{
                if(UsageState.NeedsAction(notice))usageWarned.Add(provider);
                var word=notice==UsageNotice.None?"":UsageState.NoticeWord(notice)+" · ";
                for(var wi=0;wi<windows.Length;wi++){
                    var window=windows[wi];
                    var rem=TaskbarLayout.RemainingPercent(window.UsedPercent);
                    var tone=UsageState.ToneOf(reading!,window,now);var low=tone==UsageTone.Low;
                    var timeRatio=TaskbarLayout.RemainingTimeRatio(window,now);
                    var resetShort=low&&DateTimeOffset.TryParse(window.ResetAt,out var resetAt)&&resetAt>now?TaskbarLayout.ShortKoreaReset(window.ResetAt,now):"";
                    var percent=(low?"! ":"")+TaskbarLayout.FormatPercent(rem);
                    var leftText=word+window.Label;
                    var rightText=tone==UsageTone.Reset?UsageState.UnknownText+" · 초기화됨"
                        :(resetShort.Length>0?$"{percent} · {resetShort}":$"{percent} 남음");
                    labels.Add($"{leftText} · {(tone==UsageTone.Reset?UsageState.UnknownText:percent+" 남음")}");
                    var rightRawPx=TextWidth(g,rightText,small);
                    var rightLogicalW=Math.Max(TW(g,rightText,small),(int)MathF.Ceiling(rightRawPx/Math.Max(0.1f,scale)))+2;
                    // 좌측 라벨과 우측 경고/초기화 문구 충돌 방지 가드.
                    if(gaugeW-rightLogicalW-8<48&&resetShort.Length>0){
                        rightText=$"{percent} 남음";
                        rightRawPx=TextWidth(g,rightText,small);
                        rightLogicalW=Math.Max(TW(g,rightText,small),(int)MathF.Ceiling(rightRawPx/Math.Max(0.1f,scale)))+2;
                    }
                    drawnUsageTexts.Add(rightText);
                    var leftCol=UsageState.NeedsAction(notice)?attention:(low?secondary:muted);
                    var rightCol=low?attention:(tone==UsageTone.Normal?secondary:muted);
                    Line(g,leftText,small,leftCol,new(GaugeX,y,Math.Max(20,gaugeW-rightLogicalW-8),s));
                    var rightRowPx=P(GaugeX+gaugeW-rightLogicalW,y,rightLogicalW,s);
                    DrawLinePx(g,rightText,small,rightCol,new(rightRowPx.Right-rightRawPx-S(2),rightRowPx.Top,rightRawPx+S(2),rightRowPx.Height),right:true,allowEllipsis:false);
                    var gauge=P(GaugeX,y+s+UsageBarGap,gaugeW,UsageBarHeight);gauges.Add(gauge);
                    var gRad=Math.Max(1,S(2));
                    FillRounded(g,gaugeTrack,gauge,gRad);
                    var fillW=UsageState.GaugeFill(gauge.Width,rem,tone);
                    var fillCol=low?attention:(tone==UsageTone.Normal?progress:muted);
                    if(fillW>0){
                        var fillRect=new Rectangle(gauge.X,gauge.Y,fillW,gauge.Height);
                        if(fillW>=gRad*2)FillRounded(g,fillCol,fillRect,gRad);
                        else{using var fb=new SolidBrush(fillCol);g.FillRectangle(fb,fillRect);}
                    }
                    // Bullet-Graph 1px 페이스 눈금(남은 시간 비율): 트랙·채움 막대·캔버스 어느 위에서도 고대비가 되도록 듀얼 톤으로 그린다.
                    if(!Usage.Stale(reading!,now)&&tone!=UsageTone.Reset&&timeRatio is >0.01 and <0.99){
                        var tickW=HairlinePx;
                        var tickX=Math.Clamp(gauge.X+(int)Math.Round(gauge.Width*timeRatio.Value),gauge.X+tickW,gauge.Right-tickW*2);
                        var wing=Math.Max(2,S(2));
                        var wingCol=Color.FromArgb(145,foreground);
                        FillRule(g,wingCol,tickX,gauge.Top-wing,tickW,wing);
                        FillRule(g,wingCol,tickX,gauge.Bottom,tickW,wing);
                        var onFill=tickX<gauge.X+fillW;
                        Color innerTickCol;
                        if(onFill){
                            innerTickCol=Oklch.WcagContrast(accentOnFill,fillCol)>=Oklch.WcagContrast(background,fillCol)?accentOnFill:background;
                        }else{
                            innerTickCol=Color.FromArgb(195,foreground);
                        }
                        FillRule(g,innerTickCol,tickX,gauge.Top,tickW,gauge.Height);
                    }
                    y+=rowH;
                    if(wi<windows.Length-1)y+=UsageWindowGap;
                }
            }
            usageLabels[provider]=labels;usageGaugeBounds[provider]=gauges;
            usageTargets.Add((P(MarginX,start,ContentWidth,y-start),provider));
            if(pi<usageRows.Count-1)y+=UsageProviderGap; // usageSep 제거: Inter(32px) = 2.0x Intra(16px) 게슈탈트 근접성 분리.
        }
    }

    // ─── GDI+ 크리스프 미니 벡터 아이콘 (홀/짝 패리티 통일 그리드) ───
    int ParityIconBox(int logical100,int strokePx)
    {
        var raw=Math.Max(9,(int)MathF.Floor(logical100*scale));
        return (raw%2==strokePx%2)?raw:raw+1;
    }
    static Pen MakeIconPen(Color color,float weight,float scaleFactor) => new(color,Math.Max(1.2f,weight*scaleFactor)){StartCap=LineCap.Round,EndCap=LineCap.Round,LineJoin=LineJoin.Round};
    Pen IconPen(Color color,float weight=1.35f) => MakeIconPen(color,weight,scale);

    void DrawTerminalIcon(Graphics g,Color color,float x,float y,float size)
    {
        var stroke=HairlinePx;
        using var pen=IconPen(color,1.35f);
        var midY=y+size*0.50f;
        g.DrawLines(pen,[new PointF(x+size*0.10f,y+size*0.18f),new PointF(x+size*0.48f,midY),new PointF(x+size*0.10f,y+size*0.82f)]);
        // 밑줄(_)은 정수 픽셀 스냅으로 번짐 없이 또렷하게 그린다.
        var barX=(int)MathF.Round(x+size*0.52f);
        var barW=Math.Max(stroke*2,(int)MathF.Round(x+size*0.92f)-barX);
        var barY=(int)MathF.Round(y+size*0.84f)-stroke/2;
        FillRule(g,color,barX,barY,barW,stroke);
    }
    // [+] 아이콘: 스트로크 두께(1px 홀수 / 2px 짝수)와 같은 패리티의 정수 박스 + 정수 중앙 십자로 상하좌우 내부 여백 완전 대칭.
    void DrawNewConsoleIcon(Graphics g,Color color,int x,int y,int box,int stroke)
    {
        var half=stroke/2f;
        var frame=new RectangleF(x+half,y+half,MathF.Max(2f,box-stroke),MathF.Max(2f,box-stroke));
        DrawRounded(g,color,stroke,frame,Math.Max(1,S(2)));
        var mid=(box-stroke)/2;
        var pad=Math.Max(stroke*2,(box-stroke*3)/4+stroke);
        var armSpan=Math.Max(stroke,box-pad*2);
        FillRule(g,color,x+pad,y+mid,armSpan,stroke);
        FillRule(g,color,x+mid,y+pad,stroke,armSpan);
    }
    void DrawPlusGlyph(Graphics g,Color color,float x,float y,float size)
    {
        var stroke=HairlinePx;
        var box=ParityIconBox(11,stroke);
        var bx=(int)MathF.Round(x+(size-box)/2f);
        var by=(int)MathF.Round(y+(size-box)/2f);
        var mid=(box-stroke)/2;
        var pad=Math.Max(stroke,box/5);
        var span=Math.Max(stroke,box-pad*2);
        FillRule(g,color,bx+pad,by+mid,span,stroke);
        FillRule(g,color,bx+mid,by+pad,stroke,span);
    }
    void DrawPlayIcon(Graphics g,Color color,float x,float y,float size)
    {
        using var brush=new SolidBrush(color);
        g.FillPolygon(brush,[new PointF(x+size*0.22f,y+size*0.14f),new PointF(x+size*0.86f,y+size*0.50f),new PointF(x+size*0.22f,y+size*0.86f)]);
    }
    void DrawInboxIcon(Graphics g,Color color,int x,int y,int box,int stroke)
    {
        // 하단 트레이는 정수 픽셀 스냅, 상단 화살표 머리는 같은 광학 무게의 라운드 벡터 펜으로 그린다.
        var topTrayY=y+box*4/9;
        var botY=y+box-stroke;
        var midY=y+box*6/10;
        var notchL=x+box/3;
        var notchR=x+box-box/3-stroke;
        FillRule(g,color,x,topTrayY,stroke,box-topTrayY+y);
        FillRule(g,color,x+box-stroke,topTrayY,stroke,box-topTrayY+y);
        FillRule(g,color,x,botY,box,stroke);
        FillRule(g,color,x,midY,notchL-x+stroke,stroke);
        FillRule(g,color,notchR,midY,x+box-notchR,stroke);
        var notchDrop=Math.Max(stroke,box/7);
        FillRule(g,color,notchL,midY,stroke,notchDrop+stroke);
        FillRule(g,color,notchR,midY,stroke,notchDrop+stroke);
        FillRule(g,color,notchL,midY+notchDrop,notchR-notchL+stroke,stroke);
        var cx=x+(box-stroke)/2;
        var stemH=Math.Max(stroke*2,midY-y-stroke*2);
        FillRule(g,color,cx,y,stroke,stemH);
        using var pen=IconPen(color,1.3f);
        var tipX=cx+stroke/2f;
        var tipY=y+stemH;
        var wing=MathF.Max(2f,box*0.20f);
        g.DrawLines(pen,[new PointF(tipX-wing,tipY-wing),new PointF(tipX,tipY),new PointF(tipX+wing,tipY-wing)]);
    }
    void DrawCalendarIcon(Graphics g,Color color,int x,int y,int box,int stroke)
    {
        var half=stroke/2f;
        var topOffset=Math.Max(stroke,box/6);
        var frame=new RectangleF(x+half,y+topOffset+half,MathF.Max(2f,box-stroke),MathF.Max(2f,box-topOffset-stroke));
        DrawRounded(g,color,stroke,frame,Math.Max(1,S(2)));
        var headerY=y+topOffset+Math.Max(stroke*2,(box-topOffset)/3);
        FillRule(g,color,x+stroke,headerY,Math.Max(1,box-stroke*2),stroke);
        var pinInset=Math.Max(stroke*2,box/4);
        var pinH=topOffset+stroke;
        FillRule(g,color,x+pinInset,y,stroke,pinH);
        FillRule(g,color,x+box-pinInset-stroke,y,stroke,pinH);
    }
    void DrawSunIcon(Graphics g,Color color,int x,int y,int box,int stroke)
    {
        var prevSmooth=g.SmoothingMode;var prevOffset=g.PixelOffsetMode;
        g.SmoothingMode=SmoothingMode.AntiAlias;g.PixelOffsetMode=PixelOffsetMode.HighQuality;
        try{
            var cx=x+box/2f;var cy=y+box/2f;
            var r=box*0.24f;
            using var pen=IconPen(color,1.3f);
            g.DrawEllipse(pen,cx-r,cy-r,r*2f,r*2f);
            var inner=box*0.38f;var outer=box*0.50f;
            var mid=(box-stroke)/2;
            var rayLen=Math.Max(stroke,(int)MathF.Round(outer-inner));
            // 수평·수직 광선 4개는 정수 스냅, 대각선 4개는 벡터 라인으로 선명히 그린다.
            FillRule(g,color,x+mid,y,stroke,rayLen);
            FillRule(g,color,x+mid,y+box-rayLen,stroke,rayLen);
            FillRule(g,color,x,y+mid,rayLen,stroke);
            FillRule(g,color,x+box-rayLen,y+mid,rayLen,stroke);
            const float diag=0.70710678f;
            foreach(var (dx,dy) in new[]{(diag,diag),(-diag,diag),(diag,-diag),(-diag,-diag)})
                g.DrawLine(pen,cx+dx*inner,cy+dy*inner,cx+dx*outer,cy+dy*outer);
        }finally{g.SmoothingMode=prevSmooth;g.PixelOffsetMode=prevOffset;}
    }
    void DrawMoonIcon(Graphics g,Color color,int x,int y,int box)
    {
        var prevSmooth=g.SmoothingMode;var prevOffset=g.PixelOffsetMode;
        g.SmoothingMode=SmoothingMode.AntiAlias;g.PixelOffsetMode=PixelOffsetMode.HighQuality;
        try{
            using var pen=IconPen(color,1.3f);
            // 외곽 원과 우상단 절삭 원의 정확한 두 교점을 해석적으로 계산해 팁이 끊김 없이 맞물리는 초승달을 그린다.
            var cx=x+box*0.50f;var cy=y+box*0.52f;
            var r1=box*0.40f;
            var dx=r1*0.68f;var dy=-r1*0.48f;
            var d=MathF.Sqrt(dx*dx+dy*dy);
            var r2=r1*0.80f;
            var cx2=cx+dx;var cy2=cy+dy;
            var a=(r1*r1-r2*r2+d*d)/(2f*d);
            var h=MathF.Sqrt(MathF.Max(0f,r1*r1-a*a));
            var mx=cx+a*dx/d;var my=cy+a*dy/d;
            var rx=-dy*(h/d);var ry=dx*(h/d);
            // P1(우하단 팁), P2(상단 팁)
            float p1x=mx+rx,p1y=my+ry,p2x=mx-rx,p2y=my-ry;
            static float Deg(float py,float px)=>MathF.Atan2(py,px)*180f/MathF.PI;
            float a1Start=Deg(p1y-cy,p1x-cx),a1End=Deg(p2y-cy,p2x-cx);
            float sweep1=(a1End-a1Start+360f)%360f;
            if(sweep1<180f){(p1x,p2x)=(p2x,p1x);(p1y,p2y)=(p2y,p1y);a1Start=Deg(p1y-cy,p1x-cx);a1End=Deg(p2y-cy,p2x-cx);sweep1=(a1End-a1Start+360f)%360f;}
            float a2Start=Deg(p2y-cy2,p2x-cx2),a2End=Deg(p1y-cy2,p1x-cx2);
            float sweep2=(a2End-a2Start-360f)%360f;
            if(sweep2<-180f)sweep2+=360f;
            if(sweep2>0f)sweep2-=360f;
            using var path=new GraphicsPath();
            path.AddArc(cx-r1,cy-r1,r1*2f,r1*2f,a1Start,sweep1);
            path.AddArc(cx2-r2,cy2-r2,r2*2f,r2*2f,a2Start,sweep2);
            path.CloseFigure();
            g.DrawPath(pen,path);
        }finally{g.SmoothingMode=prevSmooth;g.PixelOffsetMode=prevOffset;}
    }
    internal static void DrawExternalArrowIcon(Graphics g,Color color,float x,float y,float size,float scaleFactor)
    {
        var prevSmooth=g.SmoothingMode;
        g.SmoothingMode=SmoothingMode.AntiAlias;
        try{
            using var pen=MakeIconPen(color,1.3f,scaleFactor);
            g.DrawLine(pen,x+size*0.18f,y+size*0.82f,x+size*0.82f,y+size*0.18f);
            g.DrawLines(pen,[new PointF(x+size*0.34f,y+size*0.18f),new PointF(x+size*0.82f,y+size*0.18f),new PointF(x+size*0.82f,y+size*0.66f)]);
        }finally{g.SmoothingMode=prevSmooth;}
    }
    void DrawExternalArrowIcon(Graphics g,Color color,float x,float y,float size) => DrawExternalArrowIcon(g,color,x,y,size,scale);
    void DrawDecisionIcon(Graphics g,Color color,float x,float y,float size)
    {
        using var pen=IconPen(color,1.25f);
        var cx=x+size*0.50f;var cy=y+size*0.50f;var r=size*0.40f;
        g.DrawPolygon(pen,[new PointF(cx,cy-r),new PointF(cx+r,cy),new PointF(cx,cy+r),new PointF(cx-r,cy)]);
    }
    void DrawBlockedIcon(Graphics g,Color color,float x,float y,float size)
    {
        using var pen=IconPen(color,1.25f);
        g.DrawEllipse(pen,x+size*0.08f,y+size*0.08f,size*0.84f,size*0.84f);
        g.DrawLine(pen,x+size*0.50f,y+size*0.28f,x+size*0.50f,y+size*0.56f);
        using var dot=new SolidBrush(color);
        var d=Math.Max(1.6f,size*0.14f);
        g.FillEllipse(dot,x+size*0.50f-d/2f,y+size*0.72f-d/2f,d,d);
    }
    void DrawChevronIcon(Graphics g,Color color,float x,float y,float size,bool up)
    {
        using var pen=IconPen(color,1.3f);
        var h=size*0.48f;
        if(up)g.DrawLines(pen,[new PointF(x,y+h),new PointF(x+size*0.5f,y),new PointF(x+size,y+h)]);
        else g.DrawLines(pen,[new PointF(x,y),new PointF(x+size*0.5f,y+h),new PointF(x+size,y)]);
    }

    static int TextWidth(Graphics g,string text,Font font)=>TextRenderer.MeasureText(g,text,font,new Size(int.MaxValue,int.MaxValue),TextFormatFlags.SingleLine|TextFormatFlags.NoPadding).Width;
    readonly List<string> textOverflow=[];
    void DrawLinePx(Graphics g,string text,Font font,Color color,Rectangle rect,bool right,bool allowEllipsis,int? logicalWidth=null)
    {
        var flags=TextFormatFlags.SingleLine|TextFormatFlags.NoPadding|TextFormatFlags.PreserveGraphicsClipping|TextFormatFlags.VerticalCenter|(right?TextFormatFlags.Right:TextFormatFlags.Left);
        if(allowEllipsis)flags|=TextFormatFlags.EndEllipsis;
        if(preview){
            var drawn=TextRenderer.MeasureText(g,text,font,new Size(int.MaxValue,int.MaxValue),TextFormatFlags.SingleLine|TextFormatFlags.NoPadding);
            if(drawn.Height>rect.Height+1)textOverflow.Add($"높이 {drawn.Height}>{rect.Height}: {text}");
            else if(!allowEllipsis&&drawn.Width>rect.Width)textOverflow.Add($"폭 {drawn.Width}>{rect.Width}: {text}");
            else if(allowEllipsis&&logicalWidth is { } lw&&drawn.Width>rect.Width&&TW(g,text,font)<=lw)textOverflow.Add($"폭 {drawn.Width}>{rect.Width}: {text}");
        }
        TextRenderer.DrawText(g,text,font,rect,color,flags);
    }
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

    internal void TestScroll(int offset){if(!preview)throw new InvalidOperationException();ScrollTasks(offset);}
    internal void TestHover(Point point){if(!preview)throw new InvalidOperationException();MovePointer(point);}
    internal bool TestPointerIsHand(){if(!preview)throw new InvalidOperationException();return Cursor==Cursors.Hand;}
    internal void TestWheel(Point point,int delta){if(!preview)throw new InvalidOperationException();OnMouseWheel(new MouseEventArgs(MouseButtons.None,0,point.X,point.Y,delta));}
    internal void TestClick(Point point){if(!preview)throw new InvalidOperationException();OnMouseClick(new MouseEventArgs(MouseButtons.Left,1,point.X,point.Y,0));}
    internal void TestDoubleClick(Point point){if(!preview)throw new InvalidOperationException();OnMouseDoubleClick(new MouseEventArgs(MouseButtons.Left,2,point.X,point.Y,0));}
    internal void TestKeyDown(Keys key){if(!preview)throw new InvalidOperationException();OnKeyDown(new KeyEventArgs(key));}
    internal bool TestProcessCmdKey(Keys key){if(!preview)throw new InvalidOperationException();var msg=new Message();return ProcessCmdKey(ref msg,key);}
    internal ActionItem? TestSelectedAction(){if(!preview)throw new InvalidOperationException();return selectedAction;}
    internal string? TestLastNotice => lastNotice;
    internal void TestToggleTheme(){if(!preview)throw new InvalidOperationException();ToggleLightDarkTheme();}
    internal string TestResolvedTheme => theme.IsDark?"dark":"light";
    internal (string Kind,Rectangle Box,int Stroke)[] TestIconBoxes => drawnIconBoxes.ToArray();
    internal int TestTooltipUpdateCount => tooltipUpdateCount;
    internal string[] TestUsageTexts(){if(!preview)throw new InvalidOperationException();CreateControl();using var bitmap=new Bitmap(Width,Height);DrawToBitmap(bitmap,ClientRectangle);return drawnUsageTexts.ToArray();}
    internal void TestReloadRefreshStatus(){if(!preview)throw new InvalidOperationException();LoadRefreshStatus();Invalidate();}
    internal void TestClearTransientNotice(){if(!preview)throw new InvalidOperationException();transientHeaderNotice=null;Invalidate();}
    internal void TestSetLaunchFeedback(ActionItem item,CardLaunchStatus status,string? message=null){if(!preview)throw new InvalidOperationException();var key=LaunchKeyOf(item);activeLaunchKey=status==CardLaunchStatus.Launching?key:null;SetLaunchFeedback(key,status,message);}
    internal void TestNewConsoleLaunch(bool busy){if(!preview)throw new InvalidOperationException();SetActiveLaunch(busy?NewConsoleLaunchKey:null);}
    internal void TestStartWork(ActionItem? item){if(!preview)throw new InvalidOperationException();if(item is null)OpenNewPiConsole();else OpenTaskPiSession(item);}
}
