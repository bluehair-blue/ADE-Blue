// 공식 Claude Code CLI(`claude -p /usage --no-session-persistence --output-format json`)로
// 모델 호출 없이 구독 사용률 창(5시간·주간·모델별 주간)과 재설정 시각을 읽어 위젯 영수증 JSON으로 기록한다.
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {claudeExecutable} from '../ADE/src/connections.mjs';

export const EXIT_OK=0;
export const EXIT_ERROR=1;
export const EXIT_NEEDS_LOGIN=2;
export const EXIT_MISSING=3;

const MONTHS={jan:1,feb:2,mar:3,apr:4,may:5,jun:6,jul:7,aug:8,sep:9,oct:10,nov:11,dec:12};
const SIGNED_OUT=/not logged in|login required|authentication required|failed to authenticate|claude auth login|please run.*login/i;
const USAGE_LINE=/^\s*(Current session|Current week\s*\(([^)]+)\))\s*:\s*(\d+(?:\.\d+)?)%\s*used(?:\s*[·•-]\s*resets?\s+(.+?))?\s*$/i;
const WITHHELD_ENV=/^CLAUDECODE$|API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET|PASSWORD|CREDENTIAL|^ANTHROPIC_|^DISABLE_AUTOUPDATER$/i;

export const claudeUsageEnvironment=(base=process.env)=>({
    ...Object.fromEntries(Object.entries(base).filter(([key])=>!WITHHELD_ENV.test(key))),
    DISABLE_AUTOUPDATER:'1',
});

function zonedParts(ms,timeZone){
    const parts=new Intl.DateTimeFormat('en-US',{
        timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23',
    }).formatToParts(new Date(ms));
    const pick=type=>Number(parts.find(p=>p.type===type)?.value);
    return {year:pick('year'),month:pick('month'),day:pick('day'),hour:pick('hour'),minute:pick('minute'),second:pick('second')};
}

function zonedWallClockToUtcMs({year,month,day,hour,minute},timeZone){
    const targetWall=Date.UTC(year,month-1,day,hour,minute,0);
    let utcMs=targetWall;
    for(let i=0;i<2;i++){
        const p=zonedParts(utcMs,timeZone);
        const shownWall=Date.UTC(p.year,p.month-1,p.day,p.hour,p.minute,p.second);
        utcMs+=targetWall-shownWall;
    }
    return utcMs;
}

function parse12hTime(hourText,minuteText,ampm){
    let hour=Number(hourText);
    const minute=minuteText?Number(minuteText):0;
    if(!Number.isInteger(hour)||hour<1||hour>12||!Number.isInteger(minute)||minute<0||minute>59) return null;
    const lower=ampm.toLowerCase();
    if(lower==='am') hour=hour===12?0:hour;
    else if(lower==='pm') hour=hour===12?12:hour+12;
    else return null;
    return {hour,minute};
}

/**
 * "Dec 10, 2:20pm (Asia/Seoul)", "Dec 14, 6am (Asia/Seoul)", "2:20pm (Asia/Seoul)" 꼴의 재설정 문구를
 * ISO UTC 시각 문자열로 바꾼다. 해석할 수 없으면 null을 돌려준다.
 */
export function parseResetText(raw,{now=new Date()}={}){
    if(typeof raw!=='string'||!raw.trim()) return null;
    const text=raw.trim();
    const tzMatch=/^(.*?)\s*\(([^()]+)\)\s*$/.exec(text);
    const body=(tzMatch?tzMatch[1]:text).trim();
    const timeZone=(tzMatch?tzMatch[2]:Intl.DateTimeFormat().resolvedOptions().timeZone).trim();
    const nowDate=now instanceof Date?now:new Date(now);
    const nowMs=nowDate.getTime();
    if(!Number.isFinite(nowMs)) return null;

    let nowInTz;
    try{nowInTz=zonedParts(nowMs,timeZone);}catch{return null;}

    // "Dec 10, 2:20pm" 또는 "Dec 14, 6am"
    const dated=/^([A-Za-z]{3})\s+(\d{1,2})(?:,\s*(\d{4}))?,?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i.exec(body);
    if(dated){
        const month=MONTHS[dated[1].toLowerCase()];
        const day=Number(dated[2]);
        const explicitYear=dated[3]?Number(dated[3]):null;
        const hm=parse12hTime(dated[4],dated[5],dated[6]);
        if(!month||!Number.isInteger(day)||day<1||day>31||!hm) return null;
        let year=explicitYear??nowInTz.year;
        let utcMs=zonedWallClockToUtcMs({year,month,day,hour:hm.hour,minute:hm.minute},timeZone);
        // 연도가 생략된 12월 말→1월 초 경계만 다음 해로 넘긴다.
        // 이미 지난 같은 해 재설정 시각(예: 몇 분 전 재설정)은 1년 뒤로 밀지 않고 그대로 둔다.
        if(explicitYear===null&&utcMs<nowMs-5*60_000){
            const nextYearMs=zonedWallClockToUtcMs({year:year+1,month,day,hour:hm.hour,minute:hm.minute},timeZone);
            if(nextYearMs-nowMs<=14*86_400_000) utcMs=nextYearMs;
        }
        return Number.isFinite(utcMs)?new Date(utcMs).toISOString():null;
    }

    // "2:20pm" (날짜 생략 — 오늘 또는 내일)
    const timeOnly=/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i.exec(body);
    if(timeOnly){
        const hm=parse12hTime(timeOnly[1],timeOnly[2],timeOnly[3]);
        if(!hm) return null;
        let utcMs=zonedWallClockToUtcMs({year:nowInTz.year,month:nowInTz.month,day:nowInTz.day,hour:hm.hour,minute:hm.minute},timeZone);
        if(utcMs<nowMs-5*60_000){
            const tomorrow=new Date(Date.UTC(nowInTz.year,nowInTz.month-1,nowInTz.day+1));
            utcMs=zonedWallClockToUtcMs({year:tomorrow.getUTCFullYear(),month:tomorrow.getUTCMonth()+1,day:tomorrow.getUTCDate(),hour:hm.hour,minute:hm.minute},timeZone);
        }
        return Number.isFinite(utcMs)?new Date(utcMs).toISOString():null;
    }

    return null;
}

