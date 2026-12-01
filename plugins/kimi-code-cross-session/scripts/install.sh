#!/usr/bin/env bash
# 把 kimi-cross-session MCP server 注册到 ~/.kimi-code/mcp.json（幂等）。
# 用绝对路径，不依赖插件安装方式；重复执行只会更新条目。
set -euo pipefail

PLUGIN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVER="$PLUGIN_DIR/server.mjs"
NAME="kimi-cross-session"

KIMI_HOME="${KIMI_CODE_HOME:-$HOME/.kimi-code}"
MCP_JSON="$KIMI_HOME/mcp.json"

[ -f "$SERVER" ] || { echo "找不到 $SERVER" >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "需要 node（>=20）在 PATH 里" >&2; exit 1; }
mkdir -p "$KIMI_HOME"
[ -f "$MCP_JSON" ] || echo '{"mcpServers":{}}' > "$MCP_JSON"

if [ -f "$MCP_JSON" ]; then cp "$MCP_JSON" "$MCP_JSON.bak-$(date +%Y%m%d-%H%M%S)"; fi

node - "$MCP_JSON" "$SERVER" "$NAME" <<'EOF'
const fs = require('node:fs');
const [file, server, name] = process.argv.slice(2);
const j = JSON.parse(fs.readFileSync(file, 'utf8'));
j.mcpServers = j.mcpServers || {};
j.mcpServers[name] = { type: 'stdio', command: 'node', args: [server] };
fs.writeFileSync(file, JSON.stringify(j, null, 2) + '\n');
console.log(`已注册 ${name} → node ${server}`);
console.log(`当前 mcp.json 里的 server：${Object.keys(j.mcpServers).join(', ')}`);
EOF

cat <<EOF

完成。注意：
- mcp.json 的改动只对**之后新建**的会话生效，已打开的会话不会热加载。
- 需要 Kimi Code Desktop 或 \`kimi web\` 在运行（server 通过本地 KAP REST API 找会话）。
- 验证：新开会话后执行 /mcp 看 kimi-cross-session 是否 connected；
  或手动跑 node "$PLUGIN_DIR/scripts/mcp-probe.mjs" kimi_visit_list '{}'
EOF
