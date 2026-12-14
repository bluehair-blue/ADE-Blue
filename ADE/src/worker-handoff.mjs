// 위임 워커의 실행이 구독 단계(AGY, Claude CLI)와 Pi 세션 사이를 넘어갈 때 세 단계가 함께 쓰는 기억과 실행 순서.
// 뒤 단계는 앞 단계가 맡았던 실행을 보지 못한다: Claude CLI 세션은 AGY의 것을, Pi 세션은 AGY와 Claude CLI의 것을 모른다.
// 단계 자체는 agy-worker.mjs와 claude-worker.mjs가 만들고, worker.mjs가 여기서 만든 기억 하나를 둘에 넘긴다.

const NOTE_LIMIT=12_000;
const clipped=text=>{const value=String(text??'');return value.length>NOTE_LIMIT?value.slice(0,NOTE_LIMIT)+'\n[truncated]':value;};
/**
 * 뒤 단계에 보낼 지시. 앞 단계가 맡았던 것 중 필요한 것을 지시 앞에 붙인다.
 * missed: 이 워커에서 다른 단계가 답한 앞 실행들({instruction,answer}).
 * attempt, attempts: 이번 지시를 앞 단계가 하다가 넘긴 경우 {result,toolSteps}. 여럿이면 일어난 순서대로 attempts에 준다.
 */
export function handoffMessage(message,{missed=[],attempt,attempts=[]}={}){
 const notes=missed.map(turn=>`An earlier run on this worker was handled by another agent session whose history you cannot see.\nIts instruction was:\n${clipped(turn.instruction)}\n\nIts final answer was:\n${clipped(turn.answer)}`);
 for(const tried of [...attempts,...(attempt?[attempt]:[])])if(tried.toolSteps>0||tried.result?.text)notes.push(`An earlier attempt at the instruction below, by another agent, stopped before it was finished${tried.result?.message?` (${tried.result.message.replace(/\s+/g,' ').slice(0,300)})`:''}. It may already have changed files or run commands. Check the current state first, then complete the instruction without repeating work that is already done.${tried.result?.text?`\nIts last answer was:\n${clipped(tried.result.text)}`:''}`);
 return notes.length?`${notes.join('\n\n')}\n\nInstruction:\n${message}`:message;
}

// 받는 단계가 보지 못하는 앞 단계들.
const UNSEEN={agy:['claudeCli'],claudeCli:['agy'],pi:['agy','claudeCli']};

/**
 * 워커 하나의 넘김 기억. 실행을 넘어 남는 것과 실행마다 새로 시작하는 것을 나눠 든다.
 * 남는 것: 구독 단계가 답한 실행들(turns), 받는 단계마다 어디까지 전했는지(seen), Pi 세션이 이어받았는지(piTookOver).
 * begin()이 비우는 것: 이번 실행에서 멈춘 시도들(attempts), 답한 길에 쌓인 사유(trail), 마지막으로 넘긴 단계(last).
 * limit: 받는 단계 하나에 붙이는 앞 실행의 수.
 */
export function createWorkerHandoff({limit=3}={}){
 let turns=[],seq=0,attempts=[],trail=[],last,served,piTookOver=false;
 const seen={agy:0,claudeCli:0,pi:0};
 const missedFor=consumer=>turns.filter(turn=>UNSEEN[consumer].includes(turn.stage)&&turn.seq>seen[consumer]).slice(-limit);
 const routeLabel=tail=>[...trail,tail].filter(Boolean).join(' → ');
 return {
  /** 실행 하나를 시작한다. */
  begin(){attempts=[];trail=[];last=served=undefined;},
  /** 구독 단계(stage)가 이 지시에 답했다. 넘김은 여기서 끝나고 최신 대화 주체는 구독으로 돌아온다. 받는 단계가 둘이라 붙이는 수의 두 배까지 남긴다. */
  answered(stage,instruction,answer){turns=[...turns,{seq:++seq,stage,instruction,answer}].slice(-limit*2);last=served=undefined;piTookOver=false;},
  /** 구독 단계가 답하지 못하고 넘긴다. label은 답한 길에 남길 그 단계의 사유다. */
  stopped(stage,result,{toolSteps=0,label}={}){attempts.push({stage,result,toolSteps});last={stage,result};if(label)trail.push(label);},
  /** 받는 단계가 아직 전해 받지 못한 앞 실행들. */
  missedFor,
  /** 받는 단계에 보낼 지시: 보지 못한 앞 실행들과 이번 실행에서 멈춘 시도들을 붙인다. */
  messageFor(consumer,message){return handoffMessage(message,{missed:missedFor(consumer),attempts:attempts.filter(tried=>UNSEEN[consumer].includes(tried.stage))});},
  /** 받는 단계가 그 지시로 실행을 마쳤다. 마치기 전에 실패하면 부르지 않아, 앞 실행들이 다음 지시에 다시 붙는다. */
  delivered(consumer){seen[consumer]=seq;if(consumer==='pi')piTookOver=true;},
  /** 답한 길에 보일 글: 이번 실행에서 쌓인 사유들 뒤에 tail을 잇는다. */
  routeLabel,
  /** 넘겨받은 Pi 세션이 알려 온 경로(예: 'Copilot 경유')를 답한 길 끝에 잇는다. 같은 경로는 한 번만 알린다(Pi 세션은 모델 요청마다 알려 온다). */
  servedBy(label,report){if(!last||!label||label===served)return;served=label;report({via:'connection',label:routeLabel(label)});},
  /** 넘기지 않고 막았다(유료 API 폴백 차단). 뒤에 오는 servedBy가 막았다는 표시를 덮어쓰지 못하게 한다. */
  blocked(){last=served=undefined;},
  get piTookOver(){return piTookOver;},
  get last(){return last;},
  get trail(){return [...trail];},
 };
}

// AGY 실행에 없는 ADE 도구들(agy-worker.mjs의 AGY_PREFACE가 드는 것과 같다). 지시가 이 이름을 짚으면 AGY로 보내 봐야 되돌아온다.
const ADE_TOOL=/\b(?:preview|mcp_tool|image_info|image_region|send_message)\b|mcp__ade__/i;
export const namesAdeTool=text=>ADE_TOOL.test(String(text??''));

/**
 * 실행 하나를 구독 단계에 차례로 보낸다. 답한 단계가 있으면 {completion}을, 없으면 Pi 세션에 보낼 {message}를 돌려준다.
 * Anthropic 워커는 Claude Code CLI 1차 → AGY CLI(3p) 2차 순서로 보낸다. 뒤 단계에는 원래 지시를 준다: 앞 단계의 것은 뒤 단계가 같은 기억에서 직접 붙인다.
 */
export async function runSubscriptionStages({anthropic,agy,claudeCli},run){
 if(!anthropic)return agy.run(run);
 const first=await claudeCli.run(run);
 return first.completion?first:agy.run(run);
}
