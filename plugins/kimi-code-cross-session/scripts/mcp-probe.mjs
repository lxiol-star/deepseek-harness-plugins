#!/usr/bin/env node
// 开发自检：起一个 MCP server 子进程，按顺序发 JSON-RPC，打印每条工具调用的结构化结果。
// 用法：node scripts/mcp-probe.mjs <tool> '<json-args>' [more tool/args pairs...]
//       KIMI_SESSION_ID 环境变量会透传给 server。

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const server = join(here, '..', 'server.mjs');

const pairs = [];
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 2) {
  pairs.push({ name: argv[i], args: argv[i + 1] ? JSON.parse(argv[i + 1]) : {} });
}

const child = spawn(process.execPath, [server], {
  stdio: ['pipe', 'pipe', 'inherit'],
  env: process.env,
});

const pending = new Map();
let nextId = 1;
let buf = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  }
});

function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}
function notify(method, params) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
}

const init = await rpc('initialize', {
  protocolVersion: '2024-11-05',
  capabilities: {},
  clientInfo: { name: 'mcp-probe', version: '0' },
});
console.log(`[init] ${init.result.serverInfo.name}@${init.result.serverInfo.version} proto=${init.result.protocolVersion}`);
notify('notifications/initialized', {});

if (pairs.length === 0) {
  const list = await rpc('tools/list', {});
  console.log(`[tools/list] ${list.result.tools.map((t) => t.name).join(', ')}`);
}

for (const { name, args } of pairs) {
  const res = await rpc('tools/call', { name, arguments: args });
  if (res.error) {
    console.log(`\n[${name}] RPC ERROR ${res.error.code}: ${res.error.message}`);
    continue;
  }
  const r = res.result;
  if (r.isError) {
    console.log(`\n[${name}] TOOL ERROR: ${r.content[0].text}`);
    continue;
  }
  const data = r.structuredContent ?? JSON.parse(r.content[0].text);
  console.log(`\n[${name}] ` + JSON.stringify(args));
  console.log(JSON.stringify(data, null, 2));
}

child.stdin.end();
