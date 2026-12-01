#!/usr/bin/env node
// Kimi Code 跨会话沟通 MCP server（stdio，零依赖）。
// 通过 Kimi Code 本地 server 的 KAP REST API，让当前会话里的 agent 能列出、读取、
// 投递消息到其他会话，并等待对方回合结束。连接发现遵循 GET /api/v1/kap.md 的指引。

import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'kimi-cross-session', version: '0.1.0' };
const DEFAULT_TIMEOUT_MS = 10_000;
// steer 对方正忙时服务端会挂到下一个步边界；这里只等 8 秒，超时视为「已入队、未确认」。
const STEER_TIMEOUT_MS = 8_000;
const WAIT_POLL_MS = 1_000;
const MAX_WAIT_MS = 60_000;

function kimiHome() {
  return process.env.KIMI_CODE_HOME || join(homedir(), '.kimi-code');
}

function readToken() {
  try {
    return readFileSync(join(kimiHome(), 'server.token'), 'utf8').trim();
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function normalizeHost(host) {
  if (!host || host === '0.0.0.0' || host === '::') return '127.0.0.1';
  if (host === '::1') return '[::1]';
  return host;
}

// 按 kap.md §1：product == "kimi-code-desktop" 优先，再按 started_at 倒序；
// 绝不按 ULID 文件名顺序遍历（那会先撞到最老的进程）。
async function discoverServer() {
  const dir = join(kimiHome(), 'server', 'instances');
  const token = readToken();
  if (!token) throw new Error(`未找到 ${join(kimiHome(), 'server.token')}；请确认 Kimi Code Desktop 或 \`kimi web\` 已启动`);

  let files;
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    throw new Error(`未找到 ${dir}；Kimi Code 本地 server 没有在运行`);
  }

  const instances = files
    .map((f) => {
      try {
        return JSON.parse(readFileSync(join(dir, f), 'utf8'));
      } catch {
        return null;
      }
    })
    .filter((x) => x && (x.port || 0) > 0)
    .sort((a, b) => {
      const pa = a.product === 'kimi-code-desktop' ? 0 : 1;
      const pb = b.product === 'kimi-code-desktop' ? 0 : 1;
      return pa - pb || (b.started_at || 0) - (a.started_at || 0);
    });

  for (const inst of instances) {
    if (!pidAlive(inst.pid)) continue;
    const origin = `http://${normalizeHost(inst.host)}:${inst.port}`;
    const client = new KapClient(origin, token);
    if (await client.ping()) return client;
  }
  throw new Error('没有存活的 Kimi Code 本地 server（desktop 或 `kimi web`）可用');
}

class KapClient {
  constructor(origin, token) {
    this.origin = origin;
    this.token = token;
  }

  async ping() {
    try {
      const res = await fetch(`${this.origin}/api/v1/kap.md`, {
        headers: { Authorization: `Bearer ${this.token}` },
        signal: AbortSignal.timeout(2_000),
      });
      return res.status === 200;
    } catch {
      return false;
    }
  }

  async request(method, path, body, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const res = await fetch(`${this.origin}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`${method} ${path} 返回非 JSON（HTTP ${res.status}）：${text.slice(0, 300)}`);
    }
    if (!res.ok || (json.code !== undefined && json.code !== 0)) {
      const detail = Array.isArray(json.details) ? ` ${JSON.stringify(json.details)}` : '';
      throw new Error(`${method} ${path} 失败（HTTP ${res.status}）：${json.msg || json.message || text.slice(0, 300)}${detail}`);
    }
    return json.data;
  }

  listSessions({ query, pageSize = 50, all = true } = {}) {
    const params = new URLSearchParams();
    params.set('page_size', String(pageSize));
    if (all) params.set('archived', 'all');
    if (query) params.set('query', query);
    return this.request('GET', `/api/v1/sessions?${params}`);
  }

  getSession(id) {
    return this.request('GET', `/api/v1/sessions/${encodeURIComponent(id)}`);
  }

  listTurns(id, { pageSize = 5 } = {}) {
    const params = new URLSearchParams();
    params.set('page_size', String(pageSize));
    return this.request('GET', `/api/v1/sessions/${encodeURIComponent(id)}/agents/main/turns?${params}`);
  }

  sendPrompt(id, text) {
    return this.request('POST', `/api/v1/sessions/${encodeURIComponent(id)}/prompts`, {
      content: [{ type: 'text', text }],
    });
  }

  // steer 在目标正忙时会被服务端挂到「下一个步边界」才确认，可能很久；
  // 客户端只等一小段时间，超时不当作失败——消息已入队，由调用方决定是否 wait。
  steer(id, text) {
    return this.request(
      'POST',
      `/api/v1/sessions/${encodeURIComponent(id)}/steer`,
      { content: [{ type: 'text', text }] },
      { timeoutMs: STEER_TIMEOUT_MS },
    );
  }

  // :wait 是长轮询，服务端最多阻塞 timeout_ms；客户端 abort 要留出余量，否则会先于服务端断开。
  wait(id, timeoutMs) {
    return this.request(
      'POST',
      `/api/v1/sessions/${encodeURIComponent(id)}:wait`,
      { timeout_ms: timeoutMs },
      { timeoutMs: timeoutMs + 5_000 },
    );
  }

  cancel(id) {
    return this.request('POST', `/api/v1/sessions/${encodeURIComponent(id)}:cancel`, {});
  }
}

let clientPromise = null;
function getClient() {
  if (!clientPromise) {
    clientPromise = discoverServer().catch((err) => {
      clientPromise = null;
      throw err;
    });
  }
  return clientPromise;
}

// ─── 工具实现 ────────────────────────────────────────────────────────────────

function describeSession(s) {
  return {
    id: s.id,
    title: s.title || '',
    activity: s.activity,
    pending_interaction: s.pending_interaction,
    last_turn_outcome: s.last_turn_outcome,
    last_prompt: (s.last_prompt || '').slice(0, 200),
    workspace_root: s.workspace_root || s.cwd || '',
    archived: !!s.archived,
    updated_at: s.updated_at,
  };
}

// MCP stdio server 可能被宿主进程级复用（桌面版所有会话共用一个实例），
// 所以环境变量里的 session id 只能作「尽力而为」的标注，不能当真相。
function envSessionId() {
  return process.env.KIMI_CODE_SESSION_ID || null;
}

async function toolList(args) {
  const client = await getClient();
  const query = args?.query?.trim() || undefined;
  const pageSize = Math.min(Math.max(args?.limit || 50, 1), 200);
  const data = await client.listSessions({ query, pageSize });
  const likely = envSessionId();
  const items = data.items.map(describeSession);
  return {
    origin: client.origin,
    total: data.total,
    has_more: data.has_more,
    likely_self: likely,
    items: likely ? items.map((s) => ({ ...s, likely_self: s.id === likely })) : items,
  };
}

function flattenItems(items, { includeTools = false, maxToolChars = 200 } = {}) {
  const out = [];
  for (const it of items || []) {
    if (it.type === 'user_message') {
      out.push({ role: 'user', text: it.text || '' });
    } else if (it.type === 'assistant_message') {
      out.push({ role: 'assistant', text: it.text || '' });
    } else if (it.type === 'tool_call' && includeTools) {
      const input = JSON.stringify(it.input || {});
      out.push({
        role: 'tool_call',
        name: it.name,
        input: input.length > maxToolChars ? `${input.slice(0, maxToolChars)}…` : input,
      });
    } else if (it.type === 'tool_result' && includeTools) {
      const output = typeof it.output === 'string' ? it.output : JSON.stringify(it.output || '');
      out.push({
        role: 'tool_result',
        name: it.name,
        is_error: !!it.is_error,
        output: output.length > maxToolChars ? `${output.slice(0, maxToolChars)}…` : output,
      });
    }
  }
  return out;
}

async function toolRead(args) {
  const client = await getClient();
  const id = args?.session_id;
  if (!id) throw new Error('session_id 必填');
  const turns = Math.min(Math.max(args?.turns || 3, 1), 20);
  const includeTools = !!args?.include_tools;
  const data = await client.listTurns(id, { pageSize: turns });
  const list = (data.turns || []).sort((a, b) => (a.ordinal || 0) - (b.ordinal || 0));
  const result = list.map((t) => ({
    ordinal: t.ordinal,
    status: t.status,
    outcome: t.outcome,
    started_at: t.started_at,
    ended_at: t.ended_at,
    items: flattenItems(t.items, { includeTools }),
  }));
  let session;
  try {
    session = describeSession(await client.getSession(id));
  } catch {
    session = null;
  }
  return { session, turns: result, has_more: !!data.has_more };
}

function withSenderPrefix(text, from) {
  if (!from) return `[跨会话消息]\n\n${text}`;
  return `[跨会话消息 · 来自会话 ${from}；回复请用 kimi_visit_send 发到这个 id]\n\n${text}`;
}

async function toolSend(args) {
  const client = await getClient();
  const id = args?.session_id;
  const text = args?.text;
  if (!id) throw new Error('session_id 必填');
  if (!text || !text.trim()) throw new Error('text 必填');
  if (id === envSessionId()) throw new Error('session_id 不能是当前会话自己');
  const mode = args?.mode === 'queue' ? 'queue' : 'steer';
  const from = args?.from_session_id?.trim() || envSessionId();
  const payload = withSenderPrefix(text.trim(), from);

  let data;
  let steerTimedOut = false;
  if (mode === 'queue') {
    data = await client.sendPrompt(id, payload);
  } else {
    // steer 只对「正在跑的回合」有效；对方空闲时开新回合，避免报错。
    try {
      data = await client.steer(id, payload);
    } catch (err) {
      if (isTimeout(err)) {
        // 服务端把 steer 挂到下一个步边界才确认；超时不代表没收到。
        steerTimedOut = true;
        data = { prompt_id: null, status: 'running' };
      } else {
        const s = await client.getSession(id).catch(() => null);
        if (s && s.activity === 'idle') {
          data = await client.sendPrompt(id, payload);
        } else {
          throw err;
        }
      }
    }
  }
  const waitForReply = !!args?.wait_for_reply;
  let waited = null;
  if (waitForReply) {
    waited = await waitUntilIdle(client, id, args?.timeout_ms);
  }
  return {
    session_id: id,
    mode,
    from_session_id: from,
    prompt_id: data.prompt_id,
    status: steerTimedOut ? 'queued_unconfirmed' : data.status,
    ...(steerTimedOut
      ? { note: 'steer 已入队但服务端未在 8 秒内确认（对方正忙）；用 kimi_visit_wait 或 kimi_visit_read 确认。' }
      : {}),
    ...(waited ? { waited } : {}),
  };
}

function isTimeout(err) {
  return err?.name === 'TimeoutError' || err?.cause?.code === 'UND_ERR_CONNECT_TIMEOUT' || /abort|timeout/i.test(err?.message || '');
}

async function waitUntilIdle(client, id, timeoutMs) {
  const budget = Math.min(Math.max(timeoutMs || MAX_WAIT_MS, 0), MAX_WAIT_MS);
  const started = Date.now();
  const result = await client.wait(id, budget);
  const s = result.session || {};
  return {
    activity: s.activity,
    last_turn_outcome: s.last_turn_outcome,
    pending_interaction: s.pending_interaction,
    elapsed_ms: Date.now() - started,
  };
}

async function toolWait(args) {
  const client = await getClient();
  const id = args?.session_id;
  if (!id) throw new Error('session_id 必填');
  return { session_id: id, ...(await waitUntilIdle(client, id, args?.timeout_ms)) };
}

async function toolCancel(args) {
  const client = await getClient();
  const id = args?.session_id;
  if (!id) throw new Error('session_id 必填');
  await client.cancel(id);
  const s = await client.getSession(id).catch(() => null);
  return {
    session_id: id,
    activity: s?.activity ?? null,
    last_turn_outcome: s?.last_turn_outcome ?? null,
  };
}

// ─── MCP 工具定义 ────────────────────────────────────────────────────────────

const SESSION_ID_DESC = '目标会话 id（形如 session_xxxxxxxx-…），用 kimi_visit_list 查';
const TOOLS = [
  {
    name: 'kimi_visit_list',
    description:
      '列出本机 Kimi Code 的其他会话（id / 标题 / 是否正在跑 / 所属工作区），用于跨会话沟通时找对方。只读。可用 query 按标题或最后一条 prompt 模糊搜索。likely_self 是按环境变量推断的「当前会话」，宿主复用 MCP 进程时可能不准。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '按标题或最后一条 prompt 做大小写不敏感的子串匹配；也可传精确 session id' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: '最多返回多少条，默认 50' },
      },
    },
  },
  {
    name: 'kimi_visit_send',
    description:
      '给另一个 Kimi Code 会话发消息。默认插话（steer）：对方正在跑的回合会在下一个步边界收到这句话，不用等整轮跑完；对方空闲时直接开新回合。传 mode="queue" 则排队等对方当前回合结束再处理。wait_for_reply=true 会阻塞等对方回合结束（最长 60 秒）。消息会自动带上发送方会话 id 前缀，方便对方回话。',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: SESSION_ID_DESC },
        text: { type: 'string', description: '要发送的消息正文' },
        from_session_id: {
          type: 'string',
          description: '发送方（你自己）的会话 id。环境变量里有则可不填；拿不准时用 kimi_visit_list 看 likely_self。对方会看到这个 id 用于回话。',
        },
        mode: { type: 'string', enum: ['steer', 'queue'], description: 'steer（默认）插话；queue 排队' },
        wait_for_reply: { type: 'boolean', description: '发送后阻塞等对方回合结束' },
        timeout_ms: { type: 'integer', minimum: 0, maximum: 60_000, description: 'wait_for_reply 的最长等待毫秒数，默认 60000' },
      },
      required: ['session_id', 'text'],
    },
  },
  {
    name: 'kimi_visit_read',
    description:
      '读取另一个 Kimi Code 会话最近几轮的对话（用户消息与助手回复文本；include_tools=true 时附带工具调用摘要）。只读，不会打扰对方。',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: SESSION_ID_DESC },
        turns: { type: 'integer', minimum: 1, maximum: 20, description: '读最近几轮，默认 3' },
        include_tools: { type: 'boolean', description: '是否附带 tool_call / tool_result 摘要（截断到 200 字）' },
      },
      required: ['session_id'],
    },
  },
  {
    name: 'kimi_visit_wait',
    description:
      '等待另一个 Kimi Code 会话的当前回合结束（最长 60 秒），返回它之后的活动状态与回合结果。适合「发了消息等它做完」的场景。',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: SESSION_ID_DESC },
        timeout_ms: { type: 'integer', minimum: 0, maximum: 60_000, description: '最长等待毫秒数，默认 60000' },
      },
      required: ['session_id'],
    },
  },
  {
    name: 'kimi_visit_cancel',
    description: '取消另一个 Kimi Code 会话正在进行的回合。这是破坏性动作，只在明确需要打断对方时使用。',
    inputSchema: {
      type: 'object',
      properties: { session_id: { type: 'string', description: SESSION_ID_DESC } },
      required: ['session_id'],
    },
  },
];

const TOOL_IMPLS = {
  kimi_visit_list: toolList,
  kimi_visit_send: toolSend,
  kimi_visit_read: toolRead,
  kimi_visit_wait: toolWait,
  kimi_visit_cancel: toolCancel,
};

// ─── stdio JSON-RPC ───────────────────────────────────────────────────────────

function write(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function ok(id, result) {
  if (id === undefined || id === null) return;
  write({ jsonrpc: '2.0', id, result });
}

function fail(id, code, message, data) {
  if (id === undefined || id === null) return;
  write({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } });
}

function textResult(obj) {
  return { content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }], structuredContent: obj };
}

async function handle(msg) {
  const { id, method, params } = msg;
  try {
    switch (method) {
      case 'initialize':
        return ok(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        });
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return;
      case 'ping':
        return ok(id, {});
      case 'tools/list':
        return ok(id, { tools: TOOLS });
      case 'tools/call': {
        const impl = TOOL_IMPLS[params?.name];
        if (!impl) return fail(id, -32602, `未知工具：${params?.name}`);
        try {
          return ok(id, textResult(await impl(params.arguments || {})));
        } catch (err) {
          return ok(id, {
            content: [{ type: 'text', text: `错误：${err.message}` }],
            isError: true,
          });
        }
      }
      default:
        if (method?.startsWith('notifications/')) return;
        return fail(id, -32601, `未实现的方法：${method}`);
    }
  } catch (err) {
    return fail(id, -32603, err.message);
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  chain = chain.then(() => handle(msg));
});
rl.on('close', () => process.exit(0));
process.stderr.write(`[${SERVER_INFO.name}] ready\n`);
