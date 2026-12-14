import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createTeamTools} from '../src/team-tools.mjs';

test('only coordinators receive delegation/status tool schemas',()=>{
 assert.deepEqual([...createTeamTools({role:'sub',send(){}})],[]);
 const tools=createTeamTools({role:'main',send(){}});assert.deepEqual(tools.map(t=>t.name),['delegate_tasks','team_status','set_task_attention']);assert.deepEqual(tools[0].parameters.properties.tasks.items.properties.provider.enum,['gpt','gemini','claude','copilot']);
});

test('delegated tasks accept attention, model and reasoning level, and attention can be changed later',async()=>{
 const sent=[],tools=createTeamTools({role:'main',send:m=>sent.push(m)}),item=tools[0].parameters.properties.tasks.items;
 assert.deepEqual(item.properties.attention.enum,['high','normal','low']);assert.equal(item.properties.model.type,'string');assert.deepEqual(item.properties.thinkingLevel.enum,['off','minimal','low','medium','high','xhigh','max']);assert.equal(item.properties.readOnly.type,'boolean');
 assert.deepEqual(item.required,['provider','instruction'],'attention, model, level and readOnly stay optional');assert.equal(tools[0].parameters.properties.purpose.type,'string');
 const change=tools[2];assert.deepEqual(change.parameters.required,['taskId','attention']);assert.deepEqual(change.parameters.properties.attention.enum,['high','normal','low']);
 const run=change.execute('call',{taskId:'t1',attention:'high'});assert.deepEqual(sent[0].args,{taskId:'t1',attention:'high'});assert.equal(sent[0].name,'set_task_attention');
 tools.handleMessage({type:'team_response',id:sent[0].id,result:{id:'t1',attention:'high',previous:'normal',changed:true}});assert.equal((await run).details.changed,true);
 // 협의 진행기는 같은 연결로 요청하고 값만 받는다. 서버가 붙인 상태 코드는 오류에 남는다.
 const updates=[],raw=tools.request('team_models',{},undefined,value=>updates.push(value));assert.equal(sent[1].name,'team_models');
 tools.handleMessage({type:'team_progress',id:sent[1].id,result:{step:1}});tools.handleMessage({type:'team_response',id:sent[1].id,result:{providers:[]}});assert.deepEqual(await raw,{providers:[]});assert.deepEqual(updates,[{step:1}]);
 const refused=tools.request('delegate_tasks',{tasks:[]});tools.handleMessage({type:'team_response',id:sent[2].id,error:'연결된 모델이 아닙니다',status:422});await assert.rejects(refused,{status:422,message:/연결된 모델/});
});

test('delegation submits one parallel batch and resolves only with complete parent results',async()=>{
 const sent=[],progress=[];const tools=createTeamTools({role:'main',send:m=>sent.push(m)});
 const args={tasks:[{provider:'gpt',instruction:'Inspect A',files:['a.js']},{provider:'gemini',instruction:'Inspect B'}]};let finished=false;
 const run=tools[0].execute('tool-call',args,undefined,x=>progress.push(x)).then(x=>{finished=true;return x;});assert.equal(sent.length,1);assert.deepEqual(sent[0].args,args);assert.equal(sent[0].name,'delegate_tasks');
 tools.handleMessage({type:'team_progress',id:sent[0].id,result:{finished:1,total:2}});await Promise.resolve();assert.equal(finished,false);assert.deepEqual(JSON.parse(progress[0].content[0].text),{finished:1,total:2});
 const results=[{workerId:'a',status:'completed',output:'Full first result'},{workerId:'b',status:'failed',output:'Partial second result',error:'Reported failure'}];tools.handleMessage({type:'team_response',id:sent[0].id,result:results});assert.deepEqual(JSON.parse((await run).content[0].text),results);assert.equal(tools.handleMessage({type:'team_response',id:sent[0].id,result:[]}),false);
});

test('abort cancels parent request, rejects AbortError and removes pending response handling',async()=>{
 const sent=[],controller=new AbortController(),tools=createTeamTools({role:'main',send:m=>sent.push(m)});const run=tools[0].execute('call',{tasks:[]},controller.signal);const id=sent[0].id;controller.abort();await assert.rejects(run,{name:'AbortError'});assert.deepEqual(sent[1],{type:'team_request_cancel',id});assert.equal(tools.handleMessage({type:'team_response',id,result:[]}),false);
 const already=new AbortController();already.abort();await assert.rejects(tools[1].execute('call',{},already.signal),{name:'AbortError'});assert.equal(sent.length,2);
});

test('status errors settle requests and disposal cancels outstanding batches without timers',async()=>{
 const sent=[],tools=createTeamTools({role:'main',send:m=>sent.push(m)});const status=tools[1].execute('status',{});tools.handleMessage({type:'team_response',id:sent[0].id,error:'Only same-project coordinator may inspect'});await assert.rejects(status,/same-project/);
 const task=tools[0].execute('batch',{tasks:[{provider:'claude',instruction:'Check'}]});tools.dispose();await assert.rejects(task,{name:'AbortError'});assert.equal(sent.at(-1).type,'team_request_cancel');assert.doesNotMatch(fs.readFileSync(new URL('../src/team-tools.mjs',import.meta.url),'utf8'),/setTimeout|setInterval/);
});

test('worker run events are tagged and terminal notifications occur after releasing busy state',()=>{
 const source=fs.readFileSync(new URL('../src/worker.mjs',import.meta.url),'utf8');assert.match(source,/activeRunId=msg.runId;promptText=buildPrompt\(options\);busy=true/);assert.match(source,/event:\{type,\.\.\.data,runId:activeRunId\}/);assert.equal((source.match(/busy=false;\}event\(completion.type,completion.data\)/g)??[]).length,2);assert.match(source,/tools.push\(\.\.\.teamTools\)/);
});
