using System.Text.Json;

namespace AdeBlue;

static class WidgetDesignTest
{
    internal static void Run(string root)
    {
        var directory=Path.Combine(Path.GetTempPath(),"adeblue-widget-design-"+Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(directory);var checks=new List<string>();
        var passed=false;
        try {
        void Assert(bool condition,string name){if(!condition)throw new Exception(name);checks.Add(name);}
        void Write(string name,object value)=>File.WriteAllText(Path.Combine(directory,name),JsonSerializer.Serialize(value,Program.Json));
        var recentAt=DateTimeOffset.Now.AddMinutes(-61).ToString("o");
        // 검사는 이 PC의 설정 대신 고정한 설정을 쓴다: 할 일은 고정 폴더의 priorities.json, 사용량 줄은 주소가 있는 Claude와 주소 없는 로컬 둘.
        UsageRow[] bothRows=[new("claude","Claude","https://claude.ai/settings/usage"),new("local","로컬")];
        WidgetSettings Fixture(string? todo,params UsageRow[] rows)=>new(null,directory,47950,null,null,todo,rows.Length>0?rows:null);
        var todoFile=Path.Combine(directory,"priorities.json");var standard=Fixture(todoFile,bothRows);
        Write("usage-local.json",new UsageReading(1,"local","subscription","ok",recentAt,[new("주간",4)],"주간 4% 사용","manual"));
        Write("usage-claude.json",new UsageReading(1,"claude","subscription","ok",recentAt,[new("5시간",3),new("주간",7)],"5시간 3% · 주간 7%","claude_cli_usage"));
        var user=Enumerable.Range(1,3).Select(i=>new ActionItem("샘플 프로젝트","긴 제목이 들어가는 경우에도 중요한 다음 할 일을 여유 있게 표시하고 자세한 내용은 툴팁으로 확인합니다","근거 한 문장이 제목 아래에 한 줄로 표시되어 다음 행동을 바로 정할 수 있습니다.","decision","high","격리된 디자인 검사",root,null,"user-"+i)).ToArray();
        var codex=user.Select((i,index)=>i with{Status="next",Id="codex-"+index}).ToArray();
        Write("priorities.json",new Snapshot(1,DateTimeOffset.Now.ToString("o"),"design-fixture","샘플 디자인 검사",user,codex,[]));
        using var widget=new Widget(root,true,directory,settingsOverride:standard);widget.CreateControl();
        JsonElement Render(Widget target,string name)
        {
            var path=Path.Combine(root,"qa",name+".png");Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            using var bitmap=new Bitmap(target.Width,target.Height);target.DrawToBitmap(bitmap,target.ClientRectangle);bitmap.Save(path);target.SaveLayout(path+".layout.json");
            return JsonDocument.Parse(File.ReadAllText(path+".layout.json")).RootElement.Clone();
        }
        static int Number(JsonElement j,string parent,string key)=>j.GetProperty(parent).GetProperty(key).GetInt32();
        bool FixedRegionsMatch(string baseName,string name,int top,int bottom)
        {
            using var before=new Bitmap(Path.Combine(root,"qa",baseName+".png"));
            using var after=new Bitmap(Path.Combine(root,"qa",name+".png"));
            for(var y=0;y<before.Height;y++){
                if(y>=top&&y<bottom)continue;
                for(var x=0;x<before.Width;x++)if(before.GetPixel(x,y)!=after.GetPixel(x,y))return false;
            }
            return true;
        }
        var full=Render(widget,"native-dark-full");
        Assert(full.GetProperty("userActionIds").GetArrayLength()==3&&full.GetProperty("codexActionIds").GetArrayLength()==3,"All 3+3 priorities present in source data");
        Assert(full.GetProperty("drawnCardCount").GetInt32()==6,"All 3+3 fixture tasks are drawn without folding");
        Assert(full.GetProperty("drawnSections").EnumerateArray().Select(x=>x.GetString()).SequenceEqual(["내가 할 일","에이전트가 이어갈 일"]),"Both section headings drawn when agent actions exist");
        Assert(full.GetProperty("taskCardsBottom").GetInt32()<=Number(full,"taskViewport","bottom"),"Task hit regions stay inside viewport");
        Assert(Number(full,"usageBounds","bottom")<=full.GetProperty("height").GetInt32()-28,"Usage section fits with 28px bottom padding");
        var firstLeft=Number(full,"firstCardBounds","left")+10;
        var firstTop=Number(full,"firstCardBounds","top")+10;
        widget.TestHover(new Point(firstLeft,firstTop));Render(widget,"native-dark-hover");
        using(var before=new Bitmap(Path.Combine(root,"qa","native-dark-full.png")))using(var after=new Bitmap(Path.Combine(root,"qa","native-dark-hover.png"))){
            Assert(widget.TestPointerIsHand()&&before.GetPixel(firstLeft,firstTop)!=after.GetPixel(firstLeft,firstTop),"Clickable task changes cursor and rendered surface on hover");
        }
        // Usage observed 61 minutes ago is fresh under the 2-hour stale threshold.
        var localLabels=full.GetProperty("usageLabels").GetProperty("local").EnumerateArray().Select(x=>x.GetString()!).ToArray();
        var claudeLabels=full.GetProperty("usageLabels").GetProperty("claude").EnumerateArray().Select(x=>x.GetString()!).ToArray();
        var claudeGauges=full.GetProperty("usageGaugeBounds").GetProperty("claude").GetArrayLength();
        Assert(localLabels.Length==1&&localLabels[0].Contains("96% 남음")&&!localLabels[0].Contains("이전 ·"),"61-minute usage renders remaining quota without stale prefix");
        Assert(full.GetProperty("usageLinkBounds").GetArrayLength()==1,"Only the usage row with a link gets a link");
        Assert(claudeLabels.Length==2&&claudeGauges==2&&claudeLabels[0].Contains("97% 남음")&&claudeLabels[1].Contains("93% 남음")&&!claudeLabels.Any(l=>l.Contains("이전 ·")),"Claude renders a separate bar for each window without stale prefix at 61 minutes");
        Assert(full.GetProperty("usageWarned").GetArrayLength()==0,"Fresh usage is drawn without the attention color");
        // Short viewport scroll check (728px height).
        using(var shortWidget=new Widget(root,true,directory,728,settingsOverride:standard)){
            shortWidget.CreateControl();
            var shortBase=Render(shortWidget,"native-dark-short-base");
            Assert(shortBase.GetProperty("taskContentHeight").GetInt32()>Number(shortBase,"taskViewport","bottom")-Number(shortBase,"taskViewport","top"),"Six cards have scroll range on 728px viewport");
            shortWidget.TestWheel(new Point(40,Number(shortBase,"taskViewport","top")+30),-120);var wheeled=Render(shortWidget,"native-dark-wheel");
            Assert(wheeled.GetProperty("taskScroll").GetInt32()>0,"Wheel handler scrolls only the task region");
            Assert(FixedRegionsMatch("native-dark-short-base","native-dark-wheel",Number(wheeled,"taskViewport","top"),Number(wheeled,"taskViewport","bottom")),"Wheel-scrolled text stays within task clipping pixels");
            shortWidget.TestScroll(int.MaxValue);var scrolled=Render(shortWidget,"native-dark-scrolled");
            Assert(scrolled.GetProperty("taskScroll").GetInt32()==scrolled.GetProperty("taskContentHeight").GetInt32()-(Number(scrolled,"taskViewport","bottom")-Number(scrolled,"taskViewport","top")),"Scroll clamps to available content");
            Assert(scrolled.GetProperty("taskCardsBottom").GetInt32()<=Number(scrolled,"taskViewport","bottom"),"Scrolled click targets cannot cover usage section");
            Assert(FixedRegionsMatch("native-dark-short-base","native-dark-scrolled",Number(scrolled,"taskViewport","top"),Number(scrolled,"taskViewport","bottom")),"Fully scrolled text cannot cover fixed header or usage");
        }
        // Empty agent section is hidden.
        Write("priorities.json",new Snapshot(1,DateTimeOffset.Now.ToString("o"),"design-fixture-no-agent","사용자 할 일만 있음",user,[],[]));
        widget.TestReloadSnapshot();var noAgent=Render(widget,"native-dark-no-agent");
        Assert(noAgent.GetProperty("drawnSections").EnumerateArray().Select(x=>x.GetString()).SequenceEqual(["내가 할 일"]),"Agent section heading is hidden when empty");
        // Priority file read error preserves last review time and appends warning.
        File.WriteAllText(Path.Combine(directory,"priorities.json"),"{broken");
        widget.TestReloadSnapshot();var broken=Render(widget,"native-dark-read-error");
        var brokenReview=broken.GetProperty("reviewText").GetString()!;
        Assert(brokenReview.StartsWith("갱신 ")&&brokenReview.Contains("새 내용을 읽지 못함")&&broken.GetProperty("drawnCardCount").GetInt32()==3,"Priority read error keeps the last tasks and shows a warning");
        // Provider with no windows keeps one gauge row and shows no percent.
        Write("usage-local.json",new UsageReading(1,"local","subscription","needs_login",recentAt,[],"로그인 필요","manual"));
        File.Delete(Path.Combine(directory,"usage-claude.json"));
        using var unavailable=new Widget(root,true,directory,settingsOverride:standard);unavailable.CreateControl();
        var unknown=Render(unavailable,"native-dark-unknown");
        var unknownLocal=unknown.GetProperty("usageLabels").GetProperty("local").EnumerateArray().Select(x=>x.GetString()!).ToArray();
        Assert(unknownLocal.Length==1&&!unknownLocal[0].Contains('%')&&unknown.GetProperty("usageGaugeBounds").GetProperty("local").GetArrayLength()==1,"Provider without windows keeps single-row height and no percentage");
        // Only a provider the user has to act on is drawn in the attention color; a provider never read yet is not.
        var neverRead=unknown.GetProperty("usageLabels").GetProperty("claude").EnumerateArray().Select(x=>x.GetString()!).ToArray();
        Assert(neverRead.SequenceEqual(["조회 대기"])&&unknown.GetProperty("usageWarned").EnumerateArray().Select(x=>x.GetString()).SequenceEqual(["local"]),"Login-needed usage is drawn in the attention color and never-read usage is not");
        File.WriteAllText(Path.Combine(directory,"usage-claude.json"),"{broken");
        using var unreadable=new Widget(root,true,directory,settingsOverride:standard);unreadable.CreateControl();
        var failedRead=Render(unreadable,"native-dark-usage-read-error");
        Assert(failedRead.GetProperty("usageWarned").EnumerateArray().Any(x=>x.GetString()=="claude"),"Usage file that cannot be read is drawn in the attention color even before any reading");
        // 배율: 100·125·150·200%에서 사각형의 모서리가 100% 위치 × 배율에서 1px 안에 들고, 글자가 칸을 넘지 않는다.
        // 미리보기 창도 화면보다 높게 만들 수 없어 200%에서 화면에 드는 논리 높이 720으로 그린다.
        Write("priorities.json",new Snapshot(1,DateTimeOffset.Now.ToString("o"),"design-fixture-scale","배율 검사",user,codex,[]));
        Write("usage-claude.json",new UsageReading(1,"claude","subscription","ok",recentAt,[new("5시간",3),new("주간",7)],"5시간 3% · 주간 7%","claude_cli_usage"));
        Write("usage-local.json",new UsageReading(1,"local","subscription","ok",recentAt,[new("주간",4)],"주간 4% 사용","manual"));
        static IEnumerable<int> Edges(JsonElement layout)
        {
            yield return layout.GetProperty("width").GetInt32();yield return layout.GetProperty("height").GetInt32();
            foreach(var name in new[]{"firstCardBounds","monitorButtonBounds","themeButtonBounds"})foreach(var edge in new[]{"left","top","right","bottom"})yield return Number(layout,name,edge);
            foreach(var name in new[]{"taskViewport","usageBounds","reviewBounds"})foreach(var edge in new[]{"top","bottom"})yield return Number(layout,name,edge);
            foreach(var name in new[]{"viewportLeft","viewportRight","reviewLeft","reviewRight"})yield return layout.GetProperty(name).GetInt32();
            foreach(var list in new[]{"cardBounds","toggleButtonBounds","usageTargetBounds","usageLinkBounds"})
                foreach(var item in layout.GetProperty(list).EnumerateArray())foreach(var edge in new[]{"left","top","right","bottom"})yield return item.GetProperty(edge).GetInt32();
            foreach(var name in new[]{"scrollTrack","scrollThumb"})foreach(var edge in new[]{"left","top","right","bottom"})yield return Number(layout,name,edge);
            foreach(var provider in layout.GetProperty("usageGaugeBounds").EnumerateObject())foreach(var gauge in provider.Value.EnumerateArray())
                foreach(var edge in new[]{"x","y","width","height"})yield return gauge.GetProperty(edge).GetInt32();
        }
        void ScaleCheck(string state,WidgetSettings settings)
        {
            int[]? baseEdges=null;
            foreach(var factor in new[]{1f,1.25f,1.5f,2f}){
                using var scaled=new Widget(root,true,directory,720,factor,settings);scaled.CreateControl();
                var layout=Render(scaled,$"native-dark-scale-{state}-{factor*100:0}");
                var edges=Edges(layout).ToArray();baseEdges??=edges;
                var name=$"{state} {factor*100:0}%";
                Assert(edges.Length==baseEdges.Length,name+" draws the same rectangles as 100%");
                var worst=edges.Zip(baseEdges,(edge,baseEdge)=>Math.Abs(edge-baseEdge*factor)).Max();
                Assert(worst<=1,$"{name} rectangles stay within rounding of 100% × scale (worst {worst:0.##}px)");
                var overflow=layout.GetProperty("textOverflow").EnumerateArray().Select(x=>x.GetString()).ToArray();
                Assert(overflow.Length==0,$"{name} text fits its boxes"+(overflow.Length==0?"":": "+string.Join(" | ",overflow)));
            }
        }
        ScaleCheck("all",standard);
        ScaleCheck("none",Fixture(null));
        ScaleCheck("todo-only",Fixture(todoFile));
        ScaleCheck("usage-only",Fixture(null,bothRows));

        // 더보기 / 접기: 4개 이상이면 기본 3개만 보이고 '더보기 (+N)' 버튼으로 펼친다.
        var manyUser=Enumerable.Range(1,5).Select(i=>new ActionItem("프로젝트 "+i,$"사용자 할 일 {i}","근거 "+i,"decision","high","더보기 검사",root,null,"u-"+i)).ToArray();
        var manyAgent=Enumerable.Range(1,4).Select(i=>new ActionItem("프로젝트 "+i,$"에이전트 할 일 {i}","근거 "+i,"next","medium","더보기 검사",root,null,"a-"+i)).ToArray();
        Write("priorities.json",new Snapshot(1,DateTimeOffset.Now.ToString("o"),"design-fixture-more","더보기 검사",manyUser,manyAgent,[]));
        ScaleCheck("more",standard);
        // 토글 버튼 포함 SectionHeight가 실제 그려진 아래 끝과 정확히 일치하는지 고정 높이(todo-only)에서 무조건 단언한다.
        using(var exactHeight=new Widget(root,true,directory,1020,1,Fixture(todoFile))){
            exactHeight.CreateControl();
            var exactLayout=Render(exactHeight,"native-dark-more-exact-height");
            var exactToggles=exactLayout.GetProperty("toggleButtonBounds").EnumerateArray().ToArray();
            var exactExpectedBottom=Number(exactLayout,"taskViewport","top")+exactLayout.GetProperty("taskContentHeight").GetInt32();
            Assert(exactExpectedBottom<=Number(exactLayout,"taskViewport","bottom"),"1020px todo-only viewport fits all collapsed cards and toggle buttons");
            Assert(exactToggles.Length==2&&exactToggles[1].GetProperty("label").GetString()=="더보기 (+1)"&&exactToggles[1].GetProperty("bottom").GetInt32()==exactExpectedBottom,"SectionHeight matches rendered bottom of toggle button");
        }
        using(var moreWidget=new Widget(root,true,directory,null,1,standard)){
            moreWidget.CreateControl();
            var collapsed=Render(moreWidget,"native-dark-more-collapsed");
            Assert(collapsed.GetProperty("userActionIds").GetArrayLength()==5&&collapsed.GetProperty("codexActionIds").GetArrayLength()==4,"Source keeps all 5+4 actions");
            Assert(collapsed.GetProperty("renderedCardCount").GetInt32()==6,"Collapsed view renders 3+3 cards by default");
            var toggles=collapsed.GetProperty("toggleButtonBounds").EnumerateArray().ToArray();
            Assert(toggles.Length>=1&&toggles[0].GetProperty("label").GetString()=="더보기 (+2)","User section shows '더보기 (+2)'");
            Assert(collapsed.GetProperty("expandedSections").GetArrayLength()==0,"No section starts expanded");
            var userBtnPt=new Point(toggles[0].GetProperty("left").GetInt32()+10,toggles[0].GetProperty("top").GetInt32()+10);
            moreWidget.TestHover(userBtnPt);Render(moreWidget,"native-dark-more-hover");
            using(var b1=new Bitmap(Path.Combine(root,"qa","native-dark-more-collapsed.png")))using(var b2=new Bitmap(Path.Combine(root,"qa","native-dark-more-hover.png"))){
                Assert(moreWidget.TestPointerIsHand()&&b1.GetPixel(userBtnPt.X,userBtnPt.Y)!=b2.GetPixel(userBtnPt.X,userBtnPt.Y),"Hovering '더보기' changes cursor to Hand and redraws hover surface");
            }
            moreWidget.TestClick(userBtnPt);
            var expandedUser=Render(moreWidget,"native-dark-more-expanded-user");
            Assert(expandedUser.GetProperty("renderedCardCount").GetInt32()==8,"Clicking user '더보기' expands to 5+3 cards");
            Assert(expandedUser.GetProperty("expandedSections").EnumerateArray().Select(x=>x.GetString()).SequenceEqual(["내가 할 일"]),"Only user section is expanded");
            Assert(expandedUser.GetProperty("toggleButtonBounds").EnumerateArray().First().GetProperty("label").GetString()=="접기","Expanded section button reads '접기'");
            Assert(expandedUser.GetProperty("taskContentHeight").GetInt32()>collapsed.GetProperty("taskContentHeight").GetInt32(),"Expanding increases taskContentHeight");
            // 스크롤 끝까지 내려도 카드·토글 버튼 모두 뷰포트 안에 머문다.
            moreWidget.TestScroll(int.MaxValue);
            var expandedScrolled=Render(moreWidget,"native-dark-more-expanded-scrolled");
            Assert(expandedScrolled.GetProperty("taskInteractiveBottom").GetInt32()<=Number(expandedScrolled,"taskViewport","bottom"),"Scrolled cards and toggle buttons stay inside taskViewport");
            // 에이전트 구역도 펼쳐서 5+4=9개 확인.
            var agentToggle=expandedScrolled.GetProperty("toggleButtonBounds").EnumerateArray().First(t=>t.GetProperty("section").GetString()=="에이전트가 이어갈 일");
            Assert(agentToggle.GetProperty("label").GetString()=="더보기 (+1)","Agent section shows '더보기 (+1)'");
            moreWidget.TestClick(new Point(agentToggle.GetProperty("left").GetInt32()+10,agentToggle.GetProperty("top").GetInt32()+10));
            var expandedBoth=Render(moreWidget,"native-dark-more-expanded-both");
            Assert(expandedBoth.GetProperty("renderedCardCount").GetInt32()==9&&expandedBoth.GetProperty("expandedSections").GetArrayLength()==2,"Clicking agent '더보기' expands to 5+4 cards");
            // 리로드해도 4개 이상이면 펼침 상태 유지.
            Write("priorities.json",new Snapshot(1,DateTimeOffset.Now.ToString("o"),"design-fixture-more-2","갱신 유지 검사",manyUser,manyAgent,[]));
            moreWidget.TestReloadSnapshot();
            var keptExpanded=Render(moreWidget,"native-dark-more-reload-kept");
            Assert(keptExpanded.GetProperty("expandedSections").GetArrayLength()==2,"Reloading >3 items preserves expanded state");
            // 사용자 구역 접기(스크롤 0으로 복귀 확인).
            moreWidget.TestScroll(0);
            var atTop=Render(moreWidget,"native-dark-more-top");
            var collapseUser=atTop.GetProperty("toggleButtonBounds").EnumerateArray().First(t=>t.GetProperty("section").GetString()=="내가 할 일");
            moreWidget.TestClick(new Point(collapseUser.GetProperty("left").GetInt32()+10,collapseUser.GetProperty("top").GetInt32()+10));
            var collapsedUser=Render(moreWidget,"native-dark-more-collapsed-user");
            Assert(collapsedUser.GetProperty("renderedCardCount").GetInt32()==7&&collapsedUser.GetProperty("expandedSections").EnumerateArray().Select(x=>x.GetString()).SequenceEqual(["에이전트가 이어갈 일"])&&collapsedUser.GetProperty("taskScroll").GetInt32()==0,"Clicking '접기' collapses user section back to 3 cards");
            // 3개 이하로 줄면 토글 제거 + 펼침 상태 초기화.
            Write("priorities.json",new Snapshot(1,DateTimeOffset.Now.ToString("o"),"design-fixture-small","3개 이하로 축소",manyUser.Take(2).ToArray(),manyAgent.Take(1).ToArray(),[]));
            moreWidget.TestReloadSnapshot();
            var shrunk=Render(moreWidget,"native-dark-more-shrunk");
            Assert(shrunk.GetProperty("renderedCardCount").GetInt32()==3&&shrunk.GetProperty("toggleButtonBounds").GetArrayLength()==0&&shrunk.GetProperty("expandedSections").GetArrayLength()==0,"Shrinking to <=3 items removes toggle buttons and clears expanded state");
        }
        // 카드 선택 · 해제 · 재로드 유지 · 접기 해제 · threadId 단독 실행 가능 검사.
        var selUser=Enumerable.Range(1,4).Select(i=>new ActionItem("프로젝트 "+i,$"선택 할 일 {i}","근거 "+i,"decision","high","선택 검사",root,$"01a25a60-0000-0000-0000-00000000000{i}","sel-u-"+i)).ToArray();
        var selAgent=new[]{new ActionItem("스레드전용","threadId만 있는 작업","projectPath 없이도 선택 가능","next","high","선택 검사",null,"01a25a60-0000-0000-0000-000000000099","sel-a-1")};
        Write("priorities.json",new Snapshot(1,DateTimeOffset.Now.ToString("o"),"design-fixture-select","선택 검사",selUser,selAgent,[]));
        using(var selWidget=new Widget(root,true,directory,null,1,standard)){
            selWidget.CreateControl();
            var baseLayout=Render(selWidget,"native-dark-select-base");
            Assert(selWidget.TestSelectedAction() is null,"No card is selected initially");
            var cards=baseLayout.GetProperty("cardBounds").EnumerateArray().ToArray();
            var card1Pt=new Point(cards[0].GetProperty("left").GetInt32()+12,cards[0].GetProperty("top").GetInt32()+12);
            var card2Pt=new Point(cards[1].GetProperty("left").GetInt32()+12,cards[1].GetProperty("top").GetInt32()+12);
            var agentCardPt=new Point(cards[3].GetProperty("left").GetInt32()+12,cards[3].GetProperty("top").GetInt32()+12);
            selWidget.TestClick(card1Pt);
            var selected1=Render(selWidget,"native-dark-select-1");
            Assert(selWidget.TestSelectedAction()?.Id=="sel-u-1"&&selected1.GetProperty("selectedActionId").GetString()=="sel-u-1"&&selected1.GetProperty("selectedSection").GetString()=="내가 할 일","Clicking a card selects it");
            using(var b0=new Bitmap(Path.Combine(root,"qa","native-dark-select-base.png")))using(var b1=new Bitmap(Path.Combine(root,"qa","native-dark-select-1.png"))){
                Assert(b0.GetPixel(card1Pt.X,card1Pt.Y)!=b1.GetPixel(card1Pt.X,card1Pt.Y),"Selected card redraws with selected surface");
            }
            // threadId만 있는 에이전트 카드도 선택 가능(Hand 커서 + 선택 상태).
            selWidget.TestHover(agentCardPt);
            Assert(selWidget.TestPointerIsHand(),"Task with threadId only shows Hand cursor");
            selWidget.TestClick(agentCardPt);
            Assert(selWidget.TestSelectedAction()?.Id=="sel-a-1","Clicking threadId-only agent card selects it");
            // Esc로 선택 해제.
            selWidget.TestKeyDown(Keys.Escape);
            Assert(selWidget.TestSelectedAction() is null,"Escape clears selected task");
            // 다시 선택 후 같은 카드 재클릭 토글 해제.
            selWidget.TestClick(card2Pt);
            Assert(selWidget.TestSelectedAction()?.Id=="sel-u-2","Clicking second card selects it");
            selWidget.TestClick(card2Pt);
            Assert(selWidget.TestSelectedAction() is null,"Clicking selected card again clears selection");
            // 선택 후 빈 영역(제목 왼쪽 여백) 클릭 시 해제.
            selWidget.TestClick(card2Pt);
            selWidget.TestClick(new Point(8,8));
            Assert(selWidget.TestSelectedAction() is null,"Clicking empty area clears selection");
            // 재로드 시 항목 1이 사라지고 항목 2가 1번 자리로 올라와도 내용 매칭으로 같은 작업 선택 유지.
            selWidget.TestClick(card2Pt);
            var shifted=new[]{selUser[1] with{Id="sel-u-1"},selUser[2] with{Id="sel-u-2"}};
            Write("priorities.json",new Snapshot(1,DateTimeOffset.Now.ToString("o"),"design-fixture-select-shift","이동 후 유지",shifted,selAgent,[]));
            selWidget.TestReloadSnapshot();
            Assert(selWidget.TestSelectedAction()?.Action=="선택 할 일 2","Reload keeps the same selected task even after earlier items shift");
            // 선택했던 작업이 목록에서 사라지면 선택 해제.
            Write("priorities.json",new Snapshot(1,DateTimeOffset.Now.ToString("o"),"design-fixture-select-gone","사라짐",new[]{selUser[2]},selAgent,[]));
            selWidget.TestReloadSnapshot();
            Assert(selWidget.TestSelectedAction() is null,"Reload clears selection when selected task disappears");
            // 펼친 구역의 4번째 카드 선택 후 접기 누르면 숨겨진 선택 해제.
            Write("priorities.json",new Snapshot(1,DateTimeOffset.Now.ToString("o"),"design-fixture-select-fold","접기 해제",selUser,selAgent,[]));
            selWidget.TestReloadSnapshot();
            var beforeFold=Render(selWidget,"native-dark-select-before-fold");
            var moreBtn=beforeFold.GetProperty("toggleButtonBounds").EnumerateArray().First();
            selWidget.TestClick(new Point(moreBtn.GetProperty("left").GetInt32()+10,moreBtn.GetProperty("top").GetInt32()+10));
            var expandedSel=Render(selWidget,"native-dark-select-expanded");
            var card4=expandedSel.GetProperty("cardBounds").EnumerateArray().ElementAt(3);
            selWidget.TestClick(new Point(card4.GetProperty("left").GetInt32()+12,card4.GetProperty("top").GetInt32()+12));
            Assert(selWidget.TestSelectedAction()?.Id=="sel-u-4","Clicking 4th card in expanded section selects it");
            var collapseBtn=expandedSel.GetProperty("toggleButtonBounds").EnumerateArray().First();
            selWidget.TestClick(new Point(collapseBtn.GetProperty("left").GetInt32()+10,collapseBtn.GetProperty("top").GetInt32()+10));
            Assert(selWidget.TestSelectedAction() is null,"Collapsing section clears selection of hidden 4th card");
        }
        // 다음 테스트를 위해 3+3 픽스처 복원.
        Write("priorities.json",new Snapshot(1,DateTimeOffset.Now.ToString("o"),"design-fixture-scale","배율 검사",user,codex,[]));

        // 할 일 출처. 출처가 없거나 파일이 없으면 할 일 영역이 없고 제목 자리에 이름을 쓰며, 위젯은 내용 높이로 준다.
        JsonElement Show(string name,WidgetSettings settings){using var target=new Widget(root,true,directory,null,1,settings);target.CreateControl();return Render(target,name);}
        void NoTodo(JsonElement layout,string name)
        {
            Assert(!layout.GetProperty("todoShown").GetBoolean()&&layout.GetProperty("titleText").GetString()=="ADE Blue"&&layout.GetProperty("drawnSections").GetArrayLength()==0&&
                layout.GetProperty("drawnCardCount").GetInt32()==0&&layout.GetProperty("reviewText").GetString()=="",name+": no task area, the name in the title");
            Assert(layout.GetProperty("height").GetInt32()==layout.GetProperty("fitHeight").GetInt32()&&layout.GetProperty("height").GetInt32()<400,name+": widget shrinks to its content");
        }
        var none=Show("native-dark-source-none",Fixture(null,bothRows));NoTodo(none,"No source");
        Assert(Number(none,"usageBounds","bottom")==none.GetProperty("height").GetInt32()-28&&Number(none,"usageBounds","top")>Number(none,"monitorButtonBounds","bottom"),"No source: usage sits under the title with 28px bottom padding");
        NoTodo(Show("native-dark-source-missing",Fixture(Path.Combine(directory,"없는 파일.json"),bothRows)),"Missing source file");
        var bare=Show("native-dark-source-bare",Fixture(null));NoTodo(bare,"No source and no usage");
        Assert(bare.GetProperty("usageLabels").EnumerateObject().Count()==0&&Number(bare,"usageBounds","bottom")==0,"No usage rows: no usage area");
        // data 밖의 다른 폴더에 둔 파일: 읽히고, 지우면 할 일이 사라진다.
        var elsewhere=Path.Combine(directory,"다른 폴더");Directory.CreateDirectory(elsewhere);var elsewhereFile=Path.Combine(elsewhere,"할 일.json");
        File.Copy(Path.Combine(root,"settings.example","priorities.example.json"),elsewhereFile);
        using(var live=new Widget(root,true,directory,960,1,Fixture(elsewhereFile,bothRows))){
            live.CreateControl();var shown=Render(live,"native-dark-source-example");
            Assert(shown.GetProperty("todoShown").GetBoolean()&&shown.GetProperty("titleText").GetString()=="오늘의 할 일"&&shown.GetProperty("drawnCardCount").GetInt32()==5&&
                shown.GetProperty("drawnSections").EnumerateArray().Select(x=>x.GetString()).SequenceEqual(["내가 할 일","에이전트가 이어갈 일"]),"Example file in another folder: all 3+2 tasks drawn");
            Assert(shown.GetProperty("textOverflow").GetArrayLength()==0&&shown.GetProperty("reviewText").GetString()!.StartsWith("갱신 "),"Example file: text fits and the file time is shown");
            live.TestHover(new Point(Number(shown,"firstCardBounds","left")+10,Number(shown,"firstCardBounds","top")+10));
            Assert(!live.TestPointerIsHand(),"Task without projectPath is not offered as a link");
            File.Delete(elsewhereFile);live.TestReloadSnapshot();var gone=Render(live,"native-dark-source-removed");
            NoTodo(gone,"Source file removed");
        }
        File.WriteAllText(elsewhereFile,"{broken");
        var invalid=Show("native-dark-source-invalid",Fixture(elsewhereFile,bothRows));
        Assert(invalid.GetProperty("todoShown").GetBoolean()&&invalid.GetProperty("reviewText").GetString()=="할 일 파일을 읽지 못함"&&invalid.GetProperty("drawnCardCount").GetInt32()==0,"Invalid source file never read: task area says it cannot read the file");
        // 사용량 줄: 설정에 있는 줄만 그린다. 다른 id의 파일은 무시하고, 줄의 id와 provider가 다른 파일은 읽기 오류다.
        Write("usage-other.json",new UsageReading(1,"other","subscription","ok",recentAt,[new("주간",50)],"주간 50% 사용","manual"));
        var one=Show("native-dark-usage-one",Fixture(null,bothRows[0]));
        Assert(one.GetProperty("usageLabels").EnumerateObject().Select(x=>x.Name).SequenceEqual(["claude"]),"One usage row: only that row is drawn, other files are ignored");
        Write("usage-local.json",new UsageReading(1,"other","subscription","ok",recentAt,[new("주간",50)],"주간 50% 사용","manual"));
        var mismatch=Show("native-dark-usage-mismatch",Fixture(null,bothRows));
        Assert(mismatch.GetProperty("usageWarned").EnumerateArray().Any(x=>x.GetString()=="local")&&
            mismatch.GetProperty("usageLabels").GetProperty("local").EnumerateArray().Select(x=>x.GetString()).SequenceEqual(["파일을 읽지 못함"]),"Usage file whose provider is not the row id is a read error and says so");

        // 거꾸로 가는 전이: 없던 파일이 생기고, 깨졌다 고쳐지고, 고친 시각이 같은 채 내용이 바뀐다.
        var later=Path.Combine(elsewhere,"나중.json");
        using(var growing=new Widget(root,true,directory,960,1,Fixture(later,bothRows[0]))){
            growing.CreateControl();var before=Render(growing,"native-dark-source-before");NoTodo(before,"Source not created yet");
            File.Copy(Path.Combine(root,"settings.example","priorities.example.json"),later);growing.TestReloadSnapshot();
            var created=Render(growing,"native-dark-source-created");
            Assert(created.GetProperty("todoShown").GetBoolean()&&created.GetProperty("height").GetInt32()==960&&created.GetProperty("drawnCardCount").GetInt32()==5,"Source created later: task area appears at full height");
            var stamp=File.GetLastWriteTimeUtc(later);
            File.WriteAllText(later,"{\"schemaVersion\":1,\"userActions\":[{\"project\":\"집\",\"action\":\"한 가지만 남음\"}]}");File.SetLastWriteTimeUtc(later,stamp);
            growing.TestReloadSnapshot();var sameTime=Render(growing,"native-dark-source-same-time");
            Assert(sameTime.GetProperty("drawnCardCount").GetInt32()==1,"Content changed under the same file time is read");
            File.WriteAllText(later,"{broken");growing.TestReloadSnapshot();
            Assert(Render(growing,"native-dark-source-broken-again").GetProperty("reviewText").GetString()!.Contains("새 내용을 읽지 못함"),"Broken update keeps the last tasks with a warning");
            File.WriteAllText(later,"{\"schemaVersion\":1,\"reviewedAt\":\"2026-11-27T09:05:00+09:00\",\"userActions\":[]}");growing.TestReloadSnapshot();
            var fixedFile=Render(growing,"native-dark-source-fixed");
            Assert(fixedFile.GetProperty("reviewText").GetString()=="갱신 11-27 09:05"&&fixedFile.GetProperty("drawnCardCount").GetInt32()==0,"Fixed file clears the warning and shows reviewedAt as 11-27 09:05");
        }
        // 할 일 없이 사용량 창이 늘면 내용 높이도 는다.
        Write("usage-local.json",new UsageReading(1,"local","subscription","ok",recentAt,[new("주간",4)],"주간 4% 사용","manual"));
        using(var usageGrows=new Widget(root,true,directory,null,1,Fixture(null,bothRows[1]))){
            usageGrows.CreateControl();var small=Render(usageGrows,"native-dark-usage-one-window");
            Write("usage-local.json",new UsageReading(1,"local","subscription","ok",recentAt,[new("5시간",3),new("주간",4)],"5시간 3% · 주간 4%","manual"));usageGrows.TestReloadUsage();
            var tall=Render(usageGrows,"native-dark-usage-two-windows");
            Assert(tall.GetProperty("height").GetInt32()>small.GetProperty("height").GetInt32()&&tall.GetProperty("height").GetInt32()==tall.GetProperty("fitHeight").GetInt32(),"More usage windows grow the fitted height");
        }
        // 설정을 직접 주지 않은 실행: --data-directory의 priorities.json이 설정의 출처보다 먼저이고, 사용량 줄은 설정에서 온다. 설정이 깨지면 알린다.
        var fakeRoot=Path.Combine(directory,"루트");Directory.CreateDirectory(Path.Combine(fakeRoot,"settings"));File.Copy(Path.Combine(root,"theme.json"),Path.Combine(fakeRoot,"theme.json"));
        var fakeSettings=Path.Combine(fakeRoot,"settings","settings.json");var fakeData=Path.Combine(directory,"격리 데이터");Directory.CreateDirectory(fakeData);
        File.Copy(Path.Combine(root,"settings.example","priorities.example.json"),Path.Combine(fakeData,"priorities.json"));
        File.WriteAllText(fakeSettings,"{\"widget\":{\"todo\":{\"source\":\"없는 파일.json\"},\"usage\":[{\"id\":\"claude\",\"label\":\"Claude\"}]}}");
        using(var isolated=new Widget(root:fakeRoot,preview:true,dataDirectory:fakeData)){
            isolated.CreateControl();var layout=Render(isolated,"native-dark-data-directory");
            Assert(layout.GetProperty("todoShown").GetBoolean()&&layout.GetProperty("drawnCardCount").GetInt32()>0&&layout.GetProperty("usageLabels").EnumerateObject().Select(x=>x.Name).SequenceEqual(["claude"]),"--data-directory tasks win over the settings source; usage rows come from settings");
        }
        File.WriteAllText(fakeSettings,"{\"widget\":{\"usage\":[{\"id\":\"Bad\",\"label\":\"x\"}]}}");File.Delete(Path.Combine(fakeData,"priorities.json"));
        using(var misconfigured=new Widget(root:fakeRoot,preview:true,dataDirectory:fakeData)){
            misconfigured.CreateControl();var layout=Render(misconfigured,"native-dark-settings-error");
            Assert(layout.GetProperty("reviewText").GetString()!.StartsWith("설정을 읽지 못함")&&layout.GetProperty("textOverflow").GetArrayLength()==0&&
                layout.GetProperty("height").GetInt32()==layout.GetProperty("fitHeight").GetInt32()&&Number(layout,"reviewBounds","bottom")<=layout.GetProperty("height").GetInt32()-28,"Broken settings.json is announced under the title");
        }
        Directory.CreateDirectory(Path.Combine(root,"qa"));
        // 숨긴 할 일 읽기(ReadDismissed) 및 수동 추가 카드(!IsActionable) 파싱·호버 검사.
        File.WriteAllText(Path.Combine(directory,"todo-overrides.json"),"\uFEFF"+JsonSerializer.Serialize(new{
            schemaVersion=1,
            dismissed=new object[]{
                new{key="user::sample::숨긴 항목",section="user",project="Sample & Co",action="완료된 항목 1",dismissedAt=DateTimeOffset.Now.ToString("o")}
            }
        }));
        var readDismissed=TodoCloudSync.ReadDismissed(directory);
        Assert(readDismissed.Count==1&&readDismissed[0].Project=="Sample & Co"&&readDismissed[0].Action=="완료된 항목 1","TodoCloudSync.ReadDismissed reads BOM-prefixed overrides safely");
        File.WriteAllText(Path.Combine(directory,"todo-overrides.json"),"{broken");
        Assert(TodoCloudSync.ReadDismissed(directory).Count==0,"TodoCloudSync.ReadDismissed returns empty on corrupt JSON");
        var manualOnly=new[]{new ActionItem("수동프로젝트","Claude 요청함으로 추가된 할 일","경로와 스레드 없음","next","high","Claude 요청함",null,null,"manual-1","manual")};
        Assert(!Widget.IsActionable(manualOnly[0]),"Manual todo without projectPath/threadId is not actionable for Pi launch");
        Write("priorities.json",new Snapshot(1,DateTimeOffset.Now.ToString("o"),"design-fixture-manual","수동 카드",manualOnly,[],[]));
        using(var manualWidget=new Widget(root,true,directory,null,1,standard)){
            manualWidget.CreateControl();
            var manualLayout=Render(manualWidget,"native-dark-manual-card");
            Assert(manualLayout.GetProperty("drawnCardCount").GetInt32()==1,"Manual card renders normally in widget");
        }

        // 카드 4유형(Session/ProjectNew/ManualProject/Note) 분류·간격(14px)·좌측 컬러 바 부재·안내·키보드 이동·대비 검사.
        var mixedUser=new[]{
            new ActionItem("ADE-Blue","진행 중인 Pi 세션 작업","세션 이어가기","next","high","Pi 2026-12-18",root,"01a2868b-9a20-71bc-bf2c-554d2fca0550","u-sess","ai"),
            new ActionItem("Sample-Studio","프로젝트 새 세션 작업","새 콘솔 실행","decision","high","Git 2026-12-18",root,null,"u-proj","ai"),
            new ActionItem("샘플 스튜디오 (SMP)","이미지 샘플 12장 생성","요청함 + 등록 프로젝트","next","high","Claude 요청함",root,null,"manual-ppp-1","manual"),
        };
        var mixedAgent=new[]{
            new ActionItem("집","연말정산 서류 확인","연결된 프로젝트 없는 일반 일정","next","medium","개인 일정",null,null,"note-home-1",null),
            new ActionItem("슬더스2 AI","데이터셋 재빌드","세션 진행 중","blocked","high","Pi 2026-12-18",root,"01a27959-422f-7285-bf0b-d832b713f9f0","a-sess","ai"),
        };
        Assert(Widget.KindOf(mixedUser[0])==CardKind.Session,"Item with threadId is Session");
        Assert(Widget.KindOf(mixedUser[1])==CardKind.ProjectNew,"AI item with projectPath only is ProjectNew");
        Assert(Widget.KindOf(mixedUser[2])==CardKind.ManualProject&&Widget.IsActionable(mixedUser[2]),"Manual item with projectPath is ManualProject and actionable");
        Assert(Widget.KindOf(mixedAgent[0])==CardKind.Note&&!Widget.IsActionable(mixedAgent[0]),"Item without projectPath/threadId is Note and non-actionable");
        Write("priorities.json",new Snapshot(1,DateTimeOffset.Now.ToString("o"),"design-fixture-4kinds","4유형 혼합 검사",mixedUser,mixedAgent,[]));
        ScaleCheck("4kinds",standard);
        using(var mixWidget=new Widget(root,true,directory,1392,1,standard)){
            mixWidget.CreateControl();
            var mixLayout=Render(mixWidget,"native-dark-4kinds");
            var kinds=mixLayout.GetProperty("cardKinds").EnumerateArray().Select(x=>x.GetString()).ToArray();
            var metas=mixLayout.GetProperty("cardMetaTexts").EnumerateArray().Select(x=>x.GetString()!).ToArray();
            Assert(kinds.SequenceEqual(["Session","ProjectNew","ManualProject","Note","Session"]),"All 4 card kinds render in order");
            Assert(metas[2].Contains("요청함"),"ManualProject card displays 요청함 label");
            Assert(metas[3].Contains("메모"),"Unlinked agent Note card displays 메모 label");
            Assert(!metas.Any(m=>m.Contains("다음 작업")),"Default '다음 작업' label is no longer repeated on cards");
            var mixCards=mixLayout.GetProperty("cardBounds").EnumerateArray().ToArray();
            var gap01=mixCards[1].GetProperty("top").GetInt32()-mixCards[0].GetProperty("bottom").GetInt32();
            var gap12=mixCards[2].GetProperty("top").GetInt32()-mixCards[1].GetProperty("bottom").GetInt32();
            Assert(Math.Abs(gap01-14)<=1&&Math.Abs(gap12-14)<=1,$"Card vertical gap stays 14px (got {gap01}, {gap12})");
            // 좌측 컬러 바 부재 확인: 카드 왼쪽 안쪽 +2px와 +10px 배경 픽셀이 같아야 한다.
            using(var mixBmp=new Bitmap(Path.Combine(root,"qa","native-dark-4kinds.png"))){
                var c0=mixCards[0];
                var midY=(c0.GetProperty("top").GetInt32()+c0.GetProperty("bottom").GetInt32())/2;
                var leftX=c0.GetProperty("left").GetInt32();
                Assert(mixBmp.GetPixel(leftX+2,midY)==mixBmp.GetPixel(leftX+10,midY),"Left one-sided color stripe is removed from cards");
                var c2=mixCards[2];
                var c2MidY=(c2.GetProperty("top").GetInt32()+c2.GetProperty("bottom").GetInt32())/2;
                Assert(mixBmp.GetPixel(leftX+10,midY)!=mixBmp.GetPixel(c2.GetProperty("left").GetInt32()+10,c2MidY),"ManualProject card uses distinct surface color from AI Session card");
            }
            // 키보드 Up/Down은 ProcessCmdKey 경로를 통해 실행 가능 카드만 순회(Note 건너뜀)하고 헤더 CTA 문구를 전환한다.
            Assert(mixWidget.TestProcessCmdKey(Keys.Down),"ProcessCmdKey consumes Down arrow for task selection");
            var sel0=Render(mixWidget,"native-dark-4kinds-sel0");
            Assert(mixWidget.TestSelectedAction()?.Id=="u-sess"&&sel0.GetProperty("startButtonText").GetString()=="이어서 시작","Down selects first Session card and switches button to '이어서 시작'");
            Assert(mixWidget.TestProcessCmdKey(Keys.Down),"Second Down moves selection");
            var sel1=Render(mixWidget,"native-dark-4kinds-sel1");
            Assert(mixWidget.TestSelectedAction()?.Id=="u-proj"&&sel1.GetProperty("startButtonText").GetString()=="새 콘솔 시작","Second Down selects ProjectNew card and switches button to '새 콘솔 시작'");
            Assert(mixWidget.TestProcessCmdKey(Keys.Down),"Third Down moves selection");
            Assert(mixWidget.TestSelectedAction()?.Id=="manual-ppp-1","Third Down selects ManualProject card");
            Assert(mixWidget.TestProcessCmdKey(Keys.Down),"Fourth Down skips Note");
            Assert(mixWidget.TestSelectedAction()?.Id=="a-sess","Fourth Down skips non-actionable Note card and lands on agent Session card");
            Assert(mixWidget.TestProcessCmdKey(Keys.Up),"Up moves selection back across Note");
            Assert(mixWidget.TestSelectedAction()?.Id=="manual-ppp-1","Up skips Note card back to ManualProject");
            mixWidget.TestKeyDown(Keys.Escape);
            Assert(mixWidget.TestSelectedAction() is null,"Escape clears keyboard selection");
            // 실행 불가 Note 카드 더블클릭 시 안내 문구가 기록된다.
            var noteRect=mixCards[3];
            mixWidget.TestDoubleClick(new Point(noteRect.GetProperty("left").GetInt32()+12,noteRect.GetProperty("top").GetInt32()+12));
            Assert(mixWidget.TestLastNotice is { Length:>0 } notice&&notice.Contains("연결된 프로젝트나 Pi 세션이 없습니다"),"Double-clicking non-actionable Note card records user notice");
        }
        // 스크롤 페이드(상/하단 조건부 노출) · 하단 페이드 끝단 RGB 수렴 · 스크롤바 Progressive Affordance 검사.
        using(var fadeWidget=new Widget(root,true,directory,620,1,standard)){
            fadeWidget.CreateControl();
            var atTopFade=Render(fadeWidget,"native-dark-fade-top");
            Assert(!atTopFade.GetProperty("fadeTop").GetBoolean()&&atTopFade.GetProperty("fadeBottom").GetBoolean(),"Top scroll position shows bottom fade only");
            // 하단 페이드 마지막 행(taskViewport.bottom - 1)의 좌·중·우 픽셀이 캔버스 배경 RGB에 완전 수렴(채널 오차 <= 2)하는지 검증한다.
            using(var fadeBmp=new Bitmap(Path.Combine(root,"qa","native-dark-fade-top.png"))){
                var vb=Number(atTopFade,"taskViewport","bottom");
                var fc=atTopFade.GetProperty("firstCardBounds");
                var bgSample=fadeBmp.GetPixel(4,vb-1);
                static int MaxChannelDiff(Color a,Color b)=>Math.Max(Math.Abs(a.R-b.R),Math.Max(Math.Abs(a.G-b.G),Math.Abs(a.B-b.B)));
                var leftDiff=MaxChannelDiff(fadeBmp.GetPixel(fc.GetProperty("left").GetInt32(),vb-1),bgSample);
                var midDiff=MaxChannelDiff(fadeBmp.GetPixel(fc.GetProperty("left").GetInt32()+24,vb-1),bgSample);
                var rightDiff=MaxChannelDiff(fadeBmp.GetPixel(fc.GetProperty("right").GetInt32()-1,vb-1),bgSample);
                Assert(leftDiff<=2&&midDiff<=2&&rightDiff<=2,$"Bottom fade edge converges to canvas RGB (diffs L={leftDiff}, M={midDiff}, R={rightDiff})");
                // 스크롤바 Progressive Affordance: 평시(저대비 Ambient) → 뷰포트 호버(토큰 색) → 트랙 호버(강조 색).
                var tx=(Number(atTopFade,"scrollThumb","left")+Number(atTopFade,"scrollThumb","right"))/2;
                var ty=(Number(atTopFade,"scrollThumb","top")+Number(atTopFade,"scrollThumb","bottom"))/2;
                var restThumbPx=fadeBmp.GetPixel(tx,ty);
                var restBgPx=fadeBmp.GetPixel(tx,vb-2);
                Assert(MaxChannelDiff(restThumbPx,restBgPx)>=8,"Resting ambient scrollbar thumb remains subtly visible against canvas");
                fadeWidget.TestHover(new Point(fc.GetProperty("left").GetInt32()+12,fc.GetProperty("top").GetInt32()+12));
                Render(fadeWidget,"native-dark-fade-vhov");
                fadeWidget.TestHover(new Point(tx,ty));
                Render(fadeWidget,"native-dark-fade-thov");
                using var vhovBmp=new Bitmap(Path.Combine(root,"qa","native-dark-fade-vhov.png"));
                using var thovBmp=new Bitmap(Path.Combine(root,"qa","native-dark-fade-thov.png"));
                var vhovThumbPx=vhovBmp.GetPixel(tx,ty);
                var thovThumbPx=thovBmp.GetPixel(tx,ty);
                Assert(MaxChannelDiff(vhovThumbPx,restBgPx)>MaxChannelDiff(restThumbPx,restBgPx)+20,"Viewport hover raises scrollbar thumb contrast over ambient state");
                Assert(thovThumbPx!=vhovThumbPx,"Track hover switches scrollbar thumb to accent color");
            }
            fadeWidget.TestScroll(int.MaxValue);
            var atBottomFade=Render(fadeWidget,"native-dark-fade-bottom");
            Assert(atBottomFade.GetProperty("fadeTop").GetBoolean()&&!atBottomFade.GetProperty("fadeBottom").GetBoolean(),"Bottom scroll position shows top fade only");
            // 상단 페이드 시작 행(taskViewport.top)의 RGB가 캔버스 배경에 수렴하는지 확인한다.
            using(var topFadeBmp=new Bitmap(Path.Combine(root,"qa","native-dark-fade-bottom.png"))){
                var vt=Number(atBottomFade,"taskViewport","top");
                var fc=atBottomFade.GetProperty("cardBounds").EnumerateArray().First();
                var bgSample=topFadeBmp.GetPixel(4,vt);
                static int TopDiff(Color a,Color b)=>Math.Max(Math.Abs(a.R-b.R),Math.Max(Math.Abs(a.G-b.G),Math.Abs(a.B-b.B)));
                Assert(TopDiff(topFadeBmp.GetPixel(fc.GetProperty("left").GetInt32()+20,vt),bgSample)<=2,"Top fade edge converges to canvas RGB");
            }
            // 페이드 하단 절반(fadeBottomHeight/2)에만 걸친 카드는 그려지되 클릭·호버에서 실제 제외되는지 검증한다.
            using(var scrimHitWidget=new Widget(root,true,directory,960,1,standard,ThemeMode.Light)){
                scrimHitWidget.CreateControl();
                var shLayout=Render(scrimHitWidget,"native-light-scrim-hit");
                var shVb=Number(shLayout,"taskViewport","bottom");
                var shVt=Number(shLayout,"taskViewport","top");
                var fBot=shLayout.GetProperty("fadeBottomHeight").GetInt32();
                var fTop=shLayout.GetProperty("fadeTopHeight").GetInt32();
                Assert(fBot>=28&&shLayout.GetProperty("drawnCardCount").GetInt32()==5&&shLayout.GetProperty("clickableCardCount").GetInt32()==4,
                    $"Scrim excludes card peaking only into bottom fade half (drawn={shLayout.GetProperty("drawnCardCount").GetInt32()}, clickable={shLayout.GetProperty("clickableCardCount").GetInt32()}, fadeBot={fBot})");
                foreach(var cbItem in shLayout.GetProperty("clickableBounds").EnumerateArray()){
                    Assert(cbItem.GetProperty("bottom").GetInt32()<=shVb-fBot/2&&cbItem.GetProperty("top").GetInt32()>=shVt+fTop/2,
                        "Every clickable card bound is clamped outside scrim outer half-height");
                }
                var maskedCard=shLayout.GetProperty("cardBounds").EnumerateArray().Last();
                var maskedPt=new Point(maskedCard.GetProperty("left").GetInt32()+20,shVb-3);
                scrimHitWidget.TestHover(maskedPt);
                Assert(!scrimHitWidget.TestPointerIsHand(),"Hovering card strip inside outer scrim half does not show Hand cursor");
                scrimHitWidget.TestClick(maskedPt);
                Assert(scrimHitWidget.TestSelectedAction() is null,"Clicking card strip inside outer scrim half does not select card");
            }
        }
        // 다크 모드에서도 상·하단 Smoothstep Scrim 종단 RGB 수렴 검증.
        using(var darkFadeWidget=new Widget(root,true,directory,620,1,standard,ThemeMode.Dark)){
            darkFadeWidget.CreateControl();
            var dTop=Render(darkFadeWidget,"native-darkmode-fade-top");
            using(var dBmp=new Bitmap(Path.Combine(root,"qa","native-darkmode-fade-top.png"))){
                var vb=Number(dTop,"taskViewport","bottom");
                var fc=dTop.GetProperty("firstCardBounds");
                var bgSample=dBmp.GetPixel(4,vb-1);
                static int DFadeDiff(Color a,Color b)=>Math.Max(Math.Abs(a.R-b.R),Math.Max(Math.Abs(a.G-b.G),Math.Abs(a.B-b.B)));
                Assert(DFadeDiff(dBmp.GetPixel(fc.GetProperty("left").GetInt32()+24,vb-1),bgSample)<=2,"Dark mode bottom fade edge converges to canvas RGB");
            }
            darkFadeWidget.TestScroll(int.MaxValue);
            var dBot=Render(darkFadeWidget,"native-darkmode-fade-bottom");
            using(var dBotBmp=new Bitmap(Path.Combine(root,"qa","native-darkmode-fade-bottom.png"))){
                var vt=Number(dBot,"taskViewport","top");
                var fc=dBot.GetProperty("cardBounds").EnumerateArray().First();
                var bgSample=dBotBmp.GetPixel(4,vt);
                static int DTopDiff(Color a,Color b)=>Math.Max(Math.Abs(a.R-b.R),Math.Max(Math.Abs(a.G-b.G),Math.Abs(a.B-b.B)));
                Assert(DTopDiff(dBotBmp.GetPixel(fc.GetProperty("left").GetInt32()+20,vt),bgSample)<=2,"Dark mode top fade edge converges to canvas RGB");
            }
        }
        // Visual Invariant (a)(c): 100/125/150/200%에서 라이트 2px Contact Shadow + 백색 번짐 0건 / 다크 B-v3b Edge-Free 상단 키라인 + Strict Inset 호버·선택 + 경계 텍스트(e0182c3) 음절 유실 0건.
        var boundaryItems=new[]{
            new ActionItem("ADE-Blue","확인 중인 작업이 없을 때 Enable-Startup.ps1로 위젯 예약 작업 우선순위(-Priority 4, e0182c3)를 재등록하고 위젯 재시작","로컬 커밋(e0182c3)과 로드맵에 사용자 몫으로 남아 있어 예약 작업 재등록 및 위젯 재시작 후 Priority 4가 실제 적용됩니다.","next","high","경계 검사",root,"01a28813-0c61-7795-9fce-6a466e2df933","bnd-1","ai"),
            new ActionItem("긴토큰","아무띄어쓰기없는아주긴한글프로젝트작업설명문자열테스트케이스입니다확인해주세요","오토파일럿 실전 주행이 1막 8층에서 종료된 뒤 에이전트가 다음 진행 방향에 대한 사용자 선택을 기다리고 있습니다.","decision","high","단일토큰 검사",root,null,"bnd-2","ai"),
        };
        Write("priorities.json",new Snapshot(1,DateTimeOffset.Now.ToString("o"),"design-fixture-invariants","시각 불변조건 검사",boundaryItems,[],[]));
        var themeEngine=ThemeEngine.Load(root);
        var lightTheme=themeEngine.Resolve(ThemeMode.Light);
        var darkTheme=themeEngine.Resolve(ThemeMode.Dark);
        static int Diff(Color a,Color b)=>Math.Max(Math.Abs(a.R-b.R),Math.Max(Math.Abs(a.G-b.G),Math.Abs(a.B-b.B)));
        static int LumaSum(Color c)=>c.R+c.G+c.B;
        foreach(var factor in new[]{1f,1.25f,1.5f,2f}){
            // Light mode (B-v3: pure white card + 2px Contact Shadow)
            using var invWidget=new Widget(root,true,directory,720,factor,standard,ThemeMode.Light);invWidget.CreateControl();
            var invLayout=Render(invWidget,$"native-light-inv-{factor*100:0}");
            Assert(invLayout.GetProperty("textOverflow").GetArrayLength()==0,$"Light invariant {factor*100:0}%: zero textOverflow");
            var titles=invLayout.GetProperty("cardTitleLines").EnumerateArray().Select(x=>x.GetString()!).ToArray();
            var reasons=invLayout.GetProperty("cardReasonLines").EnumerateArray().Select(x=>x.GetString()!).ToArray();
            Assert(titles.Length==2&&titles[0].Contains("… ")&&titles[0].EndsWith("위젯 재시작")&&!titles[0].Contains("...")&&!titles[0].Contains("e0182c3)…"),$"Light invariant {factor*100:0}%: boundary title preserves Korean predicate with balanced middle ellipsis ({titles[0]})");
            Assert(titles.All(t=>!t.Split('\n')[0].EndsWith("…")),$"Light invariant {factor*100:0}%: non-final first title line never truncates with ellipsis");
            Assert(titles[1].Contains('\n'),$"Light invariant {factor*100:0}%: single unbroken token wraps to 2 lines ({titles[1]})");
            Assert(reasons.All(r=>r.EndsWith("…")&&!r.EndsWith(" …")&&!r.Contains("...")),$"Light invariant {factor*100:0}%: reasons clamp cleanly without trailing space before ellipsis");
            using(var invBmp=new Bitmap(Path.Combine(root,"qa",$"native-light-inv-{factor*100:0}.png"))){
                var c0=invLayout.GetProperty("cardBounds").EnumerateArray().First();
                int cl=c0.GetProperty("left").GetInt32(),ct=c0.GetProperty("top").GetInt32(),cr=c0.GetProperty("right").GetInt32(),cb=c0.GetProperty("bottom").GetInt32();
                int midX=(cl+cr)/2,midY=(ct+cb)/2,penW=Math.Max(1,(int)MathF.Floor(factor));
                var bgSide=invBmp.GetPixel(4,midY);var bgTop=invBmp.GetPixel(4,ct-1);var bgBot0=invBmp.GetPixel(4,cb);var bgBot1=invBmp.GetPixel(4,cb+penW);
                var sh0=invBmp.GetPixel(midX,cb);var sh1=invBmp.GetPixel(midX,cb+penW);
                Assert(Diff(invBmp.GetPixel(cl-1,midY),bgSide)<=1&&Diff(invBmp.GetPixel(cr,midY),bgSide)<=1&&Diff(invBmp.GetPixel(midX,ct-1),bgTop)<=1,$"Light invariant {factor*100:0}%: zero 1px outer card bleed on left/right/top");
                Assert(LumaSum(sh0)<LumaSum(bgBot0)&&LumaSum(sh1)<LumaSum(bgBot1)&&LumaSum(sh0)<=LumaSum(sh1)&&sh0.R<=bgBot0.R&&sh0.G<=bgBot0.G&&sh0.B<=bgBot0.B,$"Light invariant {factor*100:0}%: bottom 2px renders smooth contact shadow without white bleed");
                Assert(Diff(invBmp.GetPixel(cl,midY),lightTheme.BorderSubtle)<=1&&Diff(invBmp.GetPixel(cr-1,midY),lightTheme.BorderSubtle)<=1&&Diff(invBmp.GetPixel(midX,ct),lightTheme.BorderSubtle)<=1&&Diff(invBmp.GetPixel(midX,cb-1),lightTheme.BorderSubtle)<=1,$"Light invariant {factor*100:0}%: exact crisp border color on all 4 edges");
                Assert(Diff(invBmp.GetPixel(cl+penW,midY),lightTheme.Card)<=1&&Diff(invBmp.GetPixel(cr-1-penW,midY),lightTheme.Card)<=1&&Diff(invBmp.GetPixel(midX,ct+penW),lightTheme.Card)<=1&&Diff(invBmp.GetPixel(midX,cb-1-penW),lightTheme.Card)<=1,$"Light invariant {factor*100:0}%: exact card fill immediately inside border on all 4 edges");
            }
            // Dark mode (B-v3b Swiss Instrument: Edge-Free Elevation + 1px top luminous keyline + Strict-Inset hover/select)
            using var darkInvWidget=new Widget(root,true,directory,720,factor,standard,ThemeMode.Dark);darkInvWidget.CreateControl();
            var darkInvLayout=Render(darkInvWidget,$"native-dark-inv-{factor*100:0}");
            Assert(darkInvLayout.GetProperty("textOverflow").GetArrayLength()==0,$"Dark invariant {factor*100:0}%: zero textOverflow");
            using(var darkBmp=new Bitmap(Path.Combine(root,"qa",$"native-dark-inv-{factor*100:0}.png"))){
                var c0=darkInvLayout.GetProperty("cardBounds").EnumerateArray().First();
                int cl=c0.GetProperty("left").GetInt32(),ct=c0.GetProperty("top").GetInt32(),cr=c0.GetProperty("right").GetInt32(),cb=c0.GetProperty("bottom").GetInt32();
                int midX=(cl+cr)/2,midY=(ct+cb)/2,penW=Math.Max(1,(int)MathF.Floor(factor));
                var bgSide=darkBmp.GetPixel(4,midY);var bgTop=darkBmp.GetPixel(4,ct-1);var bgBot=darkBmp.GetPixel(4,cb);
                Assert(Diff(darkBmp.GetPixel(cl-1,midY),bgSide)<=1&&Diff(darkBmp.GetPixel(cr,midY),bgSide)<=1&&Diff(darkBmp.GetPixel(midX,ct-1),bgTop)<=1&&Diff(darkBmp.GetPixel(midX,cb),bgBot)<=1,$"Dark B-v3b invariant {factor*100:0}%: zero 1px outer card bleed on all 4 edges");
                Assert(Diff(darkBmp.GetPixel(cl,midY),darkTheme.Card)<=1&&Diff(darkBmp.GetPixel(cr-1,midY),darkTheme.Card)<=1&&Diff(darkBmp.GetPixel(midX,cb-1),darkTheme.Card)<=1,$"Dark B-v3b invariant {factor*100:0}%: edge-free left/right/bottom card fill");
                Assert(LumaSum(darkBmp.GetPixel(midX,ct))>LumaSum(darkTheme.Card)&&Diff(darkBmp.GetPixel(midX,ct+penW),darkTheme.Card)<=1,$"Dark B-v3b invariant {factor*100:0}%: top 1px luminous keyline sits cleanly inside card top edge");
            }
            if(factor==1f){
                var c0=darkInvLayout.GetProperty("cardBounds").EnumerateArray().First();
                int cl=c0.GetProperty("left").GetInt32(),ct=c0.GetProperty("top").GetInt32(),cr=c0.GetProperty("right").GetInt32(),cb=c0.GetProperty("bottom").GetInt32();
                int midX=(cl+cr)/2,midY=(ct+cb)/2;
                darkInvWidget.TestHover(new Point(cl+12,ct+12));
                Render(darkInvWidget,"native-dark-inv-hover");
                using(var hBmp=new Bitmap(Path.Combine(root,"qa","native-dark-inv-hover.png"))){
                    var bgSide=hBmp.GetPixel(4,midY);var bgTop=hBmp.GetPixel(4,ct-1);var bgBot=hBmp.GetPixel(4,cb);
                    Assert(Diff(hBmp.GetPixel(cl-1,midY),bgSide)<=1&&Diff(hBmp.GetPixel(cr,midY),bgSide)<=1&&Diff(hBmp.GetPixel(midX,ct-1),bgTop)<=1&&Diff(hBmp.GetPixel(midX,cb),bgBot)<=1,"Dark B-v3b hover stays strictly inset with zero 1px outer expansion");
                    Assert(Diff(hBmp.GetPixel(midX,ct),darkTheme.BorderStrong)<=1&&Diff(hBmp.GetPixel(cl,midY),darkTheme.BorderStrong)<=1&&Diff(hBmp.GetPixel(midX,ct+1),darkTheme.CardHover)<=1,"Dark B-v3b hover replaces top keyline with single crisp inset border without double line");
                }
                darkInvWidget.TestClick(new Point(cl+12,ct+12));
                Render(darkInvWidget,"native-dark-inv-select");
                using(var sBmp=new Bitmap(Path.Combine(root,"qa","native-dark-inv-select.png"))){
                    var bgSide=sBmp.GetPixel(4,midY);var bgTop=sBmp.GetPixel(4,ct-1);var bgBot=sBmp.GetPixel(4,cb);
                    Assert(Diff(sBmp.GetPixel(cl-1,midY),bgSide)<=1&&Diff(sBmp.GetPixel(cr,midY),bgSide)<=1&&Diff(sBmp.GetPixel(midX,ct-1),bgTop)<=1&&Diff(sBmp.GetPixel(midX,cb),bgBot)<=1,"Dark B-v3b selected 2px border stays strictly inset with zero outer bleed");
                    Assert(Diff(sBmp.GetPixel(midX,ct),darkTheme.AccentFill)<=1&&Diff(sBmp.GetPixel(midX,ct+1),darkTheme.AccentFill)<=1&&Diff(sBmp.GetPixel(midX,ct+2),darkTheme.CardHover)<=1,"Dark B-v3b selected 2px border sits strictly inside card footprint");
                }
            }
        }
        // 다음 검사들을 위해 4유형 픽스처 복원 + [+] 아이콘 4면 픽셀 대칭 실측 (100/125/150/200%) + 테마 토글 스위치 핫스왑 검사.
        Write("priorities.json",new Snapshot(1,DateTimeOffset.Now.ToString("o"),"design-fixture-4kinds","4유형 혼합 검사",mixedUser,mixedAgent,[]));
        foreach(var factor in new[]{1f,1.25f,1.5f,2f}){
            using var iconWidget=new Widget(root,true,directory,720,factor,Fixture(todoFile),ThemeMode.Light);iconWidget.CreateControl();
            Render(iconWidget,$"native-light-icons-{factor*100:0}");
            var iconBoxes=iconWidget.TestIconBoxes;
            Assert(iconBoxes.Length>=4,"All 4 card icon boxes recorded");
            var plusIcon=iconBoxes.First(b=>b.Kind=="ProjectNew");
            Assert((plusIcon.Box.Width-plusIcon.Stroke)%2==0&&(plusIcon.Box.Height-plusIcon.Stroke)%2==0,
                $"[+] icon {factor*100:0}% matches outer-box/stroke pixel parity (box={plusIcon.Box.Width}x{plusIcon.Box.Height}, stroke={plusIcon.Stroke})");
            using var iconBmp=new Bitmap(Path.Combine(root,"qa",$"native-light-icons-{factor*100:0}.png"));
            var b=plusIcon.Box;
            var cardBg=lightTheme.CardProject;
            // 수평 중앙선에서 좌측 테두리 내측 ~ 십자 세로축 ~ 우측 테두리 내측 사이의 빈 픽셀 폭을 실측해 좌우 완전 대칭 검증.
            var midY=b.Top+b.Height/2;
            var midX=b.Left+b.Width/2;
            bool IsInk(Color px)=>Diff(px,cardBg)>=25;
            int leftInner=b.Left; while(leftInner<b.Right&&IsInk(iconBmp.GetPixel(leftInner,midY))) leftInner++;
            int rightInner=b.Right-1; while(rightInner>=b.Left&&IsInk(iconBmp.GetPixel(rightInner,midY))) rightInner--;
            int topInner=b.Top; while(topInner<b.Bottom&&IsInk(iconBmp.GetPixel(midX,topInner))) topInner++;
            int botInner=b.Bottom-1; while(botInner>=b.Top&&IsInk(iconBmp.GetPixel(midX,botInner))) botInner--;
            int hLeftGap=0; for(var x=leftInner;x<b.Right&&!IsInk(iconBmp.GetPixel(x,midY));x++) hLeftGap++;
            int hRightGap=0; for(var x=rightInner;x>=b.Left&&!IsInk(iconBmp.GetPixel(x,midY));x--) hRightGap++;
            int vTopGap=0; for(var y=topInner;y<b.Bottom&&!IsInk(iconBmp.GetPixel(midX,y));y++) vTopGap++;
            int vBotGap=0; for(var y=botInner;y>=b.Top&&!IsInk(iconBmp.GetPixel(midX,y));y--) vBotGap++;
            // 십자 팔의 양끝(중심에서 좌우/상하로)과 테두리 내측 사이 빈 여백이 완전 대칭(0px 오차)인지 확인한다.
            Assert(hLeftGap>=1&&hLeftGap==hRightGap&&vTopGap>=1&&vTopGap==vBotGap,
                $"[+] icon {factor*100:0}% 4-way inner margins are pixel-symmetric (L={hLeftGap}, R={hRightGap}, T={vTopGap}, B={vBotGap})");
            foreach(var item in iconBoxes.Take(4)){
                var inkCount=0;
                for(var y=item.Box.Top;y<item.Box.Bottom;y++)
                    for(var x=item.Box.Left;x<item.Box.Right;x++)
                        if(Diff(iconBmp.GetPixel(x,y),iconBmp.GetPixel(item.Box.Left-2,item.Box.Top))>=18) inkCount++;
                Assert(inkCount>=12,$"Card icon {item.Kind} {factor*100:0}% renders crisp visible strokes inside its box (inkPx={inkCount})");
            }
        }
        // 헤더 테마 토글 버튼 배치 · 1클릭 라이트↔다크 핫스왑 · widget.theme 설정 파싱 검증.
        {
            var thSettingsDir=Path.Combine(directory,"theme-settings-test");Directory.CreateDirectory(thSettingsDir);
            var thEnv=new System.Collections.Hashtable(StringComparer.OrdinalIgnoreCase){["ADE_SETTINGS_DIR"]=thSettingsDir};
            File.WriteAllText(Path.Combine(thSettingsDir,"settings.json"),"{\"widget\":{}}");
            Assert(WidgetSettings.Read(directory,thEnv).ThemePreference==ThemePreference.System,"Default widget.theme is system");
            File.WriteAllText(Path.Combine(thSettingsDir,"settings.json"),"{\"widget\":{\"theme\":\"dark\"}}");
            Assert(WidgetSettings.Read(directory,thEnv).ThemePreference==ThemePreference.Dark,"widget.theme=dark parsed cleanly");
            File.WriteAllText(Path.Combine(thSettingsDir,"settings.json"),"{\"widget\":{\"theme\":\"light\"}}");
            Assert(WidgetSettings.Read(directory,thEnv).ThemePreference==ThemePreference.Light,"widget.theme=light parsed cleanly");
            File.WriteAllText(Path.Combine(thSettingsDir,"settings.json"),"{\"widget\":{\"theme\":\"neon\"}}");
            var badThemeRejected=false;try{WidgetSettings.Read(directory,thEnv);}catch(InvalidDataException){badThemeRejected=true;}
            Assert(badThemeRejected,"Invalid widget.theme value is rejected");

            using var toggleWidget=new Widget(root,true,directory,960,1,standard,ThemeMode.Light);toggleWidget.CreateControl();
            var beforeToggle=Render(toggleWidget,"native-toggle-light");
            var tb=beforeToggle.GetProperty("themeButtonBounds");
            var mb=beforeToggle.GetProperty("monitorButtonBounds");
            Assert(toggleWidget.TestResolvedTheme=="light"&&tb.GetProperty("width").GetInt32()==36&&tb.GetProperty("height").GetInt32()==36&&mb.GetProperty("left").GetInt32()-tb.GetProperty("right").GetInt32()==8,
                "Header themeButton is 36x36 positioned 8px left of monitorButton");
            toggleWidget.TestToggleTheme();
            var afterToggle=Render(toggleWidget,"native-toggle-dark");
            Assert(toggleWidget.TestResolvedTheme=="dark"&&afterToggle.GetProperty("resolvedTheme").GetString()=="dark","One-click theme toggle hot-swaps Light -> Dark");
            using(var lb=new Bitmap(Path.Combine(root,"qa","native-toggle-light.png")))using(var db=new Bitmap(Path.Combine(root,"qa","native-toggle-dark.png"))){
                var fc=beforeToggle.GetProperty("firstCardBounds");
                var sx=fc.GetProperty("left").GetInt32()+12;var sy=fc.GetProperty("top").GetInt32()+12;
                Assert(lb.GetPixel(sx,sy)!=db.GetPixel(sx,sy),"Theme toggle updates rendered card surface pixels immediately");
            }
            toggleWidget.TestToggleTheme();
            Assert(toggleWidget.TestResolvedTheme=="light","Second click hot-swaps Dark -> Light");
            // 테마 토글 직후에도 Down + Enter 키보드 라우팅이 정상 가로채기되는지 확인한다.
            Assert(toggleWidget.TestProcessCmdKey(Keys.Down)&&toggleWidget.TestSelectedAction() is not null&&toggleWidget.TestProcessCmdKey(Keys.Enter),"ProcessCmdKey routes Down and Enter after theme toggle");
            // theme-preference.txt 읽기·쓰기 왕복 및 깨진 값 무시 검증.
            var prefDir=Path.Combine(directory,"theme-pref-test");
            Assert(ThemeEngine.TryReadOverride(prefDir) is null,"Missing theme-preference.txt returns null");
            ThemeEngine.WriteOverride(prefDir,ThemePreference.Dark);
            Assert(ThemeEngine.TryReadOverride(prefDir)==ThemePreference.Dark,"WriteOverride/TryReadOverride round-trips dark");
            ThemeEngine.WriteOverride(prefDir,ThemePreference.System);
            Assert(ThemeEngine.TryReadOverride(prefDir)==ThemePreference.System,"WriteOverride/TryReadOverride round-trips system");
            File.WriteAllText(Path.Combine(prefDir,"theme-preference.txt"),"bogus");
            Assert(ThemeEngine.TryReadOverride(prefDir) is null,"Invalid theme-preference.txt falls back to null");
        }

        // ─── 작업 3 불변식 검증: 제안 1~5 및 5대 엣지 케이스 가드레일 ───
        // (1) Bullet-Graph 1px 페이스 눈금(트랙·채움 막대 위 고대비) + Fable 주간 19% 경고 문구 충돌 없음 (100/125/150% 라이트·다크).
        {
            var paceNow=DateTimeOffset.Now;
            Write("usage-claude.json",new UsageReading(1,"claude","subscription","ok",paceNow.AddMinutes(-5).ToString("o"),[
                new("5시간",40,paceNow.AddMinutes(90).ToString("o")),       // 60% 남음, 시간 30% 남음 -> 눈금이 파란 채움 막대 위!
                new("Fable 주간",81,paceNow.AddHours(60).ToString("o")),    // 19% 남음, 시간 35.7% 남음 -> 페이스 경고 + 눈금이 빈 트랙 위!
                new("주간",49,paceNow.AddHours(84).ToString("o"))           // 51% 남음, 시간 50% 남음 -> 정상
            ],"5시간 40% · Fable 주간 81% · 주간 49%","claude_cli_usage"));
            foreach(var mode in new[]{ThemeMode.Light,ThemeMode.Dark}){
                var mName=mode==ThemeMode.Dark?"dark":"light";
                foreach(var factor in new[]{1f,1.25f,1.5f}){
                    using var paceWidget=new Widget(root,true,directory,720,factor,Fixture(null,bothRows[0]),mode);
                    paceWidget.CreateControl();
                    var pLayout=Render(paceWidget,$"native-{mName}-pace-{factor*100:0}");
                    Assert(pLayout.GetProperty("textOverflow").GetArrayLength()==0,$"Pace {mName} {factor*100:0}%: zero textOverflow with warning reset suffix");
                    if(factor==1f){
                        using var pBmp=new Bitmap(Path.Combine(root,"qa",$"native-{mName}-pace-100.png"));
                        var gauges=pLayout.GetProperty("usageGaugeBounds").GetProperty("claude").EnumerateArray().ToArray();
                        // 5시간 막대(채움 위 눈금)와 Fable 주간 막대(트랙 위 눈금) 모두 막대 중앙선에서 눈금 대비가 뚜렷한지 확인한다.
                        var g0=gauges[0];
                        int g0X=g0.GetProperty("x").GetInt32(),g0Y=g0.GetProperty("y").GetInt32(),g0W=g0.GetProperty("width").GetInt32(),g0H=g0.GetProperty("height").GetInt32();
                        var fillSample=pBmp.GetPixel(g0X+10,g0Y+g0H/2);
                        var maxFillTickDiff=0;
                        var expTick0=g0X+(int)Math.Round(g0W*0.30);
                        for(var dx=-3;dx<=3;dx++) maxFillTickDiff=Math.Max(maxFillTickDiff,Diff(pBmp.GetPixel(expTick0+dx,g0Y+g0H/2),fillSample));
                        Assert(maxFillTickDiff>=40,$"Pace tick on filled blue bar is clearly legible in {mName} (diff={maxFillTickDiff})");
                        var g1=gauges[1];
                        int g1X=g1.GetProperty("x").GetInt32(),g1Y=g1.GetProperty("y").GetInt32(),g1W=g1.GetProperty("width").GetInt32(),g1H=g1.GetProperty("height").GetInt32();
                        var trackSample=pBmp.GetPixel(g1X+g1W-8,g1Y+g1H/2);
                        var maxTrackTickDiff=0;
                        var expTick1=g1X+(int)Math.Round(g1W*(60.0/168.0));
                        for(var dx=-3;dx<=3;dx++) maxTrackTickDiff=Math.Max(maxTrackTickDiff,Diff(pBmp.GetPixel(expTick1+dx,g1Y+g1H/2),trackSample));
                        Assert(maxTrackTickDiff>=40,$"Pace tick on empty gauge track is clearly legible in {mName} (diff={maxTrackTickDiff})");
                    }
                }
            }
            // 기존 usage 픽스처 복원
            Write("usage-claude.json",new UsageReading(1,"claude","subscription","ok",recentAt,[new("5시간",3),new("주간",7)],"5시간 3% · 주간 7%","claude_cli_usage"));
        }

        // (2) 대기 에이전트 인라인 접기(decision만 접고 blocked 원인 보존) + Delete 완료 시 에이전트 카드 즉시 복원 + Ctrl+Z 세션 Undo + 툴팁 캐시.
        {
            var pairUser=new[]{
                new ActionItem("Sample-Studio","출발 소스·목표 용도·예산 3가지를 결정해 회신","사용자 결정 대기 중","decision","high","Pi 2026-12-19",root,"01a2882c-6cb9-71f0-9324-bcf1a9b2adc5","p-dec","ai"),
                new ActionItem("ADE-Blue","프로덕션 빌드 권한 문제 해결","EACCES 권한 오류로 빌드 파이프라인이 중단됨","blocked","high","Pi 2026-12-19",root,"01a29999-6cb9-71f0-9324-bcf1a9b2adc5","p-blk","ai"),
            };
            var pairAgent=new[]{
                new ActionItem("Sample-Studio","화풍 앵커 준비 및 프리셋 설계 진행","사용자 회신 직후 진행","next","high","Pi 2026-12-19",root,"01a2882c-6cb9-71f0-9324-bcf1a9b2adc5","p-agent-dec","ai"),
                new ActionItem("ADE-Blue","빌드 통과 후 릴리즈 패키징 진행","권한 해소 후 진행","next","high","Pi 2026-12-19",root,"01a29999-6cb9-71f0-9324-bcf1a9b2adc5","p-agent-blk","ai"),
            };
            Write("priorities.json",new Snapshot(1,DateTimeOffset.Now.ToString("o"),"design-fixture-pair","페어링·Undo 검사",pairUser,pairAgent,[]));
            using var pairWidget=new Widget(root,true,directory,960,1,standard,ThemeMode.Light);
            pairWidget.CreateControl();
            var pBase=Render(pairWidget,"native-light-pair-base");
            var pairedIds=pBase.GetProperty("pairedAgentIds").EnumerateArray().Select(x=>x.GetString()).ToArray();
            var pReasons=pBase.GetProperty("cardReasonLines").EnumerateArray().Select(x=>x.GetString()!).ToArray();
            Assert(pairedIds.SequenceEqual(["p-agent-dec"])&&pBase.GetProperty("drawnCardCount").GetInt32()==3,
                "Decision card collapses matching waiting agent inline while blocked card keeps its agent separate");
            Assert(pReasons[0].StartsWith("→ 이어서 에이전트 ·")&&pReasons[1].Contains("EACCES 권한 오류"),
                "Decision card shows inline agent summary and blocked card preserves its root-cause reason intact");

            // 툴팁 캐시 검증: 같은 카드 안 1px 이동 5회에도 SetToolTip은 1회만 호출된다.
            var c0=pBase.GetProperty("cardBounds").EnumerateArray().First();
            int cx=c0.GetProperty("left").GetInt32()+14,cy=c0.GetProperty("top").GetInt32()+14;
            pairWidget.TestHover(new Point(cx,cy));
            var countAfterFirst=pairWidget.TestTooltipUpdateCount;
            for(var dx=1;dx<=5;dx++) pairWidget.TestHover(new Point(cx+dx,cy));
            Assert(pairWidget.TestTooltipUpdateCount==countAfterFirst,"MovePointer caches lastTooltipText and avoids resetting WinForms tooltip timer");

            // 선택 없는 Delete는 무시되고, 선택 후 Delete는 즉시 완료 처리 + 접혔던 에이전트 카드 복원 + 5초 안내 소멸 후에도 Ctrl+Z 복구 성공.
            Assert(!pairWidget.TestProcessCmdKey(Keys.Delete),"Delete does nothing without explicit card selection");
            pairWidget.TestClick(new Point(cx,cy));
            Assert(pairWidget.TestSelectedAction()?.Id=="p-dec","Clicked decision card is selected");
            Assert(pairWidget.TestProcessCmdKey(Keys.Delete),"Delete dismisses selected decision card");
            var afterDel=Render(pairWidget,"native-light-pair-deleted");
            Assert(afterDel.GetProperty("pairedAgentIds").GetArrayLength()==0&&afterDel.GetProperty("drawnCardCount").GetInt32()==3&&afterDel.GetProperty("reviewText").GetString()!.Contains("Ctrl+Z"),
                "Dismissing decision card resurfaces paired agent card and shows transient undo hint");
            // 5초 헤더 안내 소멸 시뮬레이션 뒤에도 세션 Undo 스택으로 Ctrl+Z 복구.
            pairWidget.TestClearTransientNotice();
            Assert(pairWidget.TestProcessCmdKey(Keys.Control|Keys.Z),"Ctrl+Z restores dismissed card even after transient header notice expires");
            var afterUndo=Render(pairWidget,"native-light-pair-undo");
            Assert(afterUndo.GetProperty("pairedAgentIds").EnumerateArray().Select(x=>x.GetString()).SequenceEqual(["p-agent-dec"]),
                "Ctrl+Z restores decision card and re-pairs its waiting agent cleanly");
        }

        // (3) 헤더 Heartbeat 4상태(Ok/Delayed/Error/Paused) + Cold-Boot Graceful Degradation 검증.
        {
            var hbDir=Path.Combine(directory,"heartbeat-test");Directory.CreateDirectory(hbDir);
            var hbTodo=Path.Combine(hbDir,"priorities.json");
            var hbNow=DateTimeOffset.Now;
            File.WriteAllText(hbTodo,JsonSerializer.Serialize(new Snapshot(1,hbNow.AddHours(-5).ToString("o"),"hb","hb",mixedUser,[],[]),Program.Json));
            using var hbWidget=new Widget(root,true,hbDir,720,1,Fixture(hbTodo),ThemeMode.Light);
            hbWidget.CreateControl();
            // Cold-Boot: todo-refresh-status.json 미존재 시 거짓 '갱신 실패' 오경보 금지.
            var cold=Render(hbWidget,"native-light-hb-cold");
            Assert(cold.GetProperty("heartbeatState").GetString()=="ok"&&!cold.GetProperty("reviewText").GetString()!.Contains("실패"),
                "Cold-boot without todo-refresh-status.json degrades gracefully to ok without false error");
            // 정상 확인(내용 갱신 후 변화 없음 -> HH:mm 확인 병기).
            var statusFile=Path.Combine(hbDir,"todo-refresh-status.json");
            File.WriteAllText(statusFile,JsonSerializer.Serialize(new{status="unchanged",checkedAt=hbNow.AddMinutes(-5).ToString("o"),intervalMinutes=30}));
            hbWidget.TestReloadRefreshStatus();
            var hbOk=Render(hbWidget,"native-light-hb-ok");
            Assert(hbOk.GetProperty("heartbeatState").GetString()=="ok"&&hbOk.GetProperty("reviewText").GetString()!.Contains("확인"),
                "Fresh unchanged status shows ok state with check clock");
            // 확인 지연(65분 경과 -> delayed).
            File.WriteAllText(statusFile,JsonSerializer.Serialize(new{status="unchanged",checkedAt=hbNow.AddMinutes(-65).ToString("o"),intervalMinutes=30}));
            hbWidget.TestReloadRefreshStatus();
            var hbDelayed=Render(hbWidget,"native-light-hb-delayed");
            Assert(hbDelayed.GetProperty("heartbeatState").GetString()=="delayed"&&hbDelayed.GetProperty("reviewText").GetString()!.Contains("확인 지연"),
                "65-minute stale check transitions heartbeat to delayed");
            // 백오프(backoff) 상태는 정상이 아니라 delayed('재시도 대기')로 유지된다.
            File.WriteAllText(statusFile,JsonSerializer.Serialize(new{status="backoff",checkedAt=hbNow.AddMinutes(-2).ToString("o"),reason="직전 실패 백오프",intervalMinutes=30}));
            hbWidget.TestReloadRefreshStatus();
            var hbBackoff=Render(hbWidget,"native-light-hb-backoff");
            Assert(hbBackoff.GetProperty("heartbeatState").GetString()=="delayed"&&hbBackoff.GetProperty("reviewText").GetString()!.Contains("재시도 대기"),
                "backoff status stays in delayed state instead of clearing to ok");
            // 부팅·절전 복귀 직후(activeSince가 5분 전)에는 어젯밤 checkedAt으로도 거짓 '갱신 실패'를 띄우지 않는다.
            var snapForHb=new Snapshot(1,hbNow.AddHours(-10).ToString("o"),"hb","hb",mixedUser,[],[]);
            var wakeHb=Widget.EvaluateHeartbeat(false,snapForHb,null,hbNow.AddHours(-10),new TodoRefreshStatus("unchanged",hbNow.AddHours(-8),null,30),hbNow,activeSince:hbNow.AddMinutes(-5));
            Assert(wakeHb.State==HeartbeatState.Ok,"Wake/boot activeSince grace suppresses false morning failure alarm");
            // 갱신 실패(source_error -> error).
            File.WriteAllText(statusFile,JsonSerializer.Serialize(new{status="source_error",checkedAt=hbNow.AddMinutes(-2).ToString("o"),reason="세션 읽기 오류",intervalMinutes=30}));
            hbWidget.TestReloadRefreshStatus();
            var hbErr=Render(hbWidget,"native-light-hb-error");
            Assert(hbErr.GetProperty("heartbeatState").GetString()=="error"&&hbErr.GetProperty("reviewText").GetString()!.Contains("갱신 실패"),
                "source_error status transitions heartbeat to error");
            // 일시정지(paused -> paused with || bars).
            File.WriteAllText(Path.Combine(hbDir,"paused"),"paused");
            using var hbPausedWidget=new Widget(root,true,hbDir,720,1,Fixture(hbTodo),ThemeMode.Light);
            hbPausedWidget.CreateControl();
            var hbPaused=Render(hbPausedWidget,"native-light-hb-paused");
            Assert(hbPaused.GetProperty("heartbeatState").GetString()=="paused"&&hbPaused.GetProperty("reviewText").GetString()!.Contains("일시정지"),
                "Paused file transitions heartbeat to paused state");
        }

        // (4) 확인 필요/막힘 호버 동적 말줄임(긴 프로젝트명 충돌 없음) + 인-시투 실행 피드백(Launching/Opened/Failed) 검증.
        {
            var longProjItem=new ActionItem("샘플 스튜디오 (SMP) 아주 긴 프로젝트 이름","이미지 샘플 12장 생성 방향 확정","확인 필요 호버 동적 말줄임 검사","decision","high","Pi 2026-12-19",root,"01a2882c-6cb9-71f0-9324-bcf1a9b2adc5","long-dec","ai");
            Write("priorities.json",new Snapshot(1,DateTimeOffset.Now.ToString("o"),"design-fixture-launch","호버·실행 피드백 검사",[longProjItem],[],[]));
            foreach(var factor in new[]{1f,1.25f,1.5f}){
                using var lw=new Widget(root,true,directory,720,factor,Fixture(todoFile),ThemeMode.Dark);
                lw.CreateControl();
                var idleL=Render(lw,$"native-dark-launch-idle-{factor*100:0}");
                var lc=idleL.GetProperty("cardBounds").EnumerateArray().First();
                lw.TestHover(new Point(lc.GetProperty("left").GetInt32()+12,lc.GetProperty("top").GetInt32()+12));
                var hovL=Render(lw,$"native-dark-launch-hov-{factor*100:0}");
                Assert(hovL.GetProperty("textOverflow").GetArrayLength()==0&&hovL.GetProperty("cardMetaTexts").EnumerateArray().First().GetString()!.Contains("확인 필요 · 이어가기"),
                    $"Alert hover {factor*100:0}% shows '확인 필요 · 이어가기' without project collision");
                if(factor==1f){
                    lw.TestSetLaunchFeedback(longProjItem,CardLaunchStatus.Launching);
                    var launchingL=Render(lw,"native-dark-launch-busy");
                    Assert(launchingL.GetProperty("cardMetaTexts").EnumerateArray().First().GetString()!.Contains("여는 중…")&&launchingL.GetProperty("startButtonText").GetString()=="여는 중…",
                        "Launching state displays in-situ '여는 중…' on card and header button");
                    using(var lBmp=new Bitmap(Path.Combine(root,"qa","native-dark-launch-busy.png"))){
                        int midX=(lc.GetProperty("left").GetInt32()+lc.GetProperty("right").GetInt32())/2;
                        int topY=lc.GetProperty("top").GetInt32();
                        Assert(Diff(lBmp.GetPixel(midX,topY),darkTheme.AccentFill)<=2,"Launching state lights top 1px card edge in accent.fill");
                    }
                    lw.TestSetLaunchFeedback(longProjItem,CardLaunchStatus.Opened);
                    var openedL=Render(lw,"native-dark-launch-opened");
                    Assert(openedL.GetProperty("cardMetaTexts").EnumerateArray().First().GetString()!.Contains("열림"),"Opened state displays in-situ '열림'");
                    lw.TestSetLaunchFeedback(longProjItem,CardLaunchStatus.Failed,"ADE 서버 응답 시간 초과");
                    var failedL=Render(lw,"native-dark-launch-failed");
                    Assert(failedL.GetProperty("cardMetaTexts").EnumerateArray().First().GetString()!.Contains("열지 못함")&&lw.TestLastNotice=="ADE 서버 응답 시간 초과",
                        "Failed state displays in-situ '열지 못함' without stealing focus");
                    // 여는 중의 다른 누름은 버리되 버렸다고 알린다. 카드 없는 '작업 시작'도 여는 중임을 보인다.
                    lw.TestNewConsoleLaunch(true);
                    Assert(Render(lw,"native-dark-launch-console").GetProperty("startButtonText").GetString()=="여는 중…","Start button without a selection shows '여는 중…' while a new console opens");
                    lw.TestStartWork(longProjItem);
                    Assert(Render(lw,"native-dark-launch-refused").GetProperty("reviewText").GetString()=="다른 Pi 세션을 여는 중입니다","Opening a card while another launch is running says so instead of ignoring the press");
                    lw.TestClearTransientNotice();lw.TestStartWork(null);
                    Assert(Render(lw,"native-dark-launch-again").GetProperty("reviewText").GetString()=="이미 여는 중입니다","Pressing the same launch again says it is already opening");
                    lw.TestNewConsoleLaunch(false);lw.TestClearTransientNotice();
                    lw.TestSetLaunchFeedback(longProjItem,CardLaunchStatus.Launching);lw.TestStartWork(null);
                    Assert(Render(lw,"native-dark-launch-card-first").GetProperty("reviewText").GetString()=="다른 Pi 세션을 여는 중입니다","Start work during a card launch is refused with a notice");
                    lw.TestSetLaunchFeedback(longProjItem,CardLaunchStatus.Opened);lw.TestClearTransientNotice();lw.TestStartWork(longProjItem);
                    var settledL=Render(lw,"native-dark-launch-settled");
                    Assert(settledL.GetProperty("startButtonText").GetString()=="작업 시작"&&settledL.GetProperty("reviewText").GetString()!.Contains("여는 중")==false,"No refusal remains once the launch has settled");
                }
            }
            Write("priorities.json",new Snapshot(1,DateTimeOffset.Now.ToString("o"),"design-fixture-4kinds","4유형 혼합 검사",mixedUser,mixedAgent,[]));
        }
        // theme.json v2 전 토큰 sRGB 색역 무클리핑(ΔC <= 0.002) + 라이트/다크 이중 대비(WCAG 2.1 AA + APCA |Lc|) 검증.
        foreach(var g in themeEngine.GamutAudit){
            var deltaC=g.RequestedC-g.MappedC;
            Assert(deltaC<=0.002,$"sRGB gamut unclipped [{g.Mode}.{g.Key}] (reqC={g.RequestedC:0.000}, mapC={g.MappedC:0.000}, dC={deltaC:0.0000})");
        }
        foreach(var modeTokens in new[]{lightTheme,darkTheme}){
            var m=modeTokens.IsDark?"dark":"light";
            foreach(var (label,fg,bg,minWcag,minApca) in new (string,Color,Color,double,double)[]{
                ("text.primary on card",modeTokens.TextPrimary,modeTokens.Card,4.5,75),
                ("text.primary on manualCard",modeTokens.TextPrimary,modeTokens.ManualCard,4.5,75),
                ("text.primary on canvas",modeTokens.TextPrimary,modeTokens.Canvas,4.5,75),
                ("text.secondary on card",modeTokens.TextSecondary,modeTokens.Card,4.5,65),
                ("text.secondary on canvas",modeTokens.TextSecondary,modeTokens.Canvas,4.5,65),
                ("manual.secondary on manualCard",modeTokens.ManualSecondary,modeTokens.ManualCard,4.5,65),
                ("text.muted on card",modeTokens.TextMuted,modeTokens.Card,4.5,60),
                ("text.muted on cardHover",modeTokens.TextMuted,modeTokens.CardHover,4.5,60),
                ("text.muted on cardProject",modeTokens.TextMuted,modeTokens.CardProject,4.5,60),
                ("text.muted on canvas",modeTokens.TextMuted,modeTokens.Canvas,4.5,60),
                ("manual.muted on manualCard",modeTokens.ManualMuted,modeTokens.ManualCard,4.5,60),
                ("manual.muted on manualCardHover",modeTokens.ManualMuted,modeTokens.ManualCardHover,4.5,60),
                ("accent.ink on card",modeTokens.AccentInk,modeTokens.Card,4.5,60),
                ("accent.onFill on accent.fill",modeTokens.AccentOnFill,modeTokens.AccentFill,4.5,70),
                ("attention on card",modeTokens.Attention,modeTokens.Card,4.5,60),
                ("attention on canvas",modeTokens.Attention,modeTokens.Canvas,4.5,60),
                ("attention on manualCard",modeTokens.Attention,modeTokens.ManualCard,4.5,60),
                ("manual.accent on manualCard",modeTokens.ManualAccent,modeTokens.ManualCard,4.5,60),
                ("button.start.ink on button.start.fill",modeTokens.ButtonStartInk,modeTokens.ButtonStartFill,4.5,60),
                ("gauge.fill on canvas",modeTokens.GaugeFill,modeTokens.Canvas,3.0,0),
                ("button.start.border on canvasTop",modeTokens.ButtonStartBorder,modeTokens.CanvasTop,3.0,0),
                ("scrollbar.thumb on canvasTop",modeTokens.ScrollbarThumb,modeTokens.CanvasTop,3.0,0)
            }){
                var wcag=Oklch.WcagContrast(fg,bg);
                var apca=Math.Abs(Oklch.ApcaContrast(fg,bg));
                Assert(wcag>=minWcag,$"[{m}] WCAG {label} is {wcag:0.00}:1 (min {minWcag:0.0}:1)");
                if(minApca>0) Assert(apca>=minApca,$"[{m}] APCA {label} is |Lc| {apca:0.0} (min {minApca:0})");
            }
        }
        // Phase 3: theme.json v2 web.bg 불투명(A=255) 및 라이트/다크 표면 정합성 + Widget 역방향 테마 핸들러 검증.
        Assert(lightTheme.WebBg.A==255 && darkTheme.WebBg.A==255,"web.bg tokens must be opaque (A=255) for WinForms/WebView2 Zero-FOUC");
        Assert(lightTheme.WebBg==lightTheme.Card,"light web.bg matches white.998 reading canvas");
        Assert(darkTheme.WebBg==darkTheme.ManualCard && Math.Abs(darkTheme.WebBg.B-darkTheme.WebBg.R)<=4 && darkTheme.WebBg!=darkTheme.Canvas,"dark web.bg matches carbon.214 exactly and stays distinct from widget canvas");
        using(var monitorThemeWidget=new Widget(root,true,directory,null,1,standard,ThemeMode.Light)){
            monitorThemeWidget.CreateControl();
            monitorThemeWidget.RequestThemeToggleFromMonitor();
            Assert(monitorThemeWidget.BackColor==darkTheme.Canvas,"RequestThemeToggleFromMonitor switches Widget from Light to Dark");
            monitorThemeWidget.RequestThemePreferenceFromMonitor(ThemePreference.Light);
            Assert(monitorThemeWidget.BackColor==lightTheme.Canvas,"RequestThemePreferenceFromMonitor switches Widget back to Light");
        }
        // 신규 토큰이 없는 구형 13키 theme.json(밝은 테마 960px 스크롤 + 다크 테마 1120px) 양쪽 하위 호환 렌더 검사.
        var legacyRoot=Path.Combine(directory,"legacy-theme-root");Directory.CreateDirectory(legacyRoot);
        var legacyLightTheme=new Dictionary<string,string>{
            ["background"]="oklch(94.6% 0.011 258)",["backgroundTop"]="oklch(95.4% 0.012 258)",["backgroundBottom"]="oklch(93.8% 0.010 258)",
            ["card"]="oklch(99.2% 0.004 256)",["cardHover"]="oklch(97.2% 0.011 258)",["placeholder"]="oklch(96.0% 0.008 258)",
            ["foreground"]="oklch(19.5% 0.020 262)",["secondary"]="oklch(34.5% 0.022 260)",["muted"]="oklch(45.5% 0.018 258)",
            ["accent"]="oklch(49.5% 0.165 256)",["progress"]="oklch(54.0% 0.145 254)",["border"]="oklch(86.2% 0.013 258)",["attention"]="oklch(50.5% 0.130 50)"
        };
        File.WriteAllText(Path.Combine(legacyRoot,"theme.json"),JsonSerializer.Serialize(legacyLightTheme,Program.Json));
        using(var legacyLight960=new Widget(legacyRoot,true,directory,960,1,standard)){
            legacyLight960.CreateControl();
            var l960=Render(legacyLight960,"native-light-legacy-960");
            Assert(l960.GetProperty("renderedCardCount").GetInt32()==5&&l960.GetProperty("textOverflow").GetArrayLength()==0&&l960.GetProperty("themeButtonBounds").GetProperty("width").GetInt32()==0,"Legacy 13-key light theme at 960px renders all 5 cards without text overflow and hides theme toggle");
        }
        var legacyDarkTheme=new Dictionary<string,string>{
            ["background"]="oklch(18% 0.022 258)",["backgroundTop"]="oklch(20.5% 0.026 259)",["backgroundBottom"]="oklch(17.2% 0.020 256)",
            ["card"]="oklch(25.5% 0.030 258)",["cardHover"]="oklch(28.5% 0.040 255)",["placeholder"]="oklch(22.0% 0.022 258)",
            ["foreground"]="oklch(95% 0.009 250)",["secondary"]="oklch(77.5% 0.022 254)",["muted"]="oklch(68.5% 0.022 254)",
            ["accent"]="oklch(78% 0.14 244)",["progress"]="oklch(70% 0.095 245)",["border"]="oklch(33% 0.026 258)",["attention"]="oklch(81% 0.105 83)"
        };
        File.WriteAllText(Path.Combine(legacyRoot,"theme.json"),JsonSerializer.Serialize(legacyDarkTheme,Program.Json));
        using(var legacyDark=new Widget(legacyRoot,true,directory,1120,1,standard)){
            legacyDark.CreateControl();
            var ld=Render(legacyDark,"native-dark-legacy-theme");
            Assert(ld.GetProperty("drawnCardCount").GetInt32()==5&&ld.GetProperty("textOverflow").GetArrayLength()==0&&ld.GetProperty("themeButtonBounds").GetProperty("width").GetInt32()==0,"Legacy 13-key dark theme renders all 5 card types cleanly with fallback tokens");
            using var darkBmp=new Bitmap(Path.Combine(root,"qa","native-dark-legacy-theme.png"));
            var dc=ld.GetProperty("cardBounds").EnumerateArray().First();
            int dl=dc.GetProperty("left").GetInt32(),dt=dc.GetProperty("top").GetInt32(),dr=dc.GetProperty("right").GetInt32(),db=dc.GetProperty("bottom").GetInt32();
            int dmx=(dl+dr)/2,dmy=(dt+db)/2;
            var darkBg=darkBmp.GetPixel(4,dmy);
            static int DDiff(Color a,Color b)=>Math.Max(Math.Abs(a.R-b.R),Math.Max(Math.Abs(a.G-b.G),Math.Abs(a.B-b.B)));
            Assert(DDiff(darkBmp.GetPixel(dl-1,dmy),darkBg)<=1&&DDiff(darkBmp.GetPixel(dr,dmy),darkBg)<=1,"Dark theme card has zero 1px outer bleed");
        }
        passed=true;
        File.WriteAllText(Path.Combine(root,"qa","design-native-test.json"),JsonSerializer.Serialize(new{passed=true,verifiedAt=DateTimeOffset.Now,checks,apiCallsAdded=0,scope="Isolated native Windows Forms rendering and command handlers; no physical desktop input"},Program.Json));
        } catch (Exception ex) {
            throw new Exception($"{ex.Message} (fixture preserved at: {directory})", ex);
        } finally {
            if (passed && Directory.Exists(directory)) Directory.Delete(directory, true);
        }
    }
}
