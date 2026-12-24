import {randomUUID} from 'node:crypto';
import {configuredConnections,transportOf,CLAUDE_CLI_TRANSPORT} from './connections.mjs';

// scripts/Start-PiSurface.ps1의 Get-CallerProblem이 적는 까닭.
const fallbackReasons={
 'caller-unspecified':'호출한 콘솔이 어느 것인지 전달되지 않음',
 'caller-not-running':'호출한 콘솔의 실행 기록을 찾지 못함',
 'caller-title-unknown':'호출한 콘솔의 창 제목이 아직 기록되지 않음',
 'foreground-not-terminal':'맨 앞 창이 Windows Terminal이 아님',
 'foreground-other-window':'맨 앞 터미널 탭이 이 콘솔이 아님',
};
const narrowHint=layout=>layout==='tab'?'':' 창이 좁으면 분할되지 않을 수 있으니 /split tab을 쓰세요.';

export function installSplitCommand(pi,{openSplit,getSession}){
 let pending=false;
 const labels={right:'오른쪽 분할',down:'아래쪽 분할',tab:'새 탭'};
 pi.registerCommand('split',{
  description:'새 Pi 콘솔 열기',
  getArgumentCompletions:prefix=>Object.entries(labels).filter(([value])=>value.startsWith(prefix.trim())).map(([value,label])=>({value,label})),
  handler:async(args,ctx)=>{
   if(pending){ctx.ui.notify('Pi 창을 여는 중입니다. 중복 실행하지 않았습니다.','warning');return;}
   let layout=args.trim();
   if(!layout){const choice=await ctx.ui.select('새 Pi 콘솔 · 놓을 자리',Object.values(labels));if(!choice)return;layout=Object.keys(labels).find(key=>labels[key]===choice);}
   if(!labels[layout]){ctx.ui.notify('/split right, /split down, /split tab 중 선택하세요.','warning');return;}
   pending=true;const id=randomUUID();
   try{
    const session=getSession(),provider=configuredConnections().find(connection=>connection.provider===ctx.model?.provider&&transportOf(connection)!==CLAUDE_CLI_TRANSPORT)?.id;
    const result=await openSplit({id,layout,...(provider?{provider,model:ctx.model.id,thinkingLevel:session.thinkingLevel}:{})});
    const fallback=result.placement==='fallback-new-tab';
    const opened=fallback?`현재 창을 확인하지 못해 새 탭으로 열었습니다(${fallbackReasons[result.placementReason]||result.placementReason||'까닭이 기록되지 않음'}).`:'새 Pi 콘솔을 열었습니다.';
    if(result.status==='error')ctx.ui.notify(`Pi 창 확인 필요: ${result.error}${narrowHint(layout)}`,'warning');
    else ctx.ui.notify(`${opened} 그 콘솔의 지시는 ADE 관제 화면에 따로 나타납니다. 기존 대화는 유지됩니다.`,fallback?'warning':'info');
   }catch(error){ctx.ui.notify(`Pi 창 결과 확인 필요 (${id}): ${error.message}. 새 Pi 콘솔이 열렸는지 먼저 확인하세요. 자동 재실행하지 않았습니다.${narrowHint(layout)}`,'error');}
   finally{pending=false;}
  },
 });
}
