import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import { Team } from '../src/team.mjs';

test('team status pages summaries and only explicit task IDs return full outputs',async t=>{
 const {team,store,workers}=setup(t);const owner=await team.main('p1','gpt'),worker=await workers.create({projectId:'p1',provider:'gemini'});
 for(let i=0;i<125;i++)store.state.tasks.push({id:'task-'+i,ownerId:owner.id,workerId:worker.id,projectId:'p1',status:'completed',output:'PRESERVED_FULL_OUTPUT_'+i,title:'Task '+i});
 const first=await team.request(owner.id,'team_status',{});assert.equal(first.tasks.length,50);assert.equal(first.tasks[0].id,'task-124');assert.equal(first.nextBefore,'task-75');assert.doesNotMatch(JSON.stringify(first),/PRESERVED_FULL_OUTPUT/);
 const second=await team.request(owner.id,'team_status',{before:first.nextBefore});assert.equal(second.tasks[0].id,'task-74');
 const full=await team.request(owner.id,'team_status',{taskIds:['task-0'],includeOutput:true});assert.equal(full.tasks[0].output,'PRESERVED_FULL_OUTPUT_0');
 await assert.rejects(team.request(owner.id,'team_status',{includeOutput:true}),/explicit taskIds/);await assert.rejects(team.request(owner.id,'team_status',{limit:101}),/1–100/);
});

class MemoryStore extends EventEmitter {
  constructor(state = {}) { super(); this.state = { workers: [], tasks: [], artifacts: [], projects: [{ id: 'p1' }, { id: 'p2' }], ...state }; this.events = []; this.db = { taskPage: ({ ownerId, limit = 50, before }) => { const owned = this.state.tasks.filter(task => task.ownerId === ownerId), end = before ? owned.findIndex(task => task.id === before) : owned.length, tasks = owned.slice(Math.max(0, end - limit), end).reverse(), oldest = tasks.at(-1), hasMore = !!oldest && owned.indexOf(oldest) > 0; return { tasks, hasMore, nextBefore: hasMore ? oldest.id : null }; } }; }
  save() { this.saved = structuredClone(this.state); }
  event(type, data = {}) { const event = { type, ...data }; this.events.push(event); this.emit('event', event); return event; }
}
class FakeWorkers {
  constructor(store) { this.store = store; this.providers = ['gpt', 'gemini', 'claude'].map(id => ({ id, available: true })); this.runs = []; this.cancels = []; this.next = 0; }
  async refresh() { return this.providers; }
  get(id) { const worker = this.store.state.workers.find(w => w.id === id); if (!worker) throw Error('Unknown worker'); return worker; }
  async create(options) { const worker = { id: `w${++this.next}`, role: 'worker', status: 'idle', inbox: [], output: '', ...options }; this.store.state.workers.push(worker); return worker; }
  async run(id, message, metadata) {
    const worker = this.get(id); worker.runId = metadata.runId; worker.status = 'running';
    const run = { id, message, ...metadata, inbox: [...worker.inbox] }; worker.inbox = []; this.runs.push(run);
    this.store.event('run_started', { workerId: id, projectId: worker.projectId, runId: metadata.runId });
    await this.onRun?.(run);
    return worker;
  }
  async cancel(id) { this.cancels.push(id); const worker = this.get(id); worker.status = 'cancelled'; this.store.event('cancelled', { workerId: id, projectId: worker.projectId, runId: worker.runId }); }
  message({ to, text }) { const worker = this.get(to); worker.inbox.push({ text }); return { queued: true, delivered: false }; }
  finish(run, text = 'done', failure = false) {
    const worker = this.get(run.id);
    if (worker.runId === run.runId) { worker.status = failure ? 'failed' : 'completed'; worker.output = text; worker.error = failure ? text : null; }
    this.store.event(failure ? 'run_failed' : 'run_finished', { workerId: run.id, projectId: worker.projectId, runId: run.runId, text, ...(failure ? { error: text } : {}) });
  }
}
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(check) { for (let i = 0; i < 30; i++) { if (check()) return; await tick(); } assert.fail('Expected test state did not arrive'); }
function setup(t, state) {
  const store = new MemoryStore(state), workers = new FakeWorkers(store);
  const library = { get(id) { const p = store.state.projects.find(p => p.id === id); if (!p) throw Error('Unknown project'); return p; } };
  const team = new Team({ store, workers, library }); t.after(() => team.close());
  return { store, workers, team, library };
}
const specs = [ { provider: 'gpt', instruction: 'Implement A', title: 'A' }, { provider: 'gemini', instruction: 'Implement B', title: 'B' } ];

test('main selection is concurrent-idempotent and independent per project', async t => {
  const { team, workers, library } = setup(t);
  const [a, b] = await Promise.all([team.main('p1'), team.main('p1')]);
  assert.equal(a.id, b.id); assert.equal(workers.store.state.workers.length, 1); assert.equal(a.role, 'main');
  assert.equal(library.get('p1').mainWorkerId, a.id);
  assert.equal((await team.main('p1')).id, a.id);
  assert.notEqual((await team.main('p2')).id, a.id);
});

