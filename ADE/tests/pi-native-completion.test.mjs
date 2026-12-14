import {installPaceCommand} from '../src/request-pacing.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {CombinedAutocompleteProvider} from '@earendil-works/pi-tui';
import {CustomEditor, ModelRuntime, createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager} from '@earendil-works/pi-coding-agent';
import {getSupportedThinkingLevels} from '@earendil-works/pi-ai';
import {createNativeArgumentCompletion, installNativeArgumentCompletion, createNativeReasoningSelection} from '../src/pi-native-completion.mjs';

const models = [
  {value: 'google-vertex/gemini-real-one', label: 'Gemini One'},
  {value: 'google-vertex/gemini-real-two', label: 'Gemini Two'},
  {value: 'openai-codex/gpt-real', label: 'GPT Real'},
  {value: 'anthropic/claude-real', label: 'Claude Real'},
];
function native(cwd = process.cwd()) {
  return new CombinedAutocompleteProvider([
    {name: 'model', getArgumentCompletions: prefix => models.filter(m => m.value.includes(prefix))},
    {name: 'thinking', getArgumentCompletions: prefix => ['low', 'medium', 'high'].filter(v => v.startsWith(prefix)).map(value => ({value, label: value}))},
    {name: 'login', getArgumentCompletions: () => [{value: 'native-auth', label: 'Native Auth'}]},
    {name: 'deploy', getArgumentCompletions: () => [{value: 'staging', label: 'Staging'}]},
    ...['settings', 'name', 'compact', 'bug', 'import', 'export'].map(name => ({name})),
  ], cwd);
}
const opts = () => ({signal: new AbortController().signal, force: false});
const suggest = (provider, text, options = opts()) => provider.getSuggestions([text], 0, text.length, options);
const apply = (provider, text, result, index = 0) => provider.applyCompletion([text], 0, text.length, result.items[index], result.prefix);
const tick = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };

test('native model catalog is grouped and actual provider/model IDs are inserted without execution', async () => {
  const continuation = [];
  const provider = createNativeArgumentCompletion(native(), {allowProvider: p => p !== 'anthropic', onContinue: r => continuation.push(r)});
  const groups = await suggest(provider, '/model');
  // 묶음은 설정의 연결 목록 순서다(검사 설정: gpt, gemini, claude, copilot).
  assert.deepEqual(groups.items.map(i => i.label), ['GPT', 'Gemini', 'Claude', 'Copilot']);
  assert.equal(groups.prefix.startsWith('/'), false);
  assert.equal(apply(provider, '/model', groups, 1).lines[0], '/model gemini ');
  assert.equal(continuation.length, 1);
  assert.equal(apply(provider, '/model', groups, 2).lines[0], '/model');
  const choices = await suggest(provider, '/model gemini ');
  assert.equal(choices.items.length, 2);
  assert.equal(apply(provider, '/model gemini ', choices).lines[0], '/model google-vertex/gemini-real-one');
  assert.equal((await suggest(provider, '/model anthropic/')).items.length, 0);
  assert.equal((await suggest(provider, '/model gpt')).items[0].value, 'openai-codex/gpt-real');
});

test('thinking, login, and extension argument completions delegate even on exact command or forced Tab', async () => {
  const provider = createNativeArgumentCompletion(native());
  for (const [command, value] of [['thinking', 'low'], ['login', 'native-auth'], ['deploy', 'staging']]) {
    for (const suffix of ['', ' ']) {
      const text = `/${command}${suffix}`;
      const result = await suggest(provider, text, {...opts(), force: true});
      assert.equal(result.items[0].value, value);
      assert.equal(apply(provider, text, result).lines[0], `/${command} ${value}`);
      assert.equal(result.prefix.startsWith('/'), false);
    }
  }
});

test('argument command name completion advances safely and no-argument selectors retain native behavior', async () => {
  let continued = 0;
  const base = native();
  const provider = createNativeArgumentCompletion(base, {onContinue: () => continued++});
  for (const text of ['/thi', '/dep']) {
    const result = await suggest(provider, text);
    assert.equal(result.prefix.startsWith('/'), false);
    assert.match(apply(provider, text, result).lines[0], /^\/(thinking|deploy) $/);
  }
  assert.equal(continued, 2);
  assert.deepEqual(await suggest(provider, '/settings'), await suggest(base, '/settings'));
});

