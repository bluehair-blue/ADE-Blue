// 위젯 할 일을 받아 두었다가 Claude 커넥터(원격 MCP)로 읽어 주는 Worker.
// PUT /todo는 PC가 쓰기 키로 올리고, POST /mcp는 Claude가 읽기 키로 읽는다. 읽기 키로는 덮어쓸 수 없다.
import { LIMITS, TodoShapeError, renderTodo, shapeTodo } from './todo-format.mjs';

const KV_KEY = 'widget-todo';
const MIN_KEY_LENGTH = 32;
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
// structuredContent는 2025-06-18부터다. 그 뒤 버전은 요청마다 MCP-Protocol-Version 헤더를 붙이고, 헤더가 없으면 2025-03-26으로 본다.
const STRUCTURED_VERSIONS = new Set(['2025-11-25', '2025-06-18']);
const SERVER_INFO = { name: 'ade-blue-widget-todo', title: 'ADE Blue 위젯 할 일', version: '1.0.0' };
const INSTRUCTIONS = "사용자의 바탕화면 위젯(ADE Blue)에 떠 있는 '오늘의 할 일'을 get_widget_todos로 읽는다. 사용자가 오늘 할 일, 우선순위, 확인이 필요한 것, 에이전트 작업 현황을 물으면 먼저 읽는다.";
const TOOL = {
  name: 'get_widget_todos',
  title: '위젯 할 일 읽기',
  description: "사용자의 바탕화면 위젯(ADE Blue)에 떠 있는 '오늘의 할 일'을 읽는다. '내가 할 일'(사용자가 직접 할 일)과 '에이전트가 이어갈 일' 두 구역이고, 사용자의 PC가 Claude Code·Pi·AGY 작업 기록으로 30분마다 다시 만들어 올린다. status는 next(다음 작업), decision(사용자 확인 필요), blocked(막힘), uncertain(검토 필요)이다. 결과에 할 일을 만든 시각과 올린 시각이 있다.",
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { title: '위젯 할 일 읽기', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

const json = (status, body, extra = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra } });
const unauthorized = () => json(401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' });

// 길이가 달라도 같은 시간에 비교하도록 해시끼리 견준다.
async function sameSecret(given, expected) {
  if (!given || !expected) return false;
  const digest = async text => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function bearer(request) {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get('authorization') ?? '');
  return match ? match[1] : '';
}

async function readBody(request) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > LIMITS.bodyBytes) return null;
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length > LIMITS.bodyBytes) return null;
  return new TextDecoder().decode(bytes);
}

async function putTodo(request, env) {
  if (!await sameSecret(bearer(request), env.PUSH_KEY)) return unauthorized();
  const text = await readBody(request);
  if (text === null) return json(413, { error: `본문이 ${LIMITS.bodyBytes}바이트를 넘습니다` });
  let todo;
  try {
    todo = shapeTodo(JSON.parse(text));
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TodoShapeError) return json(400, { error: error instanceof SyntaxError ? 'JSON이 아닙니다' : error.message });
    throw error;
  }
  const pushedAt = new Date().toISOString();
  await env.TODO.put(KV_KEY, JSON.stringify({ todo, pushedAt }));
  return json(200, { ok: true, pushedAt, userActions: todo.userActions.length, agentActions: todo.agentActions.length });
}

async function callTool(params, env, protocolVersion) {
  if (params?.name !== TOOL.name) return { error: { code: -32602, message: `모르는 도구입니다: ${params?.name}` } };
  const stored = await env.TODO.get(KV_KEY, 'json');
  if (!stored) return { result: { content: [{ type: 'text', text: "아직 올라온 할 일이 없습니다. 사용자의 PC에서 할 일 갱신(Refresh-Todo.ps1)이 한 번 돌아야 합니다." }], isError: false } };
  const result = { content: [{ type: 'text', text: renderTodo(stored.todo, { publishedAt: stored.pushedAt, now: Date.now() }) }], isError: false };
  if (STRUCTURED_VERSIONS.has(protocolVersion)) result.structuredContent = stored;
  return { result };
}

async function answer(message, env, protocolVersion) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return { id: null, error: { code: -32600, message: 'Invalid Request' } };
  if (typeof message.method !== 'string') {
    // 클라이언트가 보낸 응답(result/error)은 받기만 한다.
    if (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error')) return null;
    return { id: message.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
  }
  if (!Object.hasOwn(message, 'id')) return null; // 알림(notifications/initialized 등)에는 답하지 않는다.
  const { id, method, params } = message;
  if (id === null) return { id: null, error: { code: -32600, message: 'Invalid Request: id must not be null' } };
  if (message.jsonrpc !== '2.0') return { id, error: { code: -32600, message: 'Invalid Request' } };
  switch (method) {
    case 'initialize': {
      const asked = params?.protocolVersion;
      return { id, result: { protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0], capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS } };
    }
    case 'ping':
      return { id, result: {} };
    case 'tools/list':
      return { id, result: { tools: [TOOL] } };
    case 'tools/call':
      return { id, ...await callTool(params, env, protocolVersion) };
    default:
      return { id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
}

async function postMcp(request, env) {
  if (!await sameSecret(bearer(request), env.READ_KEY)) return unauthorized();
  const protocolVersion = request.headers.get('mcp-protocol-version') ?? '2025-03-26';
  if (!PROTOCOL_VERSIONS.includes(protocolVersion)) return json(400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: `Unsupported MCP-Protocol-Version: ${protocolVersion}` } });
  const text = await readBody(request);
  if (text === null) return json(413, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large' } });
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return json(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  const batch = Array.isArray(body);
  if (batch && body.length === 0) return json(400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: empty batch' } });
  const replies = [];
  for (const message of batch ? body : [body]) {
    const reply = await answer(message, env, protocolVersion);
    if (reply) replies.push({ jsonrpc: '2.0', ...reply });
  }
  if (replies.length === 0) return new Response(null, { status: 202 });
  return json(200, batch ? replies : replies[0]);
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === '/health' && request.method === 'GET') return json(200, { ok: true });
    // 비밀이 비었거나 짧으면 비교하기 전에 막는다(배포 직후 비밀을 넣기 전의 틈 포함).
    if (!(env.PUSH_KEY?.length >= MIN_KEY_LENGTH) || !(env.READ_KEY?.length >= MIN_KEY_LENGTH) || !env.TODO) return json(503, { error: 'Worker 설정(PUSH_KEY, READ_KEY, TODO)이 비었거나 키가 짧습니다' });
    if (pathname === '/todo') return request.method === 'PUT' ? putTodo(request, env) : json(405, { error: 'method not allowed' }, { allow: 'PUT' });
    // 서버가 먼저 보내는 알림이 없어 SSE 스트림(GET)과 세션 종료(DELETE)는 열지 않는다.
    if (pathname === '/mcp') return request.method === 'POST' ? postMcp(request, env) : json(405, { error: 'method not allowed' }, { allow: 'POST' });
    return json(404, { error: 'not found' });
  },
};