function windowLabel(header,scope){
    if(/^current session$/i.test(header)) return '5시간';
    const trimmed=String(scope??'').trim();
    if(!trimmed||/^all models$/i.test(trimmed)) return '주간';
    return `${trimmed} 주간`;
}

/** `claude -p /usage --output-format json`의 JSON stdout에서 창 목록을 꺼낸다. 원문은 반환값에 남기지 않는다. */
export function parseClaudeUsageResult(stdout,{now=new Date()}={}){
    let payload;
    try{payload=JSON.parse(String(stdout??''));}catch{return {ok:false,reason:'failed',message:'Claude /usage JSON 파싱 실패'};}
    const text=typeof payload?.result==='string'?payload.result:'';
    if(payload?.is_error){
        const signedOut=SIGNED_OUT.test(text);
        return {ok:false,reason:signedOut?'logged_out':'failed',message:signedOut?'Claude CLI 로그인이 필요합니다.':'Claude /usage 조회 오류'};
    }
    if(!text.trim()) return {ok:false,reason:'failed',message:'Claude /usage 응답이 비어 있습니다.'};

    let session=null;
    const weeklies=[];
    for(const line of text.split(/\r?\n/)){
        const m=USAGE_LINE.exec(line);
        if(!m) continue;
        const usedPercent=Number(m[3]);
        if(!Number.isFinite(usedPercent)||usedPercent<0||usedPercent>100) continue;
        const rawReset=m[4]?m[4].trim():null;
        const resetAt=rawReset?parseResetText(rawReset,{now}):null;
        const resetLabel=resetAt?null:(rawReset||'첫 사용부터 시작');
        const label=windowLabel(m[1],m[2]);
        const win={label,usedPercent,resetAt,resetLabel};
        if(label==='5시간') session=win;
        else weeklies.push(win);
    }

    // 팝업과 본체 위젯은 이 순서대로 그리므로 가장 빡빡한(사용률이 높은) 주간 창을 앞에 둔다. 작업 표시줄 막대는 라벨로 자리를 정한다.
    weeklies.sort((a,b)=>{
        if(b.usedPercent!==a.usedPercent) return b.usedPercent-a.usedPercent;
        if(a.label==='주간'&&b.label!=='주간') return -1;
        if(b.label==='주간'&&a.label!=='주간') return 1;
        return 0;
    });
    const windows=[...(session?[session]:[]),...weeklies].slice(0,4);
    if(!windows.length){
        if(SIGNED_OUT.test(text)) return {ok:false,reason:'logged_out',message:'Claude CLI 로그인이 필요합니다.'};
        return {ok:false,reason:'failed',message:'no windows found: the output may have changed shape'};
    }
    return {ok:true,windows};
}

export function buildClaudeUsageReceipt(windows,{now=new Date()}={}){
    if(!Array.isArray(windows)||!windows.length) throw new Error('No CLI limit windows');
    const observedAt=now instanceof Date?now.toISOString():new Date(now).toISOString();
    return {
        schemaVersion:1,
        provider:'claude',
        kind:'subscription',
        status:'ok',
        observedAt,
        windows:windows.slice(0,4),
        creditBalance:null,
        currency:null,
        cost:null,
        costPeriod:null,
        detail:windows.slice(0,4).map(w=>`${w.label} ${w.usedPercent}%`).join(' · '),
        source:'claude_cli_usage',
    };
}