test('export/import use native filesystem quoting; free text hints never insert fabricated values', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-native-completion-'));
  try {
    fs.writeFileSync(path.join(dir, 'session one.jsonl'), '{}');
    const provider = createNativeArgumentCompletion(native(dir));
    for (const command of ['export', 'import']) {
      const text = `/${command} ses`;
      const result = await suggest(provider, text);
      assert.equal(result.items.length, 1);
      assert.equal(apply(provider, text, result).lines[0], `/${command} "session one.jsonl"`);
    }
    for (const command of ['name', 'compact', 'bug']) {
      const result = await suggest(provider, `/${command}`);
      assert.match(result.items[0].label, /직접 입력/);
      assert.equal(apply(provider, `/${command}`, result).lines[0], `/${command} `);
      assert.equal(await suggest(provider, `/${command} my free text`), null);
    }
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test('actual SDK CustomEditor cascades providers to models and requires a separate submit', async () => {
  let provider, editor;
  const userSubmissions = [];
  const ui = {
    addAutocompleteProvider(factory) { provider = factory(native()); },
    setEditorComponent(factory) {
      editor = factory({requestRender() {}}, {borderColor: s => s, selectList: {selectedPrefix: s => s, selectedText: s => s, description: s => s, scrollInfo: s => s, noMatch: s => s}}, {matches: () => false});
      editor.setAutocompleteProvider(provider);
    },
  };
  await installNativeArgumentCompletion({ui}, {allowProvider: p => p !== 'anthropic', onUserSubmit: text => {userSubmissions.push(text);}});
  assert.ok(editor instanceof CustomEditor);
  const submitted = [];
  editor.onSubmit = text => submitted.push(text);
  for (const character of '/model gem') {
    editor.handleInput(character);
    await tick();
  }
  assert.equal(editor.isShowingAutocomplete(), true);
  editor.handleInput('\r');
  await tick();
  assert.equal(editor.getText(), '/model gemini ');
  assert.equal(editor.isShowingAutocomplete(), true);
  assert.deepEqual(submitted, []);
  editor.handleInput('\r');
  await tick();
  assert.equal(editor.getText(), '/model google-vertex/gemini-real-one');
  assert.deepEqual(submitted, []);
  assert.deepEqual(userSubmissions, []);
  editor.handleInput('\r');
  assert.deepEqual(submitted, ['/model google-vertex/gemini-real-one']);
  assert.deepEqual(userSubmissions, submitted);
});

test('empty bracketed paste from Windows Terminal Ctrl+V runs the clipboard paste; text pastes stay text', async () => {
  let editor;
  const ui = {
    addAutocompleteProvider() {},
    setEditorComponent(factory) {
      editor = factory({requestRender() {}}, {borderColor: s => s, selectList: {selectedPrefix: s => s, selectedText: s => s, description: s => s, scrollInfo: s => s, noMatch: s => s}}, {matches: () => false});
    },
  };
  await installNativeArgumentCompletion({ui});
  // Pi wires its clipboard paste only into a custom editor that has an actionHandlers Map and no onPasteImage yet.
  assert.ok(editor.actionHandlers instanceof Map);
  assert.equal(editor.onPasteImage, undefined);
  let clipboardPastes = 0;
  editor.onPasteImage = () => { clipboardPastes++; };
  editor.handleInput('\x1b[200~\x1b[201~');
  assert.equal(clipboardPastes, 1);
  assert.equal(editor.getText(), '');
  editor.handleInput('\x1b[200~plain text\x1b[201~');
  assert.equal(clipboardPastes, 1);
  assert.equal(editor.getText(), 'plain text');
});

test('user model selection offers only actual model-supported reasoning levels and cancellation preserves level', async () => {
  const runtime = await ModelRuntime.create({credentials: {async read() {}, async list() {return [];}}, modelsPath: null, modelsStorePath: null, refreshOnCreate: false, allowModelNetwork: false});
  const model = runtime.getModels().find(m => m.reasoning && getSupportedThinkingLevels(m).length > 1);
  assert.ok(model);
  const supported = getSupportedThinkingLevels(model);
  let level = supported[0], answer = supported.at(-1);
  const calls = [], writes = [];
  const pi = {getThinkingLevel: () => level, setThinkingLevel(value) {writes.push(value); level = value;}};
  const chooser = createNativeReasoningSelection(pi);
  const ctx = {mode: 'tui', hasUI: true, isIdle: () => true, model, ui: {async select(title, options) {calls.push({title, options}); return answer;}}};
  const event = {source: 'set', model};
  const finished = chooser.submitted(`/model ${model.provider}/${model.id}`, ctx);
  await chooser.modelSelected(event, ctx);
  await finished();
  assert.deepEqual(new Set(calls[0].options), new Set(supported));
  assert.deepEqual(writes, [answer]);
  assert.equal(calls.length, 1);
  answer = undefined;
  const preserved = level;
  chooser.submitted(`/model ${model.provider}/${model.id}`, ctx);
  await chooser.modelSelected(event, ctx);
  assert.equal(level, preserved);
  assert.equal(writes.length, 1);
  assert.equal(calls[1].options[0], preserved);
  // Same-model selection has no SDK event; submit completion must still offer levels.
  await chooser.submitted(`/model ${model.provider}/${model.id}`, ctx)();
  assert.equal(calls.length, 3);
});

test('reasoning selection ignores restore, autonomous, non-UI, busy, stale and unsupported choices', async () => {
  const model = {provider: 'test', id: 'reasoner', reasoning: true, thinkingLevelMap: {off: null, minimal: null, low: 'low', medium: 'medium', high: null, xhigh: null, max: null}};
  let prompts = 0, writes = 0;
  const chooser = createNativeReasoningSelection({getThinkingLevel: () => 'low', setThinkingLevel() {writes++;}});
  const ctx = {mode: 'tui', hasUI: true, isIdle: () => true, model, ui: {async select() {prompts++; return 'max';}}};
  const event = {source: 'set', model};
  await chooser.modelSelected(event, ctx);
  for (const source of ['restore', 'cycle']) {
    chooser.submitted('/model test/reasoner', ctx);
    await chooser.modelSelected({...event, source}, ctx);
  }
  for (const altered of [{hasUI: false}, {mode: 'rpc'}, {isIdle: () => false}]) {
    const noUi = {...ctx, ...altered};
    chooser.submitted('/model test/reasoner', noUi);
    await chooser.modelSelected(event, noUi);
  }
  chooser.submitted('/model test/reasoner', ctx);
  chooser.submitted('regular instruction', ctx);
  await chooser.modelSelected(event, ctx);
  assert.equal(prompts, 0);
  chooser.submitted('/model test/reasoner', ctx);
  await chooser.modelSelected(event, ctx);
  assert.equal(prompts, 1);
  assert.equal(writes, 0);
  const simple = {...model, id: 'simple', reasoning: false};
  chooser.submitted('/model test/simple', {...ctx, model: simple});
  await chooser.modelSelected({source: 'set', model: simple}, {...ctx, model: simple});
  assert.equal(prompts, 1);
});

test('real SDK session model_select supplies current TUI model and chosen reasoning updates session and level event', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-native-session-'));
  let session;
  try {
    const runtime = await ModelRuntime.create({credentials: {
      async read(provider) { return provider === 'anthropic' ? {type: 'api_key', key: 'test-only-no-network'} : undefined; },
      async list() { return [{providerId: 'anthropic', type: 'api_key'}]; },
      async modify() { throw Error('Unexpected auth write'); },
      async delete() { throw Error('Unexpected auth delete'); },
    }, modelsPath: null, modelsStorePath: null, refreshOnCreate: false, allowModelNetwork: false});
    runtime.stream = runtime.streamSimple = runtime.complete = () => {throw Error('Unexpected generation');};
    const candidates = runtime.getModels('anthropic').filter(model => model.reasoning && getSupportedThinkingLevels(model).includes('high'));
    assert.ok(candidates.length >= 2);
    const [initial, next] = candidates;
    const settingsManager = SettingsManager.inMemory({telemetry: {enabled: false}, retry: {enabled: false}, compaction: {enabled: false}});
    let chooser, startContext;
    const events = [], levels = [], dialogs = [], errors = [];
    const loader = new DefaultResourceLoader({cwd: dir, agentDir: dir, settingsManager,
      noContextFiles: true, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
      systemPrompt: 'Offline completion test', agentsFilesOverride: () => ({agentsFiles: []}),
      extensionFactories: [pi => {
        chooser = createNativeReasoningSelection(pi);
        pi.on('session_start', (_event, ctx) => {startContext = ctx;});
        pi.on('model_select', async (event, ctx) => {
          events.push({source: event.source, mode: ctx.mode, hasUI: ctx.hasUI, eventModel: event.model.id, contextModel: ctx.model.id});
          await chooser.modelSelected(event, ctx);
        });
        pi.on('thinking_level_select', event => {levels.push(event);});
      }],
    });
    await loader.reload();
    ({session} = await createAgentSession({cwd: dir, agentDir: dir, modelRuntime: runtime, model: initial,
      thinkingLevel: 'low', resourceLoader: loader, settingsManager, sessionManager: SessionManager.inMemory(dir), tools: []}));
    await session.bindExtensions({mode: 'tui', uiContext: {
      async select(title, options) { dialogs.push({title, options}); return 'high'; },
    }, onError: error => errors.push(error)});
    assert.equal(startContext.mode, 'tui');
    assert.equal(startContext.hasUI, true);
    const afterSubmit = chooser.submitted(`/model ${next.provider}/${next.id}`, startContext);
    await session.setModel(next);
    await afterSubmit();
    await tick();
    assert.deepEqual(errors, []);
    assert.equal(dialogs.length, 1);
    assert.deepEqual(new Set(dialogs[0].options), new Set(getSupportedThinkingLevels(next)));
    assert.deepEqual(events.at(-1), {source: 'set', mode: 'tui', hasUI: true, eventModel: next.id, contextModel: next.id});
    assert.equal(session.model.id, next.id);
    assert.equal(session.thinkingLevel, 'high');
    assert.equal(levels.at(-1).level, 'high');
    assert.equal(levels.at(-1).type, 'thinking_level_select');
    assert.equal(session.messages.length, 0, 'model selection must not start an agent turn');
    // The same captured session-start context remains live after the model change.
    assert.equal(startContext.model.id, next.id);
  } finally {
    session?.dispose();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('real ModelRuntime empty availability is hydrated once without model refresh or generation, retaining scopes', async () => {
  const credentials = {
    async read(provider) { return provider === 'anthropic' ? {type: 'api_key', key: 'test-only-not-a-real-secret'} : undefined; },
    async list() { return [{providerId: 'anthropic', type: 'api_key'}]; },
    async modify() { throw Error('Unexpected credential write'); },
    async delete() { throw Error('Unexpected credential delete'); },
  };
  const runtime = await ModelRuntime.create({credentials, modelsPath: null, modelsStorePath: null, refreshOnCreate: false, allowModelNetwork: false});
  assert.equal(runtime.getAvailableSnapshot().length, 0);
  const originalGetAvailable = runtime.getAvailable.bind(runtime);
  let discovery = 0;
  runtime.getAvailable = (...args) => { discovery++; return originalGetAvailable(...args); };
  runtime.refresh = () => { throw Error('Unexpected catalog refresh'); };
  runtime.stream = runtime.streamSimple = runtime.complete = () => { throw Error('Unexpected model generation'); };
  let scope = [], provider;
  const base = new CombinedAutocompleteProvider([{name: 'model', getArgumentCompletions: () => (scope.length ? scope : runtime.getAvailableSnapshot()).map(model => ({value: `${model.provider}/${model.id}`, label: model.name}))}], process.cwd());
  await installNativeArgumentCompletion({ui: {
    addAutocompleteProvider(factory) { provider = factory(base); },
    setEditorComponent() {},
  }}, {modelRuntime: runtime});
  assert.ok(runtime.getAvailableSnapshot().length > 0);
  for (let i = 0; i < 3; i++) assert.ok((await suggest(provider, '/model claude')).items.length > 0);
  scope = [runtime.getAvailableSnapshot()[0]];
  const choices = await suggest(provider, '/model claude');
  assert.equal(choices.items.length, 1);
  assert.equal(choices.items[0].value, `${scope[0].provider}/${scope[0].id}`);
  assert.equal(discovery, 1);
});

test('failed availability discovery leaves the editor and session usable without retrying per key', async () => {
  let attempts = 0, installed = false, provider;
  const status = [];
  await installNativeArgumentCompletion({ui: {
    setStatus: (...args) => status.push(args),
    addAutocompleteProvider(factory) { provider = factory(native()); },
    setEditorComponent() { installed = true; },
  }}, {modelRuntime: {async getAvailable() { attempts++; throw Error('discovery unavailable'); }}});
  assert.equal(installed, true);
  assert.match(status[0][1], /현재 세션 유지/);
  await suggest(provider, '/model');
  await suggest(provider, '/model gemini');
  assert.equal(attempts, 1);
});

test('native path directory selection continues into its children using public editor input', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ade-native-dir-'));
  try {
    fs.mkdirSync(path.join(dir, 'nested'));
    fs.writeFileSync(path.join(dir, 'nested', 'one.jsonl'), '{}');
    fs.writeFileSync(path.join(dir, 'nested', 'two.jsonl'), '{}');
    let provider, editor;
    await installNativeArgumentCompletion({ui: {
      addAutocompleteProvider(factory) { provider = factory(native(dir)); },
      setEditorComponent(factory) {
        editor = factory({requestRender() {}}, {borderColor: s => s, selectList: {selectedPrefix: s => s, selectedText: s => s, description: s => s, scrollInfo: s => s, noMatch: s => s}}, {matches: () => false});
        editor.setAutocompleteProvider(provider);
      },
    }});
    const submitted = [];
    editor.onSubmit = text => submitted.push(text);
    editor.setText('/import nes');
    editor.handleInput('\t');
    await tick();
    assert.equal(editor.getText(), '/import nested/');
    assert.equal(editor.isShowingAutocomplete(), true);
    editor.handleInput('\r');
    await tick();
    assert.equal(editor.getText(), '/import nested/one.jsonl');
    assert.deepEqual(submitted, []);
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test('/pace exposes actual extension argument choices through native completion without execution',async()=>{
 let spec,calls=0;installPaceCommand({registerCommand:(_name,value)=>spec=value},{pacer:{setIntervalSeconds(){calls++;}}});
 const provider=createNativeArgumentCompletion(new CombinedAutocompleteProvider([{name:'pace',...spec}],process.cwd()));
 for(const text of ['/pace','/pace ']){
  const result=await suggest(provider,text);assert.deepEqual(result.items.map(x=>x.value),['off','5','10','20','30','60']);
  assert.equal(apply(provider,text,result,3).lines[0],'/pace 20');
 }
 assert.equal(calls,0);
});

test('/model merges duplicate provider connections (e.g. Gemini + Carbon) and hides unconfigured providers (e.g. github-copilot)', async () => {
  const catalogWithExtra = [
    {value: 'google-vertex/gemini-4-neon', label: 'Gemini 4 Neon'},
    {value: 'google-vertex/gemini-4-carbon', label: 'Gemini 4 Carbon'},
    {value: 'anthropic/claude-opus-5-5', label: 'Claude Opus 5.5'},
    {value: 'github-copilot/gpt-6-astra', label: 'Copilot GPT'},
    {value: 'openai-codex/gpt-6-astra', label: 'Codex GPT'},
  ];
  const base = new CombinedAutocompleteProvider([
    {name: 'model', getArgumentCompletions: prefix => catalogWithExtra.filter(m => m.value.includes(prefix))},
  ], process.cwd());
  const connections = [
    {id: 'gemini', label: 'Gemini', provider: 'google-vertex', model: 'gemini-4-neon'},
    {id: 'claude', label: 'Claude', provider: 'anthropic', model: 'claude-opus-5-5'},
    {id: 'carbon', label: 'Carbon', provider: 'google-vertex', model: 'gemini-4-carbon'},
  ];
  const provider = createNativeArgumentCompletion(base, {connections});
  const groups = await suggest(provider, '/model');
  assert.deepEqual(groups.items.map(i => i.label), ['Gemini', 'Claude']);
  // 후행 중복 연결 id(carbon)는 별칭으로 계속 열 수 있다.
  const carbonChoices = await suggest(provider, '/model carbon ');
  assert.equal(carbonChoices.items.length, 2);
  assert.equal(carbonChoices.items[0].value, 'google-vertex/gemini-4-neon');
  // 연결 목록이 비어 있으면 Pi가 찾은 공급자를 모두 펼친다.
  const emptyConnProvider = createNativeArgumentCompletion(base, {connections: []});
  const emptyGroups = await suggest(emptyConnProvider, '/model');
  assert.deepEqual(emptyGroups.items.map(i => i.label), ['google-vertex', 'anthropic', 'github-copilot', 'openai-codex']);
});
