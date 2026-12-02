#!/usr/bin/env bash
# 安装 kimi-cross-session：
#   1) 注册 MCP server 到 ~/.kimi-code/mcp.json（幂等，自动备份）
#   2) 把 skill kimi-new-project 装到 ~/.kimi-code/skills/（提供 /skill:kimi-new-project 主动触发）
# 走 mcp.json 而不是 /plugins install，是为了改源码后重启会话即生效，不用重装插件。
set -euo pipefail

PLUGIN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVER="$PLUGIN_DIR/server.mjs"
SKILL_SRC="$PLUGIN_DIR/skills/kimi-new-project"
NAME="kimi-cross-session"

KIMI_HOME="${KIMI_CODE_HOME:-$HOME/.kimi-code}"
MCP_JSON="$KIMI_HOME/mcp.json"
SKILLS_DIR="$KIMI_HOME/skills"

[ -f "$SERVER" ] || { echo "找不到 $SERVER" >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "需要 node（>=20）在 PATH 里" >&2; exit 1; }
mkdir -p "$KIMI_HOME" "$SKILLS_DIR"
[ -f "$MCP_JSON" ] || echo '{"mcpServers":{}}' > "$MCP_JSON"

if [ -f "$MCP_JSON" ]; then cp "$MCP_JSON" "$MCP_JSON.bak-$(date +%Y%m%d-%H%M%S)"; fi

node - "$MCP_JSON" "$SERVER" "$NAME" <<'EOF'
const fs = require('node:fs');
const [file, server, name] = process.argv.slice(2);
const j = JSON.parse(fs.readFileSync(file, 'utf8'));
j.mcpServers = j.mcpServers || {};
j.mcpServers[name] = { type: 'stdio', command: 'node', args: [server] };
fs.writeFileSync(file, JSON.stringify(j, null, 2) + '\n');
console.log(`[mcp]    已注册 ${name} → node ${server}`);
console.log(`[mcp]    当前 mcp.json 里的 server：${Object.keys(j.mcpServers).join(', ')}`);
EOF

# skill：用符号链接指向源目录，改 SKILL.md 不用重装
SKILL_DST="$SKILLS_DIR/kimi-new-project"
if [ -L "$SKILL_DST" ] || [ -f "$SKILL_DST/SKILL.md" ]; then
  rm -rf "$SKILL_DST"
fi
ln -s "$SKILL_SRC" "$SKILL_DST"
echo "[skill]  已安装 /skill:kimi-new-project → $SKILL_DST (→ $SKILL_SRC)"

cat <<EOF

完成。注意：
- mcp.json 的改动只对**之后新建**的会话生效；已打开的会话不会热加载。
- 需要 Kimi Code Desktop 或 \`kimi web\` 在运行（server 通过本地 KAP REST API 找会话）。
- 验证：新开会话后执行 /mcp 看 kimi-cross-session 是否 connected；
  主动触发：/skill:kimi-new-project <项目名> [tower|swarm] [初始任务]
  或直接说「开个新项目 xxx 用 tower 跑 yyy」。
  手动自检：node "$PLUGIN_DIR/scripts/mcp-probe.mjs" kimi_visit_list '{}'
EOF
