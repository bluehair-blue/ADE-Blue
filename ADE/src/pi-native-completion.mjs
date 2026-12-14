import {CustomEditor} from '@earendil-works/pi-coding-agent';
import {getSupportedThinkingLevels} from '@earendil-works/pi-ai';
import {configuredConnections,transportOf,CLAUDE_CLI_TRANSPORT} from './connections.mjs';

const hints = {
  export: '저장할 HTML 또는 JSONL 경로를 입력하세요',
  import: '가져올 JSONL 세션 파일을 선택하세요',
  name: '세션 이름을 직접 입력하세요',
  compact: '요약에 반영할 지시를 직접 입력하세요 (생략 가능)',
  bug: '문제와 재현 방법을 직접 입력하세요',
};
const argumentCommands = new Set(['model', 'thinking', 'login', ...Object.keys(hints)]);
// /model 목록의 묶음은 설정의 연결이다. 같은 공급자를 공유하는 후행 연결(예: Gemini와 Carbon의 google-vertex)은
// 앞선 첫 연결로 합쳐 중복 표시를 막고, 후행 연결의 id는 검색 별칭으로 남겨 둔다.
// Claude Code를 실행하는 연결은 Pi 메인의 모델을 담지 않는다(그 공급자의 모델은 다른 묶음이나 공급자 묶음으로 간다).
const families = (connections = configuredConnections()) => {
  const result = [];
  for (const connection of connections) {
    const claudeCli = transportOf(connection) === CLAUDE_CLI_TRANSPORT;
    if (!claudeCli) {
      const existing = result.find(group => !group.claudeCli && group.provider === connection.provider);
      if (existing) {
        if (!existing.aliases.includes(connection.id)) existing.aliases.push(connection.id);
        continue;
      }
    }
    result.push({
      label: connection.label,
      key: connection.id,
      aliases: [connection.id],
      provider: connection.provider,
      accepts: p => !claudeCli && p === connection.provider,
      claudeCli,
    });
  }
  return result;
};

/** Only an actual editor submission can authorize the subsequent reasoning dialog. */
export function createNativeReasoningSelection(pi) {
  let pending;
  const isInteractive = ctx => ctx.mode === 'tui' && ctx.hasUI && ctx.isIdle();
  async function choose(model, ctx) {
    const levels = getSupportedThinkingLevels(model);
    if (levels.length < 2) return;
    const previous = pi.getThinkingLevel();
    const currentFirst = levels.includes(previous) ? [previous, ...levels.filter(level => level !== previous)] : levels;
    const selected = await ctx.ui.select(`${model.name || model.id} · 추론 수준`, currentFirst);
    if (selected !== undefined && levels.includes(selected) && ctx.model?.provider === model.provider && ctx.model?.id === model.id) pi.setThinkingLevel(selected);
  }
  return {
    submitted(text, ctx) {
      pending = undefined;
      const match = text.trim().match(/^\/model\s+([^\s/]+\/\S+)$/);
      if (!match || !isInteractive(ctx)) return;
      const request = {reference: match[1]};
      pending = request;
      // Selecting the already-current model emits no model_select event in the SDK.
      return async () => {
        if (pending !== request) return;
        pending = undefined;
        if (isInteractive(ctx) && `${ctx.model?.provider}/${ctx.model?.id}` === request.reference) await choose(ctx.model, ctx);
      };
    },
    async modelSelected(event, ctx) {
      const request = pending;
      pending = undefined;
      if (!request || event.source !== 'set' || !isInteractive(ctx)) return;
      if (`${event.model.provider}/${event.model.id}` !== request.reference) return;
      await choose(event.model, ctx);
    },
  };
}

// Windows Terminal keeps Ctrl+V for its own paste. With only an image on the clipboard it sends this empty paste.
const EMPTY_BRACKETED_PASTE = '\x1b[200~\x1b[201~';

export class ArgumentCompletionEditor extends CustomEditor {
  constructor(tui, theme, keybindings, onUserSubmit) {
    super(tui, theme, keybindings);
    this.onUserSubmit = onUserSubmit;
  }
  handleInput(data) {
    if (data === EMPTY_BRACKETED_PASTE && this.onPasteImage) { this.onPasteImage(); return; }
    const original = this.onSubmit;
    this.onSubmit = text => {
      const afterSubmit = this.onUserSubmit?.(text);
      const result = original?.(text);
      if (afterSubmit) void Promise.resolve(result).then(afterSubmit).catch(() => {});
      return result;
    };
    try { super.handleInput(data); }
    finally { this.onSubmit = original; }
  }
}

