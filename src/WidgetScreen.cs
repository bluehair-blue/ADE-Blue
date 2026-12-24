using System.Runtime.InteropServices;

namespace AdeBlue;

// 위젯을 둘 모니터와 그 배율. 고르는 규칙은 모니터 목록을 받는 함수라 장비 없이 검사한다.
sealed record ScreenInfo(string DeviceName, bool Primary, Rectangle WorkArea, float Scale = 1);

static class WidgetScreen
{
    // choice: null(주 모니터), 번호(\\.\DISPLAYn의 n), 장치 이름. 적힌 모니터가 없으면 주 모니터.
    internal static int Choose(IReadOnlyList<ScreenInfo> screens,string? choice)
    {
        var primary=Math.Max(0,screens.ToList().FindIndex(screen=>screen.Primary));
        if(choice is null)return primary;
        var name=choice.Length>0&&choice.All(char.IsAsciiDigit)?@"\\.\DISPLAY"+choice:choice;
        var found=screens.ToList().FindIndex(screen=>string.Equals(screen.DeviceName,name,StringComparison.OrdinalIgnoreCase));
        return found>=0?found:primary;
    }

    internal static ScreenInfo[] Current()
        => Screen.AllScreens.Select(screen=>new ScreenInfo(screen.DeviceName,screen.Primary,screen.WorkingArea,ScaleOf(screen))).ToArray();

    // 원격 접속 전환이나 모니터를 빼는 순간에는 목록이 빌 수 있다. 그때는 시스템 작업 영역을 100%로 쓰고 2초 뒤 다시 본다.
    internal static ScreenInfo Pick(string? choice)
    {
        var screens=Current();
        return screens.Length==0?new ScreenInfo("",true,SystemInformation.WorkingArea):screens[Choose(screens,choice)];
    }

    // 모니터의 유효 DPI ÷ 96. 프로세스가 모니터별 DPI 인식(PerMonitorV2)이라 모니터마다 다르게 온다.
    static float ScaleOf(Screen screen)
    {
        var center=new Native.Point{X=screen.Bounds.Left+screen.Bounds.Width/2,Y=screen.Bounds.Top+screen.Bounds.Height/2};
        var monitor=MonitorFromPoint(center,2);
        return monitor!=IntPtr.Zero&&GetDpiForMonitor(monitor,0,out var dpi,out _)==0&&dpi>0?dpi/96f:1;
    }
    [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(Native.Point point,uint flags);
    [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr monitor,int type,out uint dpiX,out uint dpiY);

    internal static void SelfTest()
    {
        var one=new[]{new ScreenInfo(@"\\.\DISPLAY1",true,new(0,0,2560,1392))};
        var two=new[]{new ScreenInfo(@"\\.\DISPLAY1",true,new(0,0,1920,1032)),new ScreenInfo(@"\\.\DISPLAY2",false,new(1920,0,2560,1392),1.5f)};
        var secondPrimary=new[]{new ScreenInfo(@"\\.\DISPLAY1",false,new(-1920,0,1920,1040)),new ScreenInfo(@"\\.\DISPLAY2",true,new(0,0,3840,2112),2f)};
        void Check(bool ok,string message){if(!ok)throw new Exception(message);}
        Check(Choose(one,null)==0&&Choose(one,"2")==0&&Choose(one,@"\\.\DISPLAY9")==0,"Single monitor choice");
        Check(Choose(two,null)==0&&Choose(two,"2")==1&&Choose(two,@"\\.\display2")==1&&Choose(two,"3")==0&&Choose(two,"아무 이름")==0,"Two monitor choice");
        Check(Choose(secondPrimary,null)==1&&Choose(secondPrimary,"1")==0,"Primary is not always the first monitor");
        Check(Choose(two,"")==0&&Choose([],"2")==0,"Empty choice or empty monitor list falls back");
        // 고른 모니터의 오른쪽 끝에, 그 모니터의 배율로 키운 폭으로 놓인다.
        var chosen=two[Choose(two,"2")];
        Check(Widget.PlacementFor(chosen.WorkArea,(int)Math.Round(432*chosen.Scale))==new Rectangle(3832,0,648,1392),"Placement on scaled second monitor");
        var left=secondPrimary[Choose(secondPrimary,"1")];
        Check(Widget.PlacementFor(left.WorkArea,432)==new Rectangle(-432,0,432,1040),"Placement on monitor left of primary");
    }
}