test('batch starts every worker before completion and retains failed and successful results', async t => {
  const { team, workers, store } = setup(t), main = await team.main('p1');
  let settled = false;
  const pending = team.request(main.id, 'delegate_tasks', { tasks: specs }).then(value => { settled = true; return value; });
  await until(() => workers.runs.length === 2);
  assert.equal(settled, false); assert.notEqual(workers.runs[0].id, workers.runs[1].id);
  workers.finish(workers.runs[0], 'A failed', true); await tick(); assert.equal(settled, false);
  workers.finish(workers.runs[1], 'B complete');
  const result = await pending;
  assert.deepEqual(result.tasks.map(task => [task.title, task.status, task.output]), [['A', 'failed', 'A failed'], ['B', 'completed', 'B complete']]);
  assert.equal(store.listenerCount('event'), 1, 'batch waiter removed');
});

test('explicit foreign/main workers reject and occupied automatic worker is replaced by a new one', async t => {
  const { team, workers } = setup(t), main = await team.main('p1');
  const foreign = await workers.create({ projectId: 'p2', provider: 'gpt' });
  for (const workerId of [foreign.id, main.id]) await assert.rejects(team.request(main.id, 'delegate_tasks', { tasks: [{ ...specs[0], workerId }] }), /프로젝트/);
  const occupied = await workers.create({ projectId: 'p1', provider: 'gpt', status: 'running' });
  await assert.rejects(team.request(main.id, 'delegate_tasks', { tasks: [{ ...specs[0], workerId: occupied.id }] }), /작업 중/);
  await assert.rejects(team.request(occupied.id, 'delegate_tasks', { tasks: specs }), /메인/);
  const pending = team.request(main.id, 'delegate_tasks', { tasks: [specs[0]] });
  await until(() => workers.runs.length === 1);
  assert.notEqual(workers.runs[0].id, occupied.id);
  workers.finish(workers.runs[0], 'new worker output');
  assert.equal((await pending).tasks[0].output, 'new worker output');
});

test('stopping a main cascades only to its active tasks', async t => {
  const { team, workers } = setup(t), main = await team.main('p1'), other = await team.main('p2');
  const first = team.request(main.id, 'delegate_tasks', { tasks: specs });
  const unrelated = team.request(other.id, 'delegate_tasks', { tasks: [specs[0]] });
  await until(() => workers.runs.length === 3);
  const ownRuns = workers.runs.filter(r => workers.get(r.id).projectId === 'p1');
  const otherRun = workers.runs.find(r => workers.get(r.id).projectId === 'p2');
  await team.cancelOwner(main.id);
  assert.deepEqual(new Set(workers.cancels), new Set(ownRuns.map(r => r.id)));
  assert.ok((await first).tasks.every(task => task.status === 'cancelled'));
  assert.equal(workers.get(otherRun.id).status, 'running');
  workers.finish(otherRun, 'unrelated result'); await unrelated;
});

test('queued Claude intervention starts followup before declaring the delegated task complete', async t => {
  const { team, workers, store } = setup(t), main = await team.main('p1');
  let settled = false;
  const pending = team.request(main.id, 'delegate_tasks', { tasks: [{ provider: 'claude', instruction: 'Draft' }] }).then(result => { settled = true; return result; });
  await until(() => workers.runs.length === 1);
  const task = store.state.tasks[0]; assert.equal(workers.message({ to: task.workerId, text: 'Include correction' }).queued, true);
  workers.finish(workers.runs[0], 'initial draft');
  await until(() => workers.runs.length === 2); await tick();
  assert.equal(settled, false); assert.equal(task.status, 'running');
  assert.deepEqual(workers.runs[1].inbox, [{ text: 'Include correction' }]);
  // 추가 지시로 다시 띄운 실행만 앞 대화에 기대는 실행으로 표시된다(워커가 AGY로 먼저 보낼지 정하는 값).
  assert.deepEqual(workers.runs.map(run => [run.taskId, run.continuation]), [[task.id, undefined], [task.id, true]]);
  workers.finish(workers.runs[1], 'revised draft');
  assert.equal((await pending).tasks[0].output, 'revised draft');
});

test('a task the director pins to a worker leans on that worker\'s earlier conversation; an automatically reused worker does not', async t => {
  const { team, workers } = setup(t), main = await team.main('p1');
  const first = team.request(main.id, 'delegate_tasks', { tasks: [{ provider: 'gemini', instruction: 'Draft' }] });
  await until(() => workers.runs.length === 1); workers.finish(workers.runs[0], 'draft'); await first;
  const reused = team.request(main.id, 'delegate_tasks', { tasks: [{ provider: 'gemini', instruction: 'Unrelated' }] });
  await until(() => workers.runs.length === 2); workers.finish(workers.runs[1], 'done'); await reused;
  const pinned = team.request(main.id, 'delegate_tasks', { tasks: [{ provider: 'gemini', instruction: 'Extend the draft', workerId: workers.runs[0].id }] });
  await until(() => workers.runs.length === 3); workers.finish(workers.runs[2], 'extended'); await pinned;
  assert.equal(new Set(workers.runs.map(run => run.id)).size, 1, 'the same worker served all three');
  assert.deepEqual(workers.runs.map(run => run.continuation), [undefined, undefined, true]);
});