/** Public-provider decorator: never changes session, credentials, or command handlers. */
export function createNativeArgumentCompletion(base, {allowProvider = () => true, onContinue = () => {}, connections} = {}) {
  const actions = new WeakMap();
  function tagged(item, action) {
    const copy = {...item};
    actions.set(copy, action);
    return copy;
  }
  function replacement(text, item, next = false, inert = false) {
    return tagged(item, {text, next, inert});
  }
  function wrapNative(result, {exact, command, next = false, directories = false} = {}) {
    if (!result) return null;
    return {prefix: result.prefix.startsWith('/') ? result.prefix.slice(1) : result.prefix,
      items: result.items.map(item => tagged(item, {nativeItem: item, nativePrefix: result.prefix, exact, command, next: next || (directories && item.label.endsWith('/'))}))};
  }
  return {
    triggerCharacters: base.triggerCharacters,
    shouldTriggerFileCompletion(lines, line, col) {
      if (/^\s*\/\S+\s/.test((lines[line] || '').slice(0, col))) return true;
      return base.shouldTriggerFileCompletion?.(lines, line, col) ?? true;
    },
    async getSuggestions(lines, line, col, options) {
      const text = (lines[line] || '').slice(0, col);
      const match = text.match(/^(\s*)\/(\S*)(?:\s(.*))?$/);
      if (!match) return base.getSuggestions(lines, line, col, options);
      const [, indent, command, arg] = match;
      const exact = arg === undefined;
      const queryLines = [...lines];
      queryLines[line] = `${indent}/${command} ${arg ?? ''}`;
      const queryCol = queryLines[line].length;
      if (command === 'model') {
        // Native provider owns catalog availability, scopes, model IDs and refreshing.
        const catalog = await base.getSuggestions(['/model '], 0, 7, {...options, force: false});
        if (options.signal.aborted) return null;
        const models = (catalog?.items ?? []).filter(item => allowProvider(item.value.split('/')[0]));
        const configured = connections ?? configuredConnections();
        const groups = families(configured).map(family => ({...family, models: models.filter(item => family.accepts(item.value.split('/')[0]))}));
        // 설정에 연결을 적어 둔 설치에서는 연결 목록 밖 공급자(예: 로그인이 남은 github-copilot, openai-codex)를
        // /model 그룹 목록에 자동 추가하지 않는다. 연결이 비어 있거나 어느 그룹에도 모델이 없을 때만 Pi 가용 공급자를 펼친다.
        if (!configured.length || !groups.some(group => group.models.length > 0)) {
          for (const item of models) {
            const provider = item.value.split('/')[0];
            if (!groups.some(group => group.accepts(provider))) {
              groups.push({label: provider, key: provider, aliases: [provider], provider, accepts: p => p === provider, models: models.filter(m => m.value.startsWith(`${provider}/`))});
            }
          }
        }
        const search = (arg ?? '').trim().toLowerCase();
        const matchedAlias = group => group.aliases.find(alias => search === alias || search.startsWith(`${alias} `) || search.startsWith(`${alias}/`));
        let selected, matchedKey;
        for (const group of groups) {
          const hit = matchedAlias(group);
          if (hit) { selected = group; matchedKey = hit; break; }
        }
        if (selected) {
          const filter = search.slice(matchedKey.length).replace(/^[ /]+/, '');
          const items = selected.models.filter(item => `${item.value} ${item.label}`.toLowerCase().includes(filter));
          if (!items.length) return {prefix: arg ?? '', items: [replacement(text, {value: arg ?? '', label: selected.label, description: selected.models.length ? '일치하는 모델 없음' : '현재 Pi 메인에서 사용 가능한 모델 없음'}, false, true)]};
          return {prefix: arg ?? '', items: items.map(item => replacement(`${indent}/model ${item.value}`, item))};
        }
        // Accept native provider/model queries, including providers outside the configured connections.
        const nativeModels = async () => {
          const result = await base.getSuggestions(queryLines, line, queryCol, {...options, force: false});
          if (!result) return null;
          return wrapNative({...result, items: result.items.filter(item => allowProvider(item.value.split('/')[0]))}, {exact, command});
        };
        if (search.includes('/')) return nativeModels();
        const matching = groups.filter(group => !search || `${group.label} ${group.aliases.join(' ')}`.toLowerCase().includes(search));
        if (!matching.length) return nativeModels();
        return {prefix: arg ?? '', items: matching.map(group => replacement(`${indent}/model ${group.key} `, {
          value: `${group.key} `, label: group.label,
          description: group.models.length ? `${group.models.length}개 모델 · 선택하여 목록 보기` : group.claudeCli ? 'Claude Code 실행 연결 · Pi 메인에서는 쓰지 않고 위임 워커에서 사용' : '현재 Pi 메인에서 사용 가능한 모델 없음',
        }, group.models.length > 0, group.models.length === 0))};
      }
      if (exact && !argumentCommands.has(command)) {
        const nativeArgs = await base.getSuggestions(queryLines, line, queryCol, {...options, force: false});
        if (nativeArgs) return wrapNative(nativeArgs, {exact, command});
      }
      if (argumentCommands.has(command) || !exact) {
        if (command === 'export' || command === 'import') {
          const paths = await base.getSuggestions(queryLines, line, queryCol, {...options, force: true});
          if (paths) return wrapNative(paths, {exact, command, directories: true});
        } else {
          const native = await base.getSuggestions(queryLines, line, queryCol, {...options, force: false});
          if (native) return wrapNative(native, {exact, command});
        }
        if (hints[command] && !(arg ?? '').trim()) return {prefix: arg ?? '', items: [replacement(`${indent}/${command} `, {value: '', label: hints[command], description: '직접 입력'}, false)]};
        if (!exact) return null;
      }
      const native = await base.getSuggestions(lines, line, col, options);
      if (!native) return null;
      // Only argument-taking commands advance; no-argument built-in selectors retain native behavior.
      const withArguments = new Set(argumentCommands);
      await Promise.all(native.items.filter(item => !withArguments.has(item.value)).map(async item => {
        const commandLine = `/${item.value} `;
        const args = await base.getSuggestions([commandLine], 0, commandLine.length, {...options, force: false});
        if (args?.items?.length) withArguments.add(item.value);
      }));
      if (!native.items.some(item => withArguments.has(item.value))) return native;
      return {prefix: native.prefix.replace(/^\//, ''), items: native.items.map(item =>
        tagged(item, {nativeItem: item, nativePrefix: native.prefix, next: withArguments.has(item.value)}))};
    },
    applyCompletion(lines, line, col, item, prefix) {
      const action = actions.get(item);
      if (!action) return base.applyCompletion(lines, line, col, item, prefix);
      if (action.inert) return {lines: [...lines], cursorLine: line, cursorCol: col};
      let result;
      if (action.nativeItem) {
        const input = [...lines];
        if (action.exact) input[line] = input[line].slice(0, col) + ' ' + input[line].slice(col);
        result = base.applyCompletion(input, line, col + (action.exact ? 1 : 0), action.nativeItem, action.nativePrefix);
      } else {
        const updated = [...lines];
        updated[line] = action.text + lines[line].slice(col);
        result = {lines: updated, cursorLine: line, cursorCol: action.text.length};
      }
      if (action.next) onContinue(result);
      return result;
    },
  };
}

