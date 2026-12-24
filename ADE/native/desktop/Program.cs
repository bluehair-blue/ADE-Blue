using System.Diagnostics;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Windows.Forms;

internal static class Program {
 [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left,Top,Right,Bottom; }
 [StructLayout(LayoutKind.Sequential)] struct Input { public uint type; public InputUnion u; }
 [StructLayout(LayoutKind.Explicit)] struct InputUnion { [FieldOffset(0)] public MouseInput mouse; [FieldOffset(0)] public KeyInput key; }
 [StructLayout(LayoutKind.Sequential)] struct MouseInput { public int dx,dy; public uint mouseData,flags,time; public UIntPtr extra; }
 [StructLayout(LayoutKind.Sequential)] struct KeyInput { public ushort vk,scan; public uint flags,time; public UIntPtr extra; }
 delegate bool EnumProc(IntPtr h,IntPtr p);
 [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback,IntPtr p);
 [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h,out Rect r);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h,StringBuilder b,int n);
 [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
 [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
 [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h,int command);
 [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] static extern bool SetCursorPos(int x,int y);
 [DllImport("user32.dll")] static extern uint SendInput(uint count,Input[] inputs,int size);
 [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h,IntPtr dc,uint flags);
 [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
 static string Title(IntPtr h){var b=new StringBuilder(1024);GetWindowText(h,b,b.Capacity);return b.ToString();}
 static object Info(IntPtr h){GetWindowRect(h,out var r);GetWindowThreadProcessId(h,out var pid);return new {window=h.ToInt64().ToString(),title=Title(h),pid,width=r.Right-r.Left,height=r.Bottom-r.Top,minimized=IsIconic(h)};}
 static void Check(IntPtr h){if(!IsWindowVisible(h)||IsIconic(h))throw new Exception("창이 보이지 않거나 최소화되어 있습니다.");GetWindowThreadProcessId(h,out var pid);var name=Process.GetProcessById((int)pid).ProcessName;if(name.Contains("AdeBlue",StringComparison.OrdinalIgnoreCase)||name.Contains("AdeNext",StringComparison.OrdinalIgnoreCase)||(Title(h).Contains("TriadFlow",StringComparison.OrdinalIgnoreCase)||Title(h).Contains("ADE Blue ·",StringComparison.OrdinalIgnoreCase)||Title(h).Contains("ADE ·",StringComparison.OrdinalIgnoreCase)||Title(h).Contains("ADE Pi [",StringComparison.OrdinalIgnoreCase)))throw new Exception("에이전트 제어 앱 자체 창은 조작하지 않습니다.");}
 static void Send(params Input[] input){if(SendInput((uint)input.Length,input,Marshal.SizeOf<Input>())!=input.Length)throw new Exception("Windows가 입력을 허용하지 않았습니다.");}
 static Input Key(ushort code,bool up=false,bool unicode=false)=>new(){type=1,u=new(){key=new(){vk=unicode?(ushort)0:code,scan=unicode?code:(ushort)0,flags=(up?2u:0u)|(unicode?4u:0u)}}};
 [STAThread] static void Main(string[] args){
  SetProcessDpiAwarenessContext(new IntPtr(-4));Console.InputEncoding=Encoding.UTF8;Console.OutputEncoding=new UTF8Encoding(false);
  if(args.Contains("--fixture")){ApplicationConfiguration.Initialize();var f=new Form{Text="ADE verification fixture",Width=700,Height=420,StartPosition=FormStartPosition.CenterScreen};var box=new TextBox{Name="entry",Left=40,Top=70,Width=500,Font=new Font("Segoe UI",18)};var label=new Label{Text="Waiting",Left=40,Top=210,Width=560,Height=70,Font=new Font("Segoe UI",18)};var button=new Button{Text="Apply",Left=40,Top=135,Width=160,Height=55};button.Click+=(_,_)=>{label.Text=box.Text; if(args.Length>1)File.WriteAllText(args[1],box.Text);};f.Controls.AddRange([box,button,label]);f.Shown+=(_,_)=>ShowWindow(f.Handle,5);Application.Run(f);return;}
  try {using var doc=JsonDocument.Parse(Console.ReadLine()??"{}");var a=doc.RootElement;string Get(string key)=>a.TryGetProperty(key,out var v)?v.ToString():"";int Number(string key)=>a.TryGetProperty(key,out var v)?v.GetInt32():0;var action=Get("action");object result;
   if(action=="windows"){var windows=new List<object>();EnumWindows((h,_)=>{if(IsWindowVisible(h)&&Title(h).Length>0){try{Check(h);windows.Add(Info(h));}catch{}}return true;},IntPtr.Zero);result=new{windows};}
   else {var h=new IntPtr(long.Parse(Get("window")));Check(h);GetWindowRect(h,out var r);
    if(action=="capture") {var width=r.Right-r.Left;var height=r.Bottom-r.Top;if(width<=0||height<=0||width>10000||height>10000)throw new Exception("창 크기를 확인해 주세요.");using var bitmap=new Bitmap(width,height);using(var g=Graphics.FromImage(bitmap)){var dc=g.GetHdc();bool printed;try{printed=PrintWindow(h,dc,2);}finally{g.ReleaseHdc(dc);}if(!printed)throw new Exception("이 창의 화면 캡처를 지원하지 않습니다.");}using var bytes=new MemoryStream();bitmap.Save(bytes,ImageFormat.Png);result=new{info=Info(h),image=Convert.ToBase64String(bytes.ToArray())};}
    else {SetForegroundWindow(h);Thread.Sleep(90);if(GetForegroundWindow()!=h)throw new Exception("Windows가 대상 창으로의 전환을 허용하지 않았습니다.");
     if(action=="click"){int x=Number("x"),y=Number("y");if(x<0||y<0||x>=r.Right-r.Left||y>=r.Bottom-r.Top)throw new Exception("창 바깥 좌표입니다.");if(!SetCursorPos(r.Left+x,r.Top+y))throw new Exception("포인터 이동 실패");Send(new(){type=0,u=new(){mouse=new(){flags=2}}},new(){type=0,u=new(){mouse=new(){flags=4}}});}
     else if(action=="type"){foreach(var ch in Get("text"))Send(Key(ch,unicode:true),Key(ch,true,true));}
     else if(action=="keys"){var keys=new Dictionary<string,ushort>{{"ENTER",13},{"TAB",9},{"ESC",27},{"BACKSPACE",8},{"DELETE",46},{"UP",38},{"DOWN",40},{"LEFT",37},{"RIGHT",39},{"CTRL+A",65},{"CTRL+C",67},{"CTRL+V",86},{"CTRL+S",83}};var key=Get("key");if(!keys.TryGetValue(key,out var code))throw new Exception("지원하지 않는 키입니다.");if(key.StartsWith("CTRL+"))Send(Key(17),Key(code),Key(code,true),Key(17,true));else Send(Key(code),Key(code,true));}
     else if(action=="scroll")Send(new Input(){type=0,u=new(){mouse=new(){flags=0x800,mouseData=unchecked((uint)Math.Clamp(Number("delta"),-1200,1200))}}});
     else throw new Exception("지원하지 않는 동작입니다.");result=new{ok=true,info=Info(h)};
    }
   }Console.WriteLine(JsonSerializer.Serialize(result));
  }catch(Exception e){Console.WriteLine(JsonSerializer.Serialize(new{error=e.Message}));Environment.ExitCode=1;}
 }
}


