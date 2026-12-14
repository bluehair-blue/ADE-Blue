using System.Text.Json;

namespace AdeNext;

static class WidgetDesignTest
{
    internal static void Run(string root)
    {
        var directory=Path.Combine(Path.GetTempPath(),"adenext-widget-design-"+Guid.NewGuid().ToString("N"));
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
        var user=Enumerable.Range(1,3).Select(i=>new ActionItem("샘플 프로젝트","긴 제목이 들어가는 경우에도 중요한 다음 할 일을 여유 있게 표시하고 자세한 내용은 툴팁으로 확인합니다","근거 한 문장이 제목 아래에 두 줄까지 표시되어 다음 행동을 바로 정할 수 있습니다.","decision","high","격리된 디자인 검사",root,null,"user-"+i)).ToArray();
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
            foreach(var name in new[]{"firstCardBounds","monitorButtonBounds"})foreach(var edge in new[]{"left","top","right","bottom"})yield return Number(layout,name,edge);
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
            Assert(!layout.GetProperty("todoShown").GetBoolean()&&layout.GetProperty("titleText").GetString()=="ADE Next"&&layout.GetProperty("drawnSections").GetArrayLength()==0&&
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
        var manualOnly=new[]{new ActionItem("수동프로젝트","Claude 요청함으로 추가된 할 일","경로와 스레드 없음","next","high","Claude 요청함",null,null,"manual-1")};
        Assert(!Widget.IsActionable(manualOnly[0]),"Manual todo without projectPath/threadId is not actionable for Pi launch");
        Write("priorities.json",new Snapshot(1,DateTimeOffset.Now.ToString("o"),"design-fixture-manual","수동 카드",manualOnly,[],[]));
        using(var manualWidget=new Widget(root,true,directory,null,1,standard)){
            manualWidget.CreateControl();
            var manualLayout=Render(manualWidget,"native-dark-manual-card");
            Assert(manualLayout.GetProperty("drawnCardCount").GetInt32()==1,"Manual card renders normally in widget");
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