export function probeClaudeUsage({exe,env=process.env,timeoutMs=30_000,now=()=>new Date(),spawnImpl=spawn}={}){
    return new Promise(resolve=>{
        if(!exe) return resolve({ok:false,reason:'missing',message:'Claude CLI 실행 파일이 없습니다.'});
        let child,stdout='',stderr='',done=false,timer;
        const finish=value=>{if(done)return;done=true;clearTimeout(timer);resolve(value);};
        const stop=()=>{
            if(process.platform!=='win32'||!child?.pid) return child?.kill?.();
            try{spawnImpl('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'}).on?.('error',()=>child.kill?.());}catch{child.kill?.();}
        };
        const args=['-p','/usage','--no-session-persistence','--output-format','json','--setting-sources=','--tools','','--strict-mcp-config','--no-chrome'];
        try{child=spawnImpl(exe,args,{cwd:import.meta.dirname,env:claudeUsageEnvironment(env),windowsHide:true,stdio:['ignore','pipe','pipe']});}
        catch(error){return finish({ok:false,reason:error?.code==='ENOENT'?'missing':'failed',message:error?.code==='ENOENT'?'Claude CLI 실행 파일이 없습니다.':'Claude CLI 실행 실패'});}
        timer=setTimeout(()=>{stop();finish({ok:false,reason:'timeout',message:'Claude /usage 조회 시간 초과'});},timeoutMs);
        child.stdout?.setEncoding('utf8');child.stderr?.setEncoding('utf8');
        child.stdout?.on('data',chunk=>{stdout+=chunk;});
        child.stderr?.on('data',chunk=>{stderr+=chunk;});
        child.on('error',error=>finish({ok:false,reason:error?.code==='ENOENT'?'missing':'failed',message:error?.code==='ENOENT'?'Claude CLI 실행 파일이 없습니다.':'Claude CLI 실행 실패'}));
        child.on('close',code=>{
            // 원문 출력은 파싱 직후 버리고 계정 정보가 섞일 수 있어 오류 문구에 넣지 않는다.
            const rawOut=stdout,rawErr=stderr;
            stdout='';stderr='';
            const parsed=parseClaudeUsageResult(rawOut,{now:now()});
            if(parsed.ok) return finish(parsed);
            if(SIGNED_OUT.test(rawErr)) return finish({ok:false,reason:'logged_out',message:'Claude CLI 로그인이 필요합니다.'});
            finish({ok:false,reason:parsed.reason,message:code!==0&&parsed.message==='Claude /usage JSON 파싱 실패'?`Claude /usage 종료 코드 ${code}`:parsed.message});
        });
    });
}

export async function readClaudeUsageToFile(destination,{env=process.env,probe=probeClaudeUsage,now=()=>new Date(),exe}={}){
    if(!destination||!path.isAbsolute(destination)) throw new Error('Absolute output path required');
    const resolvedExe=exe===undefined?(claudeExecutable()??'claude'):exe;
    if(!resolvedExe) return {ok:false,exitCode:EXIT_MISSING,message:'Claude CLI 실행 파일이 없습니다.'};
    const res=await probe({exe:resolvedExe,env,now});
    if(!res?.ok||!res.windows){
        const exitCode=res?.reason==='logged_out'?EXIT_NEEDS_LOGIN:res?.reason==='missing'?EXIT_MISSING:EXIT_ERROR;
        return {ok:false,exitCode,message:res?.message||'Claude /usage 조회 실패'};
    }
    const receipt=buildClaudeUsageReceipt(res.windows,{now:now()});
    fs.mkdirSync(path.dirname(destination),{recursive:true});
    const temp=`${destination}.${process.pid}.tmp`;
    fs.writeFileSync(temp,JSON.stringify(receipt,null,2)+'\n');
    try{fs.renameSync(temp,destination);}catch(error){fs.rmSync(temp,{force:true});throw error;}
    return {ok:true,exitCode:EXIT_OK,receipt};
}

const isMain=import.meta.main??Boolean(process.argv[1]&&(() => {
    try{return fs.realpathSync(process.argv[1])===fs.realpathSync(fileURLToPath(import.meta.url));}
    catch{return path.resolve(process.argv[1])===path.resolve(fileURLToPath(import.meta.url));}
})());
if(isMain){
    try{
        const result=await readClaudeUsageToFile(process.argv[2]);
        if(result.ok){
            console.log(JSON.stringify({source:'official_claude_cli',observedAt:result.receipt.observedAt,windows:result.receipt.windows,modelCalls:0,localTranscriptScan:false,experimental:false}));
        }else{
            console.error('Claude usage unavailable: '+result.message);
            process.exitCode=result.exitCode;
        }
    }catch(error){
        console.error('Claude usage unavailable: '+error.message);
        process.exitCode=EXIT_ERROR;
    }
}