test('recovery interrupts active tasks without replay and preserves finished work', t => {
  const statuses = ['queued','starting','running','intervening','cancelling','completed','failed','cancelled'];
  const { store, workers } = setup(t, { tasks: statuses.map((status, i) => ({ id: `t${i}`, status, output: `result ${i}` })) });
  assert.deepEqual(store.state.tasks.map(task => task.status), ['interrupted','interrupted','interrupted','interrupted','interrupted','completed','failed','cancelled']);
  assert.deepEqual(store.state.tasks.map(task => task.output), statuses.map((_, i) => `result ${i}`));
  assert.equal(workers.runs.length, 0); assert.equal(workers.cancels.length, 0);
});

test('a followup finishing inside run startup is not dropped by the previous completion handler', async t => {
  const { team, workers, store } = setup(t), main = await team.main('p1');
  const pending = team.request(main.id, 'delegate_tasks', { tasks: [{ provider: 'claude', instruction: 'Draft' }] });
  await until(() => workers.runs.length === 1);
  const task = store.state.tasks[0]; workers.message({ to: task.workerId, text: 'Immediate followup' });
  workers.onRun = run => workers.finish(run, 'fast followup result');
  workers.finish(workers.runs[0], 'first result');
  await tick();
  assert.equal(task.status, 'completed', 'followup terminal event must not be suppressed by the prior run');
  assert.equal((await pending).tasks[0].output, 'fast followup result');
});

test('startup failure in one worker does not suppress another worker launch or result', async t => {
  const { team, workers } = setup(t), main = await team.main('p1');
  workers.onRun = run => { if (workers.get(run.id).provider === 'gpt') throw Error('startup failure'); };
  const pending = team.request(main.id, 'delegate_tasks', { tasks: specs });
  await until(() => workers.runs.length === 2);
  workers.finish(workers.runs.find(run => workers.get(run.id).provider === 'gemini'), 'surviving result');
  const { tasks } = await pending;
  assert.equal(tasks[0].status, 'failed'); assert.equal(tasks[0].error, 'startup failure');
  assert.equal(tasks[1].status, 'completed'); assert.equal(tasks[1].output, 'surviving result');
});

test('abort stops allocated workers and removes wait listeners', async t => {
  const { team, workers, store } = setup(t), main = await team.main('p1');
  const controller = new AbortController();
  const pending = team.request(main.id, 'delegate_tasks', { tasks: specs }, { signal: controller.signal });
  await until(() => workers.runs.length === 2); await tick();
  const outcome = pending.then(value => ({ value }), error => ({ error }));
  controller.abort(); const result = await outcome;
  assert.equal(workers.cancels.length, 2);
  assert.equal(store.listenerCount('event'), 1);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.equal(result.error?.name, 'AbortError');
});