/** SDK copies all default handlers and settings onto CustomEditor via this public factory. */
export async function installNativeArgumentCompletion(ctx, options = {}) {
  // refreshOnCreate:false leaves availability empty. Hydrate once per session start,
  // using read-only auth discovery, so native model handlers share the same snapshot.
  // getAvailable checks credentials; unlike refresh(), it does not refresh catalogs.
  if (options.modelRuntime) {
    try {
      await options.modelRuntime.getAvailable();
      ctx.ui.setStatus?.('ade-completion', undefined);
    } catch {
      ctx.ui.setStatus?.('ade-completion', '모델 목록 확인 실패 · 현재 세션 유지 · /reload로 다시 확인');
    }
  }
  let editor;
  ctx.ui.addAutocompleteProvider(base => createNativeArgumentCompletion(base, {...options, onContinue(result) {
    queueMicrotask(() => {
      if (!editor || editor.getText() !== result.lines.join('\n')) return;
      const cursor = editor.getCursor();
      if (cursor.line === result.cursorLine && cursor.col === result.cursorCol) editor.handleInput('\t');
    });
  }}));
  ctx.ui.setEditorComponent((tui, theme, keybindings) => {
    editor = new ArgumentCompletionEditor(tui, theme, keybindings, options.onUserSubmit);
    return editor;
  });
}
