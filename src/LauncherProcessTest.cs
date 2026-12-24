using System.Diagnostics;
using System.Text.Json;

namespace AdeBlue;

static class LauncherProcessTest
{
    internal static async Task Run(string root)
    {
        var node=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),"nodejs","node.exe");
        if(!File.Exists(node))node=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),"nodejs-lts","node.exe");
        Process Start(string script) {
            var info=new ProcessStartInfo(node){UseShellExecute=false,CreateNoWindow=true,RedirectStandardOutput=true,RedirectStandardError=true};
            info.ArgumentList.Add("-e");info.ArgumentList.Add(script);
            return Process.Start(info)!;
        }
        var checks=new List<string>();
        const string inherited="const c=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},4000)'],{stdio:'inherit',windowsHide:true,detached:true});c.unref();console.log('holder:'+c.pid);console.error('launcher diagnostic');";
        using(var original=Start(inherited)) {
            var stdout=original.StandardOutput.ReadToEndAsync();var stderr=original.StandardError.ReadToEndAsync();
            await original.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10));await Task.Delay(100);
            if(stdout.IsCompleted||stderr.IsCompleted)throw new Exception("Inherited-pipe regression was not reproduced");
            checks.Add("Original unbounded output reads remain pending after launcher exit");
            await Task.WhenAll(stdout,stderr).WaitAsync(TimeSpan.FromSeconds(10));
        }
        using(var process=Start(inherited)) {
            var result=await AdeIntegration.ReadLauncherAsync(process,TimeSpan.FromSeconds(10),TimeSpan.FromMilliseconds(200)).WaitAsync(TimeSpan.FromSeconds(5));
            if(process.ExitCode!=0||!result.DrainTimedOut||!result.Error.Contains("launcher diagnostic"))throw new Exception("Inherited pipes did not finish with diagnostics");
            using var holder=Process.GetProcessById(int.Parse(result.Output.Trim().Split(':')[1]));
            if(holder.HasExited)throw new Exception("Detached child was not preserved");
            checks.Add("Bounded drain completes while detached child stays alive and diagnostics survive");
            await holder.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10));
        }
        using(var process=Start("console.log('ok');console.error('failure detail');process.exitCode=7")) {
            var result=await AdeIntegration.ReadLauncherAsync(process,TimeSpan.FromSeconds(10),TimeSpan.FromSeconds(1));
            if(process.ExitCode!=7||result.DrainTimedOut||!result.Output.Contains("ok")||!result.Error.Contains("failure detail"))throw new Exception("Exit/error reporting changed");
            checks.Add("Nonzero exit preserves stderr and stdout");
        }
        using(var process=Start("console.log('x'.repeat(100000));console.error('y'.repeat(100000))")) {
            var result=await AdeIntegration.ReadLauncherAsync(process,TimeSpan.FromSeconds(10),TimeSpan.FromSeconds(1));
            if(result.Output.Length!=2400||result.Error.Length!=2400||process.ExitCode!=0)throw new Exception("Output bounds or pipe draining failed");
            checks.Add("Large output drains without unbounded capture or pipe deadlock");
        }
        using(var process=Start("setTimeout(()=>{},1200)")) {
            try { await AdeIntegration.ReadLauncherAsync(process,TimeSpan.FromMilliseconds(100),TimeSpan.FromMilliseconds(100));throw new Exception("Missing timeout"); }
            catch(TimeoutException) { if(process.HasExited)throw new Exception("Timeout terminated launcher"); }
            await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10));
            checks.Add("Exit timeout preserves running process");
        }
        Directory.CreateDirectory(Path.Combine(root,"qa"));
        File.WriteAllText(Path.Combine(root,"qa","ade-launcher-tests.json"),JsonSerializer.Serialize(new{at=DateTimeOffset.Now,passed=true,checks},Program.Json));
    }
}