test('already-aborted delegation never allocates or starts workers', async t => {
  const { team, workers, store } = setup(t), main = await team.main('p1');
  const controller = new AbortController(); controller.abort();
  await assert.rejects(team.request(main.id, 'delegate_tasks', { tasks: specs }, { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(workers.runs.length, 0); assert.equal(store.state.tasks.length, 0);
});

test('close releases pending team result waits without a task timeout', async t => {
  const { team, workers, store } = setup(t), main = await team.main('p1');
  const pending = team.request(main.id, 'delegate_tasks', { tasks: [specs[0]] });
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  await until(() => team.waiters.size === 1);
  team.close(); await rejected;
  assert.equal(team.waiters.size, 0); assert.equal(store.listenerCount('event'), 0);
});

// 주목도, 모델·추론 수준 선택, 협의 묶음 (Pi 중심 협의 통합 1단계)
function withCatalog(workers) {
  workers.providers = [
    { id: 'gpt', name: 'GPT', available: true, model: 'gpt-6-astra' },
    { id: 'gemini', name: 'Gemini', available: true, model: 'gemini-4-argon' },
    { id: 'claude', name: 'Claude', available: false, model: 'claude-opus-5-5', reason: '공식 클라이언트에서 로그인을 갱신해 주세요.' },
  ];
  const models = { gpt: [{ id: 'gpt-6-astra', thinkingLevels: ['low', 'medium', 'high'] }, { id: 'gpt-6-mini', thinkingLevels: ['low', 'medium'] }], gemini: [{ id: 'gemini-4-argon', thinkingLevels: ['low', 'medium', 'high'] }, { id: 'gemini-3.8-flash', thinkingLevels: ['low', 'medium', 'high'] }], claude: [{ id: 'claude-opus-5-5', thinkingLevels: ['low', 'medium', 'high'] }] };
  workers.catalogCalls = 0;
  workers.catalog = async () => { workers.catalogCalls++; return workers.providers.map(p => ({ id: p.id, label: p.name, available: p.available, reason: p.reason || '', defaultModel: p.model, models: models[p.id] })); };
}

test('every delegated task records an attention level, normal when the director sets none', async t => {
  const { team, workers, store } = setup(t), main = await team.main('p1');
  const pending = team.request(main.id, 'delegate_tasks', { tasks: [{ ...specs[0], attention: 'high' }, specs[1], { provider: 'claude', instruction: 'Routine', attention: 'low' }] });
  await until(() => workers.runs.length === 3);
  assert.deepEqual(store.state.tasks.map(task => task.attention), ['high', 'normal', 'low']);
  assert.ok(store.events.filter(e => e.type === 'task_status').every(e => ['high', 'normal', 'low'].includes(e.task.attention)), 'every task event carries the attention');
  const status = await team.request(main.id, 'team_status', {});
  assert.deepEqual(status.tasks.map(task => task.attention).reverse(), ['high', 'normal', 'low']);
  for (const run of workers.runs) workers.finish(run, 'done');
  assert.deepEqual((await pending).tasks.map(task => task.attention), ['high', 'normal', 'low']);
  await assert.rejects(team.request(main.id, 'delegate_tasks', { tasks: [{ ...specs[0], attention: 'urgent' }] }), { status: 422, message: /주목도/ });
  assert.equal(store.state.tasks.length, 3, 'a rejected batch records no task');
});

test('the director changes attention while a task runs and the change reaches ADE as an event', async t => {
  const { team, workers, store } = setup(t), main = await team.main('p1'), other = await team.main('p2');
  const pending = team.request(main.id, 'delegate_tasks', { tasks: [specs[0]] });
  await until(() => workers.runs.length === 1);
  const task = store.state.tasks[0], before = store.events.length;
  assert.deepEqual(await team.request(main.id, 'set_task_attention', { taskId: task.id, attention: 'high' }), { id: task.id, title: 'A', attention: 'high', previous: 'normal', changed: true });
  const changes = store.events.slice(before).filter(e => e.type === 'task_status');
  assert.equal(changes.length, 1); assert.equal(changes[0].task.attention, 'high'); assert.equal(changes[0].task.id, task.id); assert.ok(task.attentionChangedAt);
  assert.equal((await team.request(main.id, 'set_task_attention', { taskId: task.id, attention: 'high' })).changed, false);
  assert.equal(store.events.slice(before).filter(e => e.type === 'task_status').length, 1, 'an unchanged level emits nothing');
  await assert.rejects(team.request(main.id, 'set_task_attention', { taskId: task.id, attention: 'max' }), /주목도/);
  await assert.rejects(team.request(other.id, 'set_task_attention', { taskId: task.id, attention: 'low' }), /내보낸 작업이 아닙니다/);
  await assert.rejects(team.request(main.id, 'set_task_attention', { taskId: 'missing', attention: 'low' }), /찾을 수 없습니다/);
  workers.finish(workers.runs[0], 'done');
  assert.equal((await pending).tasks[0].attention, 'high');
  await assert.rejects(team.request(main.id, 'set_task_attention', { taskId: task.id, attention: 'low' }), /끝난 작업/);
});

test('a task that names only the default worker connection runs at the model and level configured for it', async t => {
  const { team, workers } = setup(t), main = await team.main('p1'); withCatalog(workers);
  team.workerDefault = () => ({ connection: 'gemini', model: 'gemini-3.8-flash', thinkingLevel: 'high' });
  const pending = team.request(main.id, 'delegate_tasks', { tasks: [
    { provider: 'gemini', instruction: 'default connection, nothing chosen' },
    { provider: 'gpt', instruction: 'another connection' },
    { provider: 'gemini', instruction: 'level chosen', thinkingLevel: 'low' },
    { provider: 'gemini', instruction: 'another model chosen', model: 'gemini-4-argon' },
    { provider: 'gemini', instruction: 'the configured model named', model: 'gemini-3.8-flash' },
  ] });
  await until(() => workers.runs.length === 5);
  assert.deepEqual(workers.runs.map(run => [workers.get(run.id).model, workers.get(run.id).thinkingLevel]), [
    ['gemini-3.8-flash', 'high'], ['gpt-6-astra', 'medium'], ['gemini-3.8-flash', 'low'], ['gemini-4-argon', 'medium'], ['gemini-3.8-flash', 'high'],
  ]);
  for (const run of [...workers.runs]) workers.finish(run, 'done');
  await pending;
  // 수준만 적힌 설정은 그 연결의 기본 모델에 걸린다.
  team.workerDefault = () => ({ connection: 'gpt', thinkingLevel: 'low' });
  const levelOnly = team.request(main.id, 'delegate_tasks', { tasks: [{ provider: 'gpt', instruction: 'default model' }, { provider: 'gpt', instruction: 'another model', model: 'gpt-6-mini' }] });
  await until(() => workers.runs.length === 7);
  assert.deepEqual(workers.runs.slice(5).map(run => [workers.get(run.id).model, workers.get(run.id).thinkingLevel]), [['gpt-6-astra', 'low'], ['gpt-6-mini', 'medium']]);
  for (const run of workers.runs.slice(5)) workers.finish(run, 'done');
  await levelOnly;
});

test('a configured default worker model or level that is not connected is refused before any worker is created', async t => {
  const { team, workers, store } = setup(t), main = await team.main('p1'); withCatalog(workers);
  const before = store.state.workers.length, plain = [{ provider: 'gemini', instruction: 'nothing chosen' }];
  team.workerDefault = () => ({ connection: 'gemini', model: 'gemini-not-connected', thinkingLevel: 'high' });
  await assert.rejects(team.request(main.id, 'delegate_tasks', { tasks: plain }), { status: 422, message: /설정의 기본 위임 모델이 Gemini에 연결된 모델이 아닙니다: gemini-not-connected/ });
  await assert.rejects(team.request(main.id, 'delegate_tasks', { tasks: [{ ...plain[0], thinkingLevel: 'low' }] }), { status: 422, message: /설정의 기본 위임 모델/ }, 'a level chosen by the director does not hide the bad model');
  team.workerDefault = () => ({ connection: 'gpt', model: 'gpt-6-mini', thinkingLevel: 'high' });
  await assert.rejects(team.request(main.id, 'delegate_tasks', { tasks: [{ provider: 'gpt', instruction: 'nothing chosen' }] }), { status: 422, message: /설정의 기본 위임 추론 수준\(high\)을 쓸 수 없습니다\. gpt-6-mini의 추론 수준: low, medium/ });
  assert.equal(store.state.workers.length, before); assert.equal(store.state.tasks.length, 0);
  // 고른 것도 설정에 적힌 것도 없는 묶음은 모델 목록을 부르지 않는다.
  team.workerDefault = () => ({ connection: 'gemini' }); workers.catalogCalls = 0;
  const pending = team.request(main.id, 'delegate_tasks', { tasks: plain });
  await until(() => workers.runs.length === 1);
  assert.equal(workers.catalogCalls, 0);
  workers.finish(workers.runs[0], 'done'); await pending;
});

test('workers run with the model and reasoning level chosen per task and the actual values are recorded', async t => {
  const { team, workers, store } = setup(t), main = await team.main('p1'); withCatalog(workers);
  const first = team.request(main.id, 'delegate_tasks', { tasks: [{ provider: 'gemini', instruction: 'Opinion', model: 'gemini-3.8-flash', thinkingLevel: 'high' }, { provider: 'gpt', instruction: 'Check' }] });
  await until(() => workers.runs.length === 2);
  const [flash, gpt] = workers.runs.map(run => workers.get(run.id));
  assert.deepEqual([flash.provider, flash.model, flash.thinkingLevel], ['gemini', 'gemini-3.8-flash', 'high']);
  assert.deepEqual([gpt.provider, gpt.model, gpt.thinkingLevel], ['gpt', 'gpt-6-astra', 'medium'], 'no choice means the provider default at medium');
  assert.deepEqual(store.state.tasks.map(task => [task.model, task.thinkingLevel]), [['gemini-3.8-flash', 'high'], ['gpt-6-astra', 'medium']]);
  const statuses = store.events.filter(e => e.type === 'task_status');
  assert.ok(statuses.length > 0 && statuses.every(e => e.task.id && e.task.status && !('model' in e.task) && !('instruction' in e.task) && !('output' in e.task)), 'status events carry state only');
  for (const run of workers.runs) workers.finish(run, 'done');
  assert.deepEqual((await first).tasks.map(task => [task.model, task.thinkingLevel]), [['gemini-3.8-flash', 'high'], ['gpt-6-astra', 'medium']]);
  // 같은 지시 안의 다음 묶음은 다른 모델과 추론 수준을 쓸 수 있고, 맞는 워커가 없으면 새로 만든다.
  const second = team.request(main.id, 'delegate_tasks', { tasks: [{ provider: 'gemini', instruction: 'Again', model: 'gemini-4-argon', thinkingLevel: 'low' }, { provider: 'gemini', instruction: 'Same as before', model: 'gemini-3.8-flash', thinkingLevel: 'high' }] });
  await until(() => workers.runs.length === 4);
  const [argon, reused] = workers.runs.slice(2).map(run => workers.get(run.id));
  assert.notEqual(argon.id, flash.id); assert.deepEqual([argon.model, argon.thinkingLevel], ['gemini-4-argon', 'low']);
  assert.equal(reused.id, flash.id, 'an idle worker with the same model and level is reused');
  for (const run of workers.runs.slice(2)) workers.finish(run, 'done');
  assert.deepEqual((await second).tasks.map(task => [task.model, task.thinkingLevel]), [['gemini-4-argon', 'low'], ['gemini-3.8-flash', 'high']]);
  const explicit = await workers.create({ projectId: 'p1', provider: 'gpt', model: 'gpt-6-mini', thinkingLevel: 'low' });
  await assert.rejects(team.request(main.id, 'delegate_tasks', { tasks: [{ provider: 'gpt', instruction: 'x', workerId: explicit.id, thinkingLevel: 'medium' }] }), { status: 422, message: /모델·추론 수준이 요청과 다릅니다/ });
});

test('an unconnected model is refused before any worker or task is created', async t => {
  const { team, workers, store } = setup(t), main = await team.main('p1'); withCatalog(workers);
  const count = () => store.state.workers.length, before = count();
  const good = { provider: 'gemini', instruction: 'Valid first item', model: 'gemini-3.8-flash', thinkingLevel: 'high' };
  await assert.rejects(team.request(main.id, 'delegate_tasks', { tasks: [good, { provider: 'gpt', instruction: 'x', model: 'gpt-not-connected' }] }), { status: 422, message: /GPT에 연결된 모델이 아닙니다: gpt-not-connected/ });
  await assert.rejects(team.request(main.id, 'delegate_tasks', { tasks: [good, { provider: 'claude', instruction: 'x' }] }), { status: 422, message: /Claude 연결을 확인하세요/ });
  await assert.rejects(team.request(main.id, 'delegate_tasks', { tasks: [good, { provider: 'gpt', instruction: 'x', model: 'gpt-6-mini', thinkingLevel: 'high' }] }), { status: 422, message: /gpt-6-mini의 추론 수준: low, medium/ });
  await assert.rejects(team.request(main.id, 'delegate_tasks', { tasks: [good, { provider: 'gpt', instruction: 'x', thinkingLevel: 'extreme' }] }), { status: 422, message: /추론 수준은/ });
  assert.equal(count(), before, 'the valid first item must not leave a worker behind');
  assert.equal(store.state.tasks.length, 0); assert.equal(workers.runs.length, 0);
  const models = await team.request(main.id, 'team_models', {});
  assert.deepEqual(models.providers.map(p => [p.id, p.available]), [['gpt', true], ['gemini', true], ['claude', false]]);
  assert.match(models.providers[2].reason, /로그인/); assert.deepEqual(models.providers[1].models.map(m => m.id), ['gemini-4-argon', 'gemini-3.8-flash']);
  assert.deepEqual(models.attentionLevels, ['high', 'normal', 'low']);
});

test('consultation opinions are tied to the director run and one round is never dispatched twice', async t => {
  const { team, workers, store } = setup(t), main = await team.main('p1'); main.runId = 'director-run-1';
  const triad = { id: 'triad-1', round: 1 };
  const pending = team.request(main.id, 'delegate_tasks', { triad, tasks: specs });
  await until(() => workers.runs.length === 2);
  assert.deepEqual(store.state.tasks.map(task => [task.kind, task.parentRunId, task.triad]), [['opinion', 'director-run-1', { id: 'triad-1', round: 1, seat: 1 }], ['opinion', 'director-run-1', { id: 'triad-1', round: 1, seat: 2 }]]);
  await assert.rejects(team.request(main.id, 'delegate_tasks', { triad, tasks: specs }), { status: 422, message: /같은 차수는 이미 내보냈습니다/ });
  assert.equal(workers.runs.length, 2, 'the duplicate round starts no worker');
  workers.finish(workers.runs[0], 'opinion failed', true); workers.finish(workers.runs[1], 'opinion B');
  const result = await pending;
  assert.deepEqual(result.tasks.map(task => [task.kind, task.status]), [['opinion', 'failed'], ['opinion', 'completed']], 'one failed opinion still returns the other');
  await assert.rejects(team.request(main.id, 'delegate_tasks', { triad, tasks: specs }), { status: 422 }, 'a finished round is not resent either');
  const next = team.request(main.id, 'delegate_tasks', { triad: { id: 'triad-1', round: 2 }, tasks: [specs[0]] });
  await until(() => workers.runs.length === 3); workers.finish(workers.runs[2], 'second round');
  assert.equal((await next).tasks[0].output, 'second round');
  await assert.rejects(team.request(main.id, 'delegate_tasks', { triad: { id: 'bad id', round: 1 }, tasks: specs }), { status: 422 });
  const plain = team.request(main.id, 'delegate_tasks', { tasks: [specs[1]] });
  await until(() => workers.runs.length === 4);
  const task = store.state.tasks.at(-1); assert.equal(task.kind, 'task'); assert.equal(task.triad, undefined); assert.equal(task.parentRunId, 'director-run-1');
  workers.finish(workers.runs[3], 'done'); await plain;
});

// Pi 콘솔에서 Esc로 지시를 중단하면 그 도구 호출의 중단 신호가 여기까지 온다 (Pi 중심 협의 통합 7단계).
// ADE에는 중지 버튼이 없으므로 보조 작업을 멈추는 길은 이것 하나다.
test('interrupting the director in the Pi console stops the tasks of that instruction and leaves other consoles alone', async t => {
  const { team, workers, store } = setup(t), main = await team.main('p1'), other = await team.main('p2');
  const stop = new AbortController();
  const mine = team.request(main.id, 'delegate_tasks', { tasks: specs }, { signal: stop.signal });
  const unrelated = team.request(other.id, 'delegate_tasks', { tasks: [specs[0]] });
  await until(() => workers.runs.length === 3);
  const ownRuns = workers.runs.filter(r => workers.get(r.id).projectId === 'p1'), otherRun = workers.runs.find(r => workers.get(r.id).projectId === 'p2');
  stop.abort();
  await assert.rejects(mine, error => error.name === 'AbortError');
  await until(() => workers.cancels.length === 2);
  assert.deepEqual(new Set(workers.cancels), new Set(ownRuns.map(r => r.id)), 'both tasks of the interrupted instruction were told to stop');
  assert.ok(store.state.tasks.filter(task => task.ownerId === main.id).every(task => ['cancelling', 'cancelled'].includes(task.status)));
  assert.equal(store.state.tasks.find(task => task.ownerId === other.id).status, 'running', 'another console keeps working');
  workers.finish(otherRun, 'done'); await unrelated;
});

test('readOnly isolates workers at allocation time, enforces readOnly on triad opinions, and rejects mismatched workerId', async t => {
  const { team, workers, store } = setup(t), main = await team.main('p1');
  // 잘못된 readOnly 타입은 워커 생성 전에 422로 거절한다.
  await assert.rejects(team.request(main.id, 'delegate_tasks', { tasks: [{ provider: 'claude', instruction: 'Review', readOnly: 'yes' }] }), { status: 422, message: /readOnly/ });
  assert.equal(store.state.workers.filter(w => w.role !== 'main').length, 0);

  // 읽기 전용 작업은 readOnly: true 워커를 만들고, 이어지는 일반 작업은 그 워커를 재사용하지 않는다.
  const roRun = team.request(main.id, 'delegate_tasks', { tasks: [{ provider: 'claude', instruction: 'Audit code', readOnly: true }] });
  await until(() => workers.runs.length === 1);
  const roWorker = workers.get(workers.runs[0].id);
  assert.equal(roWorker.readOnly, true);
  assert.match(roWorker.name, /읽기 전용/);
  workers.finish(workers.runs[0], 'audit ok');
  const roResult = await roRun;
  assert.equal(roResult.tasks[0].readOnly, true);

  // 명시적 workerId에서 readOnly를 생략하면 해당 워커의 읽기 전용 설정을 그대로 이어받는다.
  const followUp = team.request(main.id, 'delegate_tasks', { tasks: [{ provider: 'claude', instruction: 'Follow-up question', workerId: roWorker.id }] });
  await until(() => workers.runs.length === 2);
  assert.equal(workers.runs[1].id, roWorker.id);
  workers.finish(workers.runs[1], 'follow-up ok');
  assert.equal((await followUp).tasks[0].readOnly, true);

  // 명시적 workerId로 readOnly: false를 보내 읽기 전용 워커에 쓰기 작업을 섞으려 하면 422 거절한다.
  await assert.rejects(team.request(main.id, 'delegate_tasks', { tasks: [{ provider: 'claude', instruction: 'Edit file', workerId: roWorker.id, readOnly: false }] }), { status: 422, message: /읽기 전용 설정/ });

  const rwRun = team.request(main.id, 'delegate_tasks', { tasks: [{ provider: 'claude', instruction: 'Edit file' }] });
  await until(() => workers.runs.length === 3);
  const rwWorker = workers.get(workers.runs[2].id);
  assert.notEqual(rwWorker.id, roWorker.id);
  assert.equal(Boolean(rwWorker.readOnly), false);
  workers.finish(workers.runs[2], 'edit ok');
  await rwRun;

  // 쓰기 가능 워커에 readOnly: true로 workerId를 고정하면 422 거절한다.
  await assert.rejects(team.request(main.id, 'delegate_tasks', { tasks: [{ provider: 'claude', instruction: 'Review', workerId: rwWorker.id, readOnly: true }] }), { status: 422, message: /읽기 전용 설정/ });
  // 쓰기 가능 워커에 triad 의견을 고정해도 422 거절한다.
  await assert.rejects(team.request(main.id, 'delegate_tasks', { triad: { id: 'bad-triad', round: 1 }, tasks: [{ provider: 'claude', instruction: 'Opinion', workerId: rwWorker.id }] }), { status: 422, message: /읽기 전용 설정/ });

  // 두 번째 readOnly: true 작업은 유휴 readOnly 워커를 재사용한다.
  const roAgain = team.request(main.id, 'delegate_tasks', { tasks: [{ provider: 'claude', instruction: 'Second audit', readOnly: true }] });
  await until(() => workers.runs.length === 4);
  assert.equal(workers.runs[3].id, roWorker.id);
  workers.finish(workers.runs[3], 'audit 2 ok');
  await roAgain;

  // triad 의견 작업은 호출자가 readOnly를 빼거나 false로 보내도 강제로 readOnly: true 워커에 배정한다.
  const triadRun = team.request(main.id, 'delegate_tasks', { triad: { id: 'ro-triad', round: 1 }, tasks: [{ provider: 'claude', instruction: 'Opinion', readOnly: false }] });
  await until(() => workers.runs.length === 5);
  assert.equal(workers.runs[4].id, roWorker.id);
  workers.finish(workers.runs[4], 'opinion ok');
  const triadResult = await triadRun;
  assert.equal(triadResult.tasks[0].readOnly, true);
});

test('Team rejects Gemini minimal fail-closed when agyFirst is enabled, including mixed batches, missing catalog, workerDefault, and reused minimal workerId', async t => {
  const store = new MemoryStore(), workers = new FakeWorkers(store);
  workers.providers = [
    { id: 'gpt', provider: 'openai-codex', available: true, model: 'gpt-6-astra' },
    { id: 'gemini', provider: 'google-vertex', available: true, model: 'gemini-3.5-flash' },
    { id: 'claude', provider: 'anthropic', available: true, model: 'claude-opus-5-5' },
  ];
  const library = { get(id) { const p = store.state.projects.find(p => p.id === id); if (!p) throw Error('Unknown project'); return p; } };
  let agyFirstFlag = true;
  const team = new Team({ store, workers, library, agyFirst: () => agyFirstFlag });
  t.after(() => team.close());
  const main = await team.main('p1', 'gpt');

  // 1) 혼합 배치 [정상 태스크, minimal 차단 태스크]에서 카탈로그가 없어도(workers.catalog 미제공) 워커·태스크 0건 생성으로 원자적 422 거절.
  assert.equal(workers.catalog, undefined);
  await assert.rejects(
    team.request(main.id, 'delegate_tasks', {
      tasks: [
        { provider: 'gpt', instruction: 'Valid task', model: 'gpt-6-astra', thinkingLevel: 'medium' },
        { provider: 'gemini', instruction: 'Blocked minimal task', model: 'gemini-3.5-flash', thinkingLevel: 'minimal' },
      ],
    }),
    { status: 422, code: 'TASK_REJECTED', message: /low 이상.*routing\.agyFirst/ },
  );
  assert.equal(store.state.workers.filter(w => w.role !== 'main').length, 0, 'mixed batch must create zero workers on rejection');
  assert.equal(store.state.tasks.length, 0, 'mixed batch must create zero tasks on rejection');

  // 2) workerDefault가 minimal을 지정한 경우에도 422 거절.
  team.workerDefault = () => ({ connection: 'gemini', model: 'gemini-3.5-flash', thinkingLevel: 'minimal' });
  await assert.rejects(
    team.request(main.id, 'delegate_tasks', { tasks: [{ provider: 'gemini', instruction: 'Default minimal' }] }),
    { status: 422, code: 'TASK_REJECTED', message: /유료 Vertex\/Google 폴백 차단/ },
  );
  assert.equal(store.state.workers.filter(w => w.role !== 'main').length, 0);
  team.workerDefault = () => null;

  // 3) 기존에 minimal로 생성돼 있던 워커를 workerId로 재사용(thinkingLevel 생략)해도 422 거절.
  const existingMinimal = await workers.create({ projectId: 'p1', provider: 'gemini', model: 'gemini-3.5-flash', thinkingLevel: 'minimal' });
  await assert.rejects(
    team.request(main.id, 'delegate_tasks', { tasks: [{ provider: 'gemini', workerId: existingMinimal.id, instruction: 'Reuse minimal worker' }] }),
    { status: 422, code: 'TASK_REJECTED', message: /유료 Vertex\/Google 폴백 차단/ },
  );
  assert.equal(store.state.tasks.length, 0);

  // 4) agyFirst 비활성(false)이면 같은 minimal 요청을 정상 허용.
  agyFirstFlag = false;
  const allowed = team.request(main.id, 'delegate_tasks', { tasks: [{ provider: 'gemini', model: 'gemini-3.5-flash', thinkingLevel: 'minimal', instruction: 'Allowed when agyFirst off' }] });
  await until(() => workers.runs.length === 1);
  assert.equal(workers.runs[0].id, existingMinimal.id);
  workers.finish(workers.runs[0], 'ok');
  const res = await allowed;
  assert.equal(res.tasks[0].status, 'completed');
  assert.equal(res.tasks[0].thinkingLevel, 'minimal');
});
