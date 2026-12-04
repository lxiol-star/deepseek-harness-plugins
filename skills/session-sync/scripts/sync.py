#!/usr/bin/env python3
"""session-sync: 把 agent 会话实时同步到 Notion wiki-sessions，作为跨设备共享上下文库。

每个会话一个 Notion 页面（活文档）。会话开始时建页，每轮对话结束后把新增回合追加上去。
任何登录同一 Notion 的设备、任何 agent 工具都能读；也能把页面作为不可信上下文续接到新会话。

认证、脱敏、Notion 客户端全部复用 notion-session-resume 的 notion_session.py；
元数据块的标题保持 `## DSH session metadata`，所以现有的 resume / archive skill 仍然能读这些页面。

子命令：
  start   --tool kimi-code --session <id> [--title T] [--cwd DIR]
  sync    --tool kimi-code --session <id>       追加尚未同步的回合
  close   --tool kimi-code --session <id>
  list    [--tool T] [--state live|closed|all] [--limit N]
  show    --slug <tool>/<session>
  search  --query Q [--limit N]
  status  --tool kimi-code --session <id>       本地同步状态（只读）
"""

import argparse
import datetime
import json
import os
import pathlib
import platform
import re
import socket
import subprocess
import sys
import time
import urllib.request

# Auth, the secret scanner and the Notion client are reused from notion-session-resume rather
# than duplicated, so the two skills always agree on what is safe to upload.
_ns_scripts = os.environ.get("SESSION_SYNC_NOTION_SESSION") or str(
    pathlib.Path.home() / ".agents" / "skills" / "notion-session-resume" / "scripts")
sys.path.insert(0, _ns_scripts)
try:
    import notion_session as ns
except ImportError:
    sys.stderr.write(json.dumps({"error": (
        "cannot import notion_session.py from %s; it lives in the notion-session-resume skill "
        "(set SESSION_SYNC_NOTION_SESSION to its scripts/ dir if it is installed elsewhere)"
    ) % _ns_scripts}, ensure_ascii=False) + "\n")
    sys.exit(1)

SCHEMA = "dsh-notion-session/v2"
TOOLS = ("kimi-code", "dsh", "pi", "zcode")
SYNC_STATES = ("live", "closed", "handoff")
STATE_DIR = pathlib.Path(os.environ.get("SESSION_SYNC_HOME", str(pathlib.Path.home() / ".session-sync")))
TOOL_LABEL = {"kimi-code": "Kimi Code", "dsh": "DeepSeek Harness", "pi": "pi", "zcode": "ZCode"}


class SyncError(Exception):
    """An expected, concise failure. Never aborts the caller's turn (fail-open)."""


# ─── 环境信息（跨设备共享时说明「这份记录来自哪里」）──────────────────────────

def _scutil(name):
    try:
        out = subprocess.run(["scutil", "--get", name], capture_output=True, text=True, timeout=3)
        return out.stdout.strip() if out.returncode == 0 and out.stdout.strip() else None
    except Exception:
        return None


def device_info():
    host = socket.gethostname() or "unknown-host"
    return {
        "host": host,
        "device": _scutil("ComputerName") or _scutil("HostName") or host,
        "platform": "%s-%s" % (sys.platform, platform.machine()),
    }


def git_info(cwd):
    if not cwd or not os.path.isdir(cwd):
        return None
    def run(*args):
        try:
            out = subprocess.run(["git", "-C", cwd] + list(args), capture_output=True, text=True, timeout=5)
            return out.stdout.strip() if out.returncode == 0 else None
        except Exception:
            return None
    branch = run("rev-parse", "--abbrev-ref", "HEAD")
    remote = run("remote", "get-url", "origin")
    if not branch and not remote:
        return None
    return {"branch": branch, "remote": remote}


# ─── 本地同步状态（断点续传：记住已同步到第几轮）──────────────────────────────

def state_path(tool, session_id):
    safe = re.sub(r"[^A-Za-z0-9._-]", "_", session_id)
    return STATE_DIR / "state" / ("%s__%s.json" % (tool, safe))


def load_state(tool, session_id):
    path = state_path(tool, session_id)
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {}


def save_state(tool, session_id, state):
    path = state_path(tool, session_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)
    touch_index(state)


def index_path():
    return STATE_DIR / "index.json"


def load_index():
    try:
        return json.loads(index_path().read_text(encoding="utf-8"))
    except Exception:
        return {}


def touch_index(state):
    """Registry of the pages this skill wrote: slug → summary. list/search read it instead of
    scanning the database, because wiki-sessions also holds 1000+ historical archive pages."""
    meta = state.get("meta") or {}
    slug = meta.get("slug")
    if not slug:
        return
    try:
        idx = load_index()
        lin = meta.get("lineage") or {}
        idx[slug] = {
            "pageId": state.get("pageId"),
            "title": meta.get("title") or "",
            "tool": meta.get("sourceTool"),
            "device": (meta.get("device") or {}).get("device"),
            "host": meta.get("host"),
            "workspacePath": meta.get("workspacePath"),
            "project": pathlib.Path(meta.get("workspacePath") or "").name,
            "syncState": meta.get("syncState"),
            "lastTurn": (meta.get("sync") or {}).get("lastTurn"),
            "subagents": len(lin.get("subagents") or []),
            "mode": lin.get("mode"),
            "parent": (lin.get("parent") or {}).get("slug") if isinstance(lin.get("parent"), dict) else lin.get("parent"),
            "resumedFrom": meta.get("resumedFrom"),
            "updatedAt": meta.get("updatedAt"),
        }
        index_path().parent.mkdir(parents=True, exist_ok=True)
        tmp = index_path().with_suffix(".tmp")
        tmp.write_text(json.dumps(idx, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, index_path())
    except Exception:
        pass


# ─── 转录读取：各平台一个 reader，输出统一的 turn 列表 ──────────────────────
# 统一格式：[{"ordinal": n, "started_at": iso, "items": [{"role": "user|assistant|tool",
#            "text": str, "name": str?, "output": str?, "is_error": bool?}]}]

class KimiReader:
    """Kimi Code：本地 KAP REST API。连接发现与 kap.md §1 一致。"""

    def __init__(self, home):
        self.home = pathlib.Path(home)
        try:
            self.token = (self.home / "server.token").read_text(encoding="utf-8").strip()
        except Exception:
            raise SyncError("no server.token under %s; is Kimi Code running?" % self.home)

    def _origin(self):
        instances = []
        d = self.home / "server" / "instances"
        if not d.is_dir():
            raise SyncError("no server/instances under %s" % self.home)
        for f in d.glob("*.json"):
            try:
                j = json.loads(f.read_text(encoding="utf-8"))
            except Exception:
                continue
            if not (j.get("port") or 0) > 0:
                continue
            try:
                os.kill(int(j["pid"]), 0)
            except Exception:
                continue
            instances.append(j)
        instances.sort(key=lambda j: (0 if j.get("product") == "kimi-code-desktop" else 1, -(j.get("started_at") or 0)))
        for j in instances:
            host = j.get("host") or "127.0.0.1"
            if host in ("0.0.0.0", "::"):
                host = "127.0.0.1"
            origin = "http://%s:%s" % (host, j["port"])
            if self._alive(origin):
                return origin
        raise SyncError("no live Kimi Code server (desktop or `kimi web`)")

    def _alive(self, origin):
        # kap.md is Markdown, not JSON: only the status code matters here.
        req = urllib.request.Request(origin + "/api/v1/kap.md", headers={"Authorization": "Bearer " + self.token})
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                return resp.status == 200
        except Exception:
            return False

    def _get(self, origin, path, timeout=15):
        req = urllib.request.Request(origin + path, headers={"Authorization": "Bearer " + self.token})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))["data"]

    def read(self, session_id, before_ordinal=None, page_size=50, agent_id="main"):
        origin = self._origin()
        path = "/api/v1/sessions/%s/agents/%s/turns?page_size=%d" % (
            ns._quoted(session_id), ns._quoted(agent_id), page_size)
        if before_ordinal is not None:
            path += "&before_ordinal=%d" % before_ordinal
        data = self._get(origin, path)
        turns = []
        # A sub-agent that was spawned but never ran (failed immediately) comes back as
        # `data: null` rather than an empty turn list.
        for t in (data or {}).get("turns") or []:
            items = []
            for it in t.get("items") or []:
                kind = it.get("type")
                if kind == "user_message":
                    items.append({"role": "user", "text": it.get("text") or ""})
                elif kind == "assistant_message":
                    items.append({"role": "assistant", "text": it.get("text") or ""})
                elif kind == "tool_call":
                    # Kimi's turns API hangs the result on the call itself (output/status), there is no
                    # separate tool_result item.
                    out = it.get("output")
                    items.append({
                        "role": "tool", "name": it.get("name"), "input": it.get("input"),
                        "output": out if isinstance(out, str) else (json.dumps(out, ensure_ascii=False) if out is not None else ""),
                        "is_error": (it.get("status") == "error" or it.get("outcome") == "failed"),
                    })
            turns.append({"ordinal": t.get("ordinal"), "status": t.get("status"), "started_at": t.get("started_at"), "items": items})
        turns.sort(key=lambda t: t["ordinal"] or 0)
        return turns, bool((data or {}).get("has_more"))

    def session_meta(self, session_id):
        origin = self._origin()
        try:
            s = self._get(origin, "/api/v1/sessions/%s" % ns._quoted(session_id))
        except Exception:
            return {}
        return {"title": s.get("title") or "", "cwd": s.get("workspace_root") or s.get("cwd") or ""}


class PiReader:
    """pi: sessions are JSONL trees under ~/.pi/agent/sessions/<cwd-slug>/<ts>_<id>.jsonl.
    Entries link through parentId, so the live conversation is the path root → current leaf;
    entries on abandoned branches are not part of it."""

    def __init__(self, home):
        self.home = pathlib.Path(home)
        self._cache = {}

    def _find(self, session_id):
        if session_id in self._cache:
            return self._cache[session_id]
        hits = list((self.home / "sessions").glob("*/%s.jsonl" % session_id))
        hits += [p for p in (self.home / "sessions").glob("*/*.jsonl") if p.stem.endswith(session_id)]
        if not hits:
            raise SyncError("no pi session file for %s under %s" % (session_id, self.home))
        self._cache[session_id] = hits[0]
        return hits[0]

    def _entries(self, session_id):
        path = self._find(session_id)
        out = []
        with path.open(encoding="utf-8", errors="replace") as f:
            for line in f:
                try:
                    out.append(json.loads(line))
                except Exception:
                    continue
        return out

    @staticmethod
    def _text(content):
        if isinstance(content, str):
            return content
        if isinstance(content, list):
            return "\n".join(b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") == "text")
        return ""

    def _branch(self, entries):
        """Entries on the root → leaf path, in order (skips tool-call parts of the id chain)."""
        by_id = {e.get("id"): e for e in entries if e.get("id")}
        leaf = None
        for e in reversed(entries):
            if e.get("id") in by_id and not any(p.get("parentId") == e.get("id") for p in by_id.values()):
                leaf = e.get("id")
                break
        chain, guard = [], 0
        while leaf and leaf in by_id and guard < 200000:
            chain.append(by_id[leaf])
            leaf = by_id[leaf].get("parentId")
            guard += 1
        chain.reverse()
        return chain

    def read(self, session_id, before_ordinal=None, page_size=50, agent_id="main"):
        entries = self._branch(self._entries(session_id))
        turns, cur = [], None
        for e in entries:
            if e.get("type") != "message":
                continue
            m = e.get("message") or {}
            role = m.get("role")
            ts = e.get("timestamp")
            if role == "user":
                cur = {"ordinal": len(turns), "status": "ended", "started_at": ts, "items": []}
                turns.append(cur)
                cur["items"].append({"role": "user", "text": self._text(m.get("content"))})
            elif role == "assistant" and cur is not None:
                text = self._text(m.get("content"))
                item = {"role": "assistant", "text": text}
                cur["items"].append(item)
                for b in m.get("content") or []:
                    if isinstance(b, dict) and b.get("type") == "toolCall":
                        cur["items"].append({"role": "tool", "name": b.get("name"),
                                             "input": json.dumps(b.get("arguments") or {}, ensure_ascii=False), "output": "", "is_error": False})
            elif role == "toolResult" and cur is not None:
                out = m.get("content")
                out = out if isinstance(out, str) else self._text(out)
                # Attach the result to the most recent matching call so the page shows "call → result".
                target = None
                for it in reversed(cur["items"]):
                    if it["role"] == "tool" and not it.get("output") and it.get("_pending") is not False:
                        target = it
                        break
                if target is not None:
                    target["output"] = out
                    target["is_error"] = bool(m.get("isError"))
                    target["_pending"] = False
            elif role == "bashExecution" and cur is not None:
                cmd = m.get("command") or ""
                cur["items"].append({"role": "tool", "name": "bash", "input": cmd, "output": m.get("output") or "",
                                     "is_error": m.get("exitCode") not in (0, None)})
        return turns, False

    def session_meta(self, session_id):
        meta = {"title": "", "cwd": ""}
        try:
            for e in self._entries(session_id):
                if e.get("type") == "session":
                    meta["cwd"] = e.get("cwd") or ""
                if e.get("type") in ("session_info", "custom") and not meta["title"]:
                    n = (e.get("name") or e.get("title") or (e.get("data") or {}).get("name") or (e.get("data") or {}).get("title"))
                    if n:
                        meta["title"] = n
            if not meta["title"]:
                # No explicit name on file: fall back to the first user message.
                turns, _more = self.read(session_id)
                for t in turns:
                    for it in t["items"]:
                        if it["role"] == "user" and it.get("text", "").strip():
                            meta["title"] = it["text"].strip().split("\n")[0][:80]
                            break
                    if meta["title"]:
                        break
        except Exception:
            pass
        return meta


def _ms_iso(ms):
    """ZCode stores epoch milliseconds; the unified turn shape uses ISO-8601."""
    try:
        return datetime.datetime.fromtimestamp(int(ms) / 1000, datetime.timezone.utc).isoformat().replace("+00:00", "Z")
    except Exception:
        return None


class ZcodeReader:
    """ZCode: lineage, title, cwd and user inputs live in ~/.zcode/cli/db/db.sqlite;
    assistant replies live in ~/.zcode/cli/rollout/model-io-sess_<id>.jsonl. The rollout file is a
    full request dump (every line repeats the whole history; one file reached 1.8 GB), so it is
    streamed and only `turnId` + `response` are kept."""

    def __init__(self, home):
        self.home = pathlib.Path(home)
        self.db = self.home / "cli" / "db" / "db.sqlite"
        self.rollout = self.home / "cli" / "rollout"

    def _q(self, sql, params=()):
        import sqlite3
        con = sqlite3.connect("file:%s?mode=ro" % self.db, uri=True, timeout=5)
        try:
            cur = con.execute(sql, params)
            cols = [d[0] for d in cur.description] if cur.description else []
            return [dict(zip(cols, r)) for r in cur.fetchall()]
        finally:
            con.close()

    def _rollout_file(self, session_id):
        cands = sorted(self.rollout.glob("model-io-%s.jsonl" % session_id))
        if cands:
            return cands[0]
        return None

    def _replies(self, session_id):
        """turnId → ordered assistant text and tool calls.

        One user turn produces MANY model requests (each tool call is a round trip), and each
        response carries only a fragment: a title tweak, one paragraph, a tool call. The turn's
        real reply is all of its text fragments in order — the last response alone is usually
        just a tool call with no text at all.

        A rollout line is laid out as `completedAt … "request":{…huge…} "response":{…} turnId …`:
        the request (the whole conversation so far) dwarfs everything else, so each line is cut
        down to its tail before parsing instead of being decoded in full."""
        path = self._rollout_file(session_id)
        out = {}
        if not path:
            return out, {}
        with path.open("rb") as f:
            for raw in f:
                cut = raw.rfind(b'"response":')
                if cut < 0:
                    continue
                # The tail is `"response":{…},"sessionId":…,"turnId":…,"type":"model_io"}` — it
                # already ends with the object's own closing brace, so only the opening `{` is added.
                tail = raw[cut:].rstrip(b"\r\n")
                try:
                    j = json.loads(b"{" + tail)
                except ValueError:
                    continue
                r = j.get("response") or {}
                tid = j.get("turnId")
                if not tid or not isinstance(r, dict):
                    continue
                item = out.setdefault(tid, {"texts": [], "tools": []})
                text = (r.get("text") or "").strip()
                if text:
                    item["texts"].append(text)
                for c in r.get("toolCalls") or []:
                    item["tools"].append({"name": c.get("toolName") or c.get("name"),
                                          "input": json.dumps(c.get("args") or c.get("input") or {}, ensure_ascii=False)})
        for item in out.values():
            item["text"] = "\n\n".join(item.pop("texts"))
        return out, self._user_prompts(path)

    def _user_prompts(self, path):
        """turnId → the user text that started the turn.

        ZCode logs messages at `request.messages` — a sibling of `body`, whose own `messages`
        array is empty. The last user entry of a request is what triggered that model call,
        minus the `<system-reminder>` blocks the harness injects as separate user messages."""
        out = {}
        if not path:
            return out
        with path.open("rb") as f:
            for raw in f:
                cut = raw.find(b'"messages":[')
                if cut < 0:
                    continue
                try:
                    j = json.loads(raw)
                except ValueError:
                    continue
                tid = j.get("turnId") or ""
                msgs = (j.get("request") or {}).get("messages") or []
                text = ""
                for m in reversed(msgs):
                    if m.get("role") != "user":
                        continue
                    c = m.get("content")
                    body = c if isinstance(c, str) else "\n".join(b.get("text", "") for b in (c or []) if isinstance(b, dict))
                    body = re.sub(r"<system-reminder>.*?</system-reminder>", "", body, flags=re.S).strip()
                    if body:
                        text = body
                        break
                if tid and text and tid not in out:
                    out[tid] = text
        return out

    def read(self, session_id, before_ordinal=None, page_size=50, agent_id="main"):
        """Turns are built from `turn_usage` (the per-turn skeleton), with the user prompt and
        the reply read from the rollout log. `session_input` is only a fallback for the prompt:
        the interactive TUI writes it, but a one-shot `-p` run leaves it empty."""
        usage = self._q(
            "SELECT turn_id, user_message_id, status, started_at FROM turn_usage WHERE session_id=? ORDER BY started_at",
            (session_id,))
        if not usage:
            return [], False
        replies, prompts = self._replies(session_id)
        inputs = self._q(
            "SELECT id, payload, promoted_message_id FROM session_input WHERE session_id=? AND status IN (\'promoted\',\'admitted\') ORDER BY COALESCE(promoted_sequence, admitted_sequence)",
            (session_id,))
        queue_prompts = {}
        try:
            for row in inputs:
                text = json.loads(row["payload"]).get("text", "")
                key = row.get("promoted_message_id") or row["id"]
                queue_prompts[key] = text
        except Exception:
            queue_prompts = {}
        turns = []
        for i, u in enumerate(usage):
            tid = u.get("turn_id")
            reply = replies.get(tid) or {}
            text = prompts.get(tid) or queue_prompts.get(u.get("user_message_id")) or ""
            if not text:
                # Nothing names this turn's prompt; skip rather than publish a reply without its question.
                continue
            items = [{"role": "user", "text": text}]
            for t in reply.get("tools") or []:
                items.append({"role": "tool", "name": t["name"], "input": t["input"], "output": "", "is_error": False})
            if reply.get("text"):
                items.append({"role": "assistant", "text": reply["text"]})
            turns.append({"ordinal": len(turns), "status": {"completed": "ended", "running": "running"}.get(u.get("status"), "ended"),
                          "started_at": _ms_iso(u.get("started_at")), "items": items})
        return turns, False

    def session_meta(self, session_id):
        rows = self._q("SELECT title, directory, parent_id, time_created, time_updated FROM session WHERE id=?", (session_id,))
        if not rows:
            return {"title": "", "cwd": ""}
        r = rows[0]
        return {"title": r.get("title") or "", "cwd": r.get("directory") or "", "parent_id": r.get("parent_id"),
                "time_updated": r.get("time_updated")}

    def children(self, session_id):
        return self._q("SELECT id, title, time_created FROM session WHERE parent_id=? ORDER BY time_created", (session_id,))


class StdinReader:
    """For hosts whose transcript is only reachable from inside the host process (DSH). The
    host adapter renders turns into the unified shape and pipes them in; `push` stores them
    under ~/.session-sync/inbox/<tool>__<session>.json for sync.py to pick up."""

    def __init__(self, home):
        self.inbox = STATE_DIR / "inbox"

    def _load(self, session_id, tool):
        p = self.inbox / ("%s__%s.json" % (tool, session_id))
        try:
            return json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            return {}

    def read(self, session_id, before_ordinal=None, page_size=50, agent_id="main"):
        data = self._load(session_id, self.tool)
        turns = data.get("turns") or []
        return [dict(t) for t in turns], False

    def session_meta(self, session_id):
        data = self._load(session_id, self.tool)
        return {"title": data.get("title") or "", "cwd": data.get("cwd") or ""}


READERS = {
    "kimi-code": lambda: KimiReader(os.environ.get("KIMI_CODE_HOME", str(pathlib.Path.home() / ".kimi-code"))),
    "pi": lambda: PiReader(os.environ.get("PI_HOME", str(pathlib.Path.home() / ".pi" / "agent"))),
    # ZCode's Stop hook runs before the turn is persisted, so it pushes the turn itself; the
    # inbox therefore leads, and the sqlite+rollout reader covers manual syncs of old sessions.
    "zcode": lambda: _PreferInbox(ZcodeReader(os.environ.get("ZCODE_HOME", str(pathlib.Path.home() / ".zcode"))), "zcode"),
    # dsh is fed by the host plugin through `push --stdin`; the reader only reads the local inbox.
    "dsh": lambda: _tag(StdinReader(None), "dsh"),
}


class _PreferInbox:
    """Reads from the adapter inbox when it has turns, else falls back to the host reader."""

    def __init__(self, fallback, tool):
        self._fallback = fallback
        self._inbox = _tag(StdinReader(None), tool)

    def read(self, session_id, **kw):
        turns, more = self._inbox.read(session_id, **kw)
        if turns:
            return turns, more
        return self._fallback.read(session_id, **kw)

    def session_meta(self, session_id):
        meta = self._inbox.session_meta(session_id)
        if meta.get("title"):
            return meta
        merged = dict(self._fallback.session_meta(session_id))
        merged.update({k: v for k, v in meta.items() if v})
        return merged

    def __getattr__(self, name):
        return getattr(self._fallback, name)


def _tag(rd, tool):
    rd.tool = tool
    return rd


def reader_for(tool):
    if tool not in READERS:
        raise SyncError("no transcript reader for tool %r yet (have: %s)" % (tool, ", ".join(READERS)))
    return READERS[tool]()


# ─── Markdown 渲染 ───────────────────────────────────────────────────────────
# Notion 的 Markdown 端点读回时会转义 JSON 括号、把 URL 变链接，所以页面正文**不能**当作
# 同步状态的真相（lastTurn 只认本地状态文件）。正文里出现的任何「元数据块」标题也要中和，
# 否则对话内容可以伪造出一个假的末尾元数据，让旧 skill 解析到错误的东西。

METADATA_HEADING = "## DSH session metadata"

def _clip(text, n):
    text = text or ""
    return text if len(text) <= n else text[:n] + "…"


def neutralize(text):
    """Stop conversation text from carrying a real-looking metadata heading."""
    return re.sub(r"(^|\n)(\s*#{1,6}\s*DSH session metadata\b)", r"\1\2（正文引用，非元数据）", text, flags=re.I)


def render_turn(turn, ctx):
    tool_tag = ctx.get("toolLabel") or ctx.get("tool") or ""
    lines = ["### Turn %s · %s · %s · %s" % (turn["ordinal"], (turn.get("started_at") or "").replace("T", " ")[:16], tool_tag, ctx.get("device") or "")]
    for it in turn["items"]:
        role = it["role"]
        if role == "user":
            lines += ["**user**:", neutralize(it["text"].rstrip()), ""]
        elif role == "assistant":
            if it["text"].strip():
                lines += ["**assistant**:", neutralize(it["text"].rstrip()), ""]
        elif role == "tool":
            inp = it.get("input")
            inp_s = inp if isinstance(inp, str) else json.dumps(inp or {}, ensure_ascii=False)
            mark = " ❌" if it.get("is_error") else ""
            out = _clip((it.get("output") or "").replace("\n", " "), 160)
            line = "> tool `%s`%s: `%s`" % (it.get("name") or "?", mark, _clip(inp_s.replace("`", "'"), 200).replace("\n", " "))
            if out:
                line += " → %s" % out
            lines.append(neutralize(line))
    lines.append("")
    return "\n".join(lines)


def subagent_summary(rd, session_id, agent):
    """Fill in a sub-agent's start time, turn count, role and task from the host transcript API.
    The on-disk wire log is an internal event stream with no stable schema, so it is not parsed."""
    try:
        turns, _ = rd.read(session_id, agent_id=agent["id"], page_size=50)
    except Exception:
        return agent
    agent["turns"] = len(turns)
    if turns:
        agent["startedAt"] = turns[0].get("started_at")
        for it in turns[0].get("items") or []:
            if it.get("role") != "user":
                continue
            text = (it.get("text") or "").strip()
            # The first user message may be an environment block (<git-context>, <system-reminder>);
            # the real mission is the first line of actual prose.
            lines = [l for l in text.split("\n") if l.strip() and not l.strip().startswith("<")]
            if not lines:
                continue
            # Spawn prompts open with a role line (`You are "<name>", a tower reviewer agent…`);
            # the actual mission follows under a heading such as `# Your assignment`.
            m = re.search(r'You are\s+"([^"]{1,80})"', text) or re.search(r"You are\s+'([^']{1,80})'", text)
            if m:
                agent["name"] = m.group(1)
            assignment = re.search(r"(?im)^#+\s*(?:your\s+)?(?:assignment|mission|task|任务)\s*$([^\n]*(?:\n(?!#+\s)[^\n]*)*)", text)
            if assignment:
                body = assignment.group(1).strip()
            else:
                body = "\n".join(lines)
                if m:
                    body = body[len(m.group(0)):].lstrip(" ,，")
            first_para = re.split(r"\n\s*\n", body.strip())[0]
            agent["task"] = re.sub(r"\s+", " ", first_para)[:160]
            break
    return agent


def infer_mode(subagents):
    """Infer tower / swarm from spawn prompts when the session mode cannot be read directly."""
    text = " ".join((a.get("task") or "") + " " + (a.get("name") or "") for a in subagents).lower()
    for mode, words in (("tower", ("tower", "塔台")), ("swarm", ("swarm", "蜂群"))):
        if any(w in text for w in words):
            return mode
    return None


def load_sidecar(session_id):
    """Facts the hooks recorded locally: heartbeat, turn origins, finished sub-agents."""
    p = STATE_DIR / "live" / ("%s.json" % session_id)
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return {}


HEARTBEAT_STALE_S = 180  # the host beats every 60s; three missed beats mean the session is gone


def liveness(session_id):
    """'live' while heartbeats keep arriving, else 'closed'. SessionEnd does not fire for every
    teardown (kimi web unloads idle sessions silently), so absence of a heartbeat is the signal."""
    hb = load_sidecar(session_id).get("heartbeatAt")
    if hb and time.time() - float(hb) < HEARTBEAT_STALE_S:
        return "live"
    return "closed"
    return "closed"


def current_sync_state(session_id, meta):
    """'live' while the session is sending heartbeats. A session synced before the heartbeat
    hook existed (or by a manual `sync`) has no sidecar: keep whatever state it already had."""
    side = load_sidecar(session_id)
    if not side.get("heartbeatAt"):
        return meta.get("syncState") or "live"
    return liveness(session_id)


def refresh_lineage(meta, tool, session_id, rd):
    """Keep lineage fresh on every sync: mode inferred from spawn prompts, sub-agents from disk + API,
    turn origins and sub-agent names from the hook sidecar."""
    home = os.environ.get("KIMI_CODE_HOME", str(pathlib.Path.home() / ".kimi-code"))
    lin = dict(meta.get("lineage") or {})
    side = load_sidecar(session_id)
    origins = {k[7:]: v for k, v in side.items() if k.startswith("origin:")}
    if origins:
        merged = {o.get("at"): o for o in lin.get("origins") or []}
        for at, o in origins.items():
            merged[o.get("at") or int(at)] = o
        lin["origins"] = sorted(merged.values(), key=lambda o: o.get("at") or 0)[-200:]
    if tool == "kimi-code":
        # SubagentStop names the agent's type/role but carries no `agent-N` id; pair each event
        # with the on-disk agent whose start time is closest to (and not after) the event.
        stops = sorted((v for k, v in side.items() if k.startswith("subagent:") and isinstance(v, dict)),
                       key=lambda v: v.get("endedAt") or 0)
        known = {a.get("id"): a for a in lin.get("subagents") or []}
        fresh = []
        for a in discover_subagents(session_id, home):
            prev = known.get(a["id"]) or {}
            merged = {**a, **{k: v for k, v in prev.items() if k in ("name", "startedAt", "task", "turns", "role", "response")}}
            if "turns" not in merged or (merged.get("turns") and not merged.get("task")):
                # Only enrich agents we have not seen before: one API call each, and a tower
                # session can have hundreds of them. An agent with turns but no task was
                # enriched by an older extractor, so it is enriched again.
                merged = subagent_summary(rd, session_id, merged)
            fresh.append(merged)
        fresh.sort(key=lambda a: a.get("startedAt") or "")
        for stop in stops:
            started = None
            try:
                started = datetime.datetime.fromtimestamp(stop["endedAt"], datetime.timezone.utc).isoformat().replace("+00:00", "Z")
            except Exception:
                pass
            # The spawn prompt usually already names tower/swarm workers ("slowsql-reviewer-r2");
            # an event name like "explore" must not overwrite that richer name.
            candidates = [a for a in fresh if (a.get("startedAt") or "") <= (started or "")]
            if candidates:
                target = candidates[-1]
                target.setdefault("role", stop.get("name"))
                if not target.get("name"):
                    target["name"] = stop.get("name")
                if stop.get("response") and not target.get("response"):
                    target["response"] = stop.get("response")
        lin["subagents"] = fresh
        # The session profile has no read endpoint and tower/swarm flags are not persisted to
        # disk, so fall back to what the spawned agents say they are: their spawn prompts name
        # the mode ("a tower reviewer agent…", "a swarm member…"). This reflects what actually ran.
        if not lin.get("mode"):
            guessed = infer_mode(fresh)
            if guessed:
                lin["mode"] = guessed
                lin["modeSource"] = "subagent-prompts"
    meta["lineage"] = lin
    return lin


def _cell(v, n=120):
    return (str(v) if v else "—").replace("|", "\\|").replace("\n", " ")[:n]


def render_subagents(lin):
    subs = (lin or {}).get("subagents") or []
    if not subs:
        return ""
    mode = lin.get("mode")
    head = "## 子 agent（%d）%s" % (len(subs), "· %s 模式" % mode if mode else "")
    rows = [head, "", "| agent | 名字 / 角色 | 触发 | 回合 | 任务 |", "| --- | --- | --- | --- | --- |"]
    for a in subs:
        when = (a.get("startedAt") or "").replace("T", " ")[:16] or "—"
        who = _cell(a.get("name") or a.get("role"), 60)
        if a.get("role") and a.get("role") != a.get("name"):
            who = "%s（%s）" % (who, a["role"]) if who != "—" else a["role"]
        if not a.get("turns"):
            rows.append("| `%s` | %s | %s | 0 | 未启动（已派发但没有产生任何回合） |" % (a.get("id"), who, when))
            continue
        rows.append("| `%s` | %s | %s | %s | %s |" % (a.get("id"), who, when, a.get("turns"), _cell(a.get("task"))))
    rows.append("")
    return "\n".join(rows) + "\n"


def render_header(meta):
    lin = meta.get("lineage") or {}
    badge = ""
    if lin.get("mode"):
        badge += " · %s 模式" % lin["mode"]
    if lin.get("parent"):
        badge += " · 上级会话 `%s`" % lin["parent"]
    return "\n".join([
        "# [%s] %s · %s" % (meta["sourceTool"], meta.get("title") or "", meta["slug"]),
        "",
        "> 活文档：由 session-sync 自动维护。来源 `%s` / 设备 `%s` / 工作区 `%s`%s" % (
            meta["sourceTool"], meta.get("device", {}).get("device"), meta.get("workspacePath", ""), badge),
        "",
    ]) + render_subagents(lin) + "\n## 对话\n\n"


def metadata_block(meta):
    """Byte-identical to notion_session.with_metadata's suffix, so METADATA_RE always matches.
    `_metadata_json` alone is bare JSON: without the closing fence the block swallows everything
    after it. Must be preceded by a blank line (callers join with "" after a turn's trailing \\n)."""
    return "\n\n## DSH session metadata\n```json\n%s\n```\n" % ns._metadata_json(meta)


def build_body(header, rendered_turns, meta):
    return header + "\n".join(rendered_turns) + metadata_block(meta)


def base_metadata(tool, session_id, title, cwd):
    now = ns.utc_now()
    dev = device_info()
    return {
        "schema": SCHEMA,
        "slug": "%s/%s" % (tool, session_id),
        "state": "active",
        "syncState": "live",
        "sourceTool": tool,
        "sourceSessionId": session_id,
        "title": title or "",
        "workspacePath": cwd or "",
        "host": dev["host"],
        "device": dev,
        "agent": {"name": TOOL_LABEL.get(tool, tool), "version": None, "model": None},
        "workspaceGit": git_info(cwd),
        "createdAt": now,
        "updatedAt": now,
        "sync": {"lastTurn": 0, "turnsSeen": 0, "syncVersion": 0},
        # Lineage: how this session relates to other sessions and to the agents it spawned.
        #   mode   — operating mode of the main agent (tower / swarm / None for a plain session)
        #   origin — who started turns in this session (user / subagent task / system trigger)
        #   parent — when this session was itself spawned by another session
        #   subagents — agents running under this session (tower workers, swarm members, Explore…)
        "lineage": {"mode": None, "origins": [], "parent": None, "subagents": []},
        "resumedSessionId": None,
        "resumedFrom": None,
    }


def discover_subagents(session_id, home):
    """Sub-agents live under <session>/agents/agent-N; the directory names are the agent ids."""
    out = []
    try:
        for d in (pathlib.Path(home) / "sessions").glob("*/%s/agents" % session_id):
            for a in d.iterdir():
                if a.is_dir() and a.name != "main":
                    wire = a / "wire.jsonl"
                    out.append({
                        "id": a.name,
                        "name": None,
                        "startedAt": None,
                        "bytes": wire.stat().st_size if wire.is_file() else 0,
                        "_mtime": a.stat().st_mtime,
                    })
    except Exception:
        pass
    out.sort(key=lambda x: x.pop("_mtime"))
    return out


# ─── Notion 写入 ─────────────────────────────────────────────────────────────

def client():
    return ns.NotionClient(ns.obtain_token(os.environ.get("SESSION_SYNC_NTN", "ntn")))


def find_page(cl, slug):
    pages = ns.find_pages_by_slug(cl, slug)
    return pages[0] if pages else None


def properties_for(meta):
    props = {
        ns.TITLE_PROP: ns._title("[%s] %s" % (meta["sourceTool"], meta.get("title") or meta["slug"])),
        "slug": ns._rich_text(meta["slug"]),
        "host": ns._rich_text(meta.get("host") or ""),
        "tool": ns._rich_text(meta["sourceTool"]),
        "project": ns._rich_text(pathlib.Path(meta.get("workspacePath") or "").name or "无"),
    }
    if meta.get("state") == "archived":
        props["archived"] = ns._date(ns._today())
    return props


def gate(body, meta):
    """Scan the exact outbound body and every derived property; refuse on any hit."""
    ns._secret_gate(body, "sync body")
    for name in ("title", "slug", "workspacePath", "host"):
        ns._secret_gate(str(meta.get(name) or ""), "sync " + name)
    dev = meta.get("device") or {}
    for name in ("device", "host"):
        ns._secret_gate(str(dev.get(name) or ""), "sync device." + name)


def upsert(cl, meta, body):
    gate(body, meta)
    page = find_page(cl, meta["slug"])
    props = properties_for(meta)
    if not page:
        # Create with an empty body, then write through the markdown endpoint: the POST path's
        # `markdown` field comes back with escaped brackets and autolinks, which breaks the
        # trailing metadata block that the existing resume/archive skills parse.
        page = cl.call("POST", "/v1/pages", {"parent": {"database_id": cl.database_id}, "properties": props})
        ns.patch_markdown(cl, page["id"], body)
        return "created", page["id"]
    cl.call("PATCH", "/v1/pages/%s" % ns._quoted(page["id"]), {"properties": props})
    ns.patch_markdown(cl, page["id"], body)
    return "updated", page["id"]


# ─── 命令 ───────────────────────────────────────────────────────────────────

def _slug(tool, session_id):
    return "%s/%s" % (tool, session_id)


def _all_turns(tool, session_id):
    """Every turn of the session, rendered from the source of truth (the host transcript).

    The Notion page is a pure derivative of the transcript: we never parse history back out
    of it, because the Markdown endpoint round-trips with escaped brackets and autolinks.
    """
    rd = reader_for(tool)
    turns, has_more = rd.read(session_id)
    pages = 0
    while has_more and pages < 40:
        oldest = min(t["ordinal"] for t in turns)
        more, has_more = rd.read(session_id, before_ordinal=oldest)
        if not more:
            break
        turns.extend(more)
        pages += 1
    seen, uniq = set(), []
    for t in turns:
        if t["ordinal"] not in seen:
            seen.add(t["ordinal"])
            uniq.append(t)
    uniq.sort(key=lambda t: t["ordinal"])
    return uniq


def cmd_start(args):
    cl = client()
    slug = _slug(args.tool, args.session)
    rd = reader_for(args.tool)
    smeta = rd.session_meta(args.session)
    state = load_state(args.tool, args.session)
    meta = state.get("meta") or base_metadata(args.tool, args.session, args.title or smeta.get("title"), args.cwd or smeta.get("cwd"))
    meta["syncState"] = current_sync_state(args.session, meta)
    meta["updatedAt"] = ns.utc_now()
    body = build_body(render_header(meta), [], meta)
    action, page_id = upsert(cl, meta, body)
    state.update({"meta": meta, "pageId": page_id, "lastTurn": int(state.get("lastTurn") or 0)})
    save_state(args.tool, args.session, state)
    return {"action": action, "slug": slug, "pageId": page_id, "title": meta.get("title")}


def cmd_sync(args):
    cl = client()
    slug = _slug(args.tool, args.session)
    state = load_state(args.tool, args.session)
    meta = state.get("meta")
    if not meta:
        # Session started before this adapter existed: build the page now. `start` wants
        # --title/--cwd, which the sync/close/push entry points do not define, so default them
        # here instead of making every caller pass the full start namespace.
        cmd_start(argparse.Namespace(tool=args.tool, session=args.session,
                                     title=getattr(args, "title", None), cwd=getattr(args, "cwd", None)))
        state = load_state(args.tool, args.session)
        meta = state["meta"]
    # Local state is the only truth for progress; the page is rebuilt from the transcript.
    rd = reader_for(args.tool)
    turns = _all_turns(args.tool, args.session)
    lin_before = json.dumps(meta.get("lineage") or {}, sort_keys=True, ensure_ascii=False)
    # Lineage can change without a new main-agent turn (a worker gets spawned mid-turn), so it
    # is refreshed before the "nothing new" check rather than after it.
    lin = refresh_lineage(meta, args.tool, args.session, rd)
    lin_changed = json.dumps(lin, sort_keys=True, ensure_ascii=False) != lin_before
    if not turns:
        return {"action": "noop", "slug": slug, "reason": "no turns yet"}
    last = max(t["ordinal"] for t in turns)
    # Liveness can flip without a new turn (heartbeats stopped), so it belongs in the change check.
    new_state = current_sync_state(args.session, meta)
    state_changed = new_state != meta.get("syncState")
    # --force rewrites even when nothing changed: for template changes and manual repairs.
    if not getattr(args, "force", False) and last == int(state.get("lastTurn") or 0) and not lin_changed and not state_changed and int(state.get("meta", {}).get("sync", {}).get("syncVersion") or 0) > 0 and state.get("pageId"):
        return {"action": "noop", "slug": slug, "lastTurn": last}
    meta["syncState"] = new_state
    # SessionStart runs before the first user message, so the title is empty then; fill it in now.
    if not meta.get("title"):
        try:
            title = rd.session_meta(args.session).get("title") or ""
            if title:
                meta["title"] = title
        except Exception:
            pass
    ctx = {"tool": args.tool, "toolLabel": TOOL_LABEL.get(args.tool, args.tool), "device": meta.get("device", {}).get("device")}
    meta["sync"] = {"lastTurn": last, "turnsSeen": len(turns), "syncVersion": int(meta["sync"].get("syncVersion") or 0) + 1}
    meta["updatedAt"] = ns.utc_now()
    body = render_header(meta) + "".join(render_turn(t, ctx) for t in turns) + metadata_block(meta)
    action, page_id = upsert(cl, meta, body)
    state.update({"meta": meta, "pageId": page_id, "lastTurn": last})
    save_state(args.tool, args.session, state)
    return {"action": action, "slug": slug, "turns": len(turns), "lastTurn": last}


def cmd_close(args):
    cl = client()
    slug = _slug(args.tool, args.session)
    state = load_state(args.tool, args.session)
    if not state.get("meta"):
        return {"action": "noop", "slug": slug, "reason": "never started"}
    cmd_sync(args)
    state = load_state(args.tool, args.session)
    meta = state["meta"]
    meta["syncState"] = "closed"
    meta["updatedAt"] = ns.utc_now()
    ctx = {"tool": args.tool, "toolLabel": TOOL_LABEL.get(args.tool, args.tool), "device": meta.get("device", {}).get("device")}
    turns = _all_turns(args.tool, args.session)
    body = render_header(meta) + "".join(render_turn(t, ctx) for t in turns) + metadata_block(meta)
    action, page_id = upsert(cl, meta, body)
    state["meta"] = meta
    save_state(args.tool, args.session, state)
    return {"action": action, "slug": slug, "syncState": "closed"}


def _from_index():
    idx = load_index()
    items = []
    for slug, e in sorted(idx.items(), key=lambda kv: kv[1].get("updatedAt") or "", reverse=True):
        items.append({"slug": slug, "url": "https://www.notion.so/%s" % (e.get("pageId") or "").replace("-", ""), **e})
    return items


def cmd_list(args):
    # Default: this device's registry of synced pages (instant, no network). The registry is
    # per device — pages written by another device only show up with --remote, which queries
    # Notion by slug prefix (the historical archive uses `raw/sessions/…` / `dsh/session-…`,
    # never a single `<tool>/<sessionId>` segment, so the prefix does not match them).
    if not args.remote:
        items = _from_index()
        if args.tool:
            items = [i for i in items if i.get("tool") == args.tool]
        if args.mode:
            items = [i for i in items if i.get("mode") == args.mode]
        if args.state != "all":
            items = [i for i in items if (i.get("syncState") or "closed") == args.state]
        return {"source": "local-registry", "items": items[: args.limit], "note": None}
    cl = client()
    prefixes = [args.tool] if args.tool else list(TOOLS)
    results = []
    for tool in prefixes:
        cursor = None
        while True:
            payload = {"page_size": 100, "filter": {"and": [
                {"property": "tool", "rich_text": {"equals": tool}},
                {"property": "slug", "rich_text": {"starts_with": tool + "/"}},
            ]}}
            if cursor:
                payload["start_cursor"] = cursor
            resp = ns._data_source_query(cl, payload)
            results.extend(resp.get("results") or [])
            if not resp.get("has_more") or not resp.get("next_cursor"):
                break
            cursor = resp["next_cursor"]
    out = []
    for p in results[: args.limit]:
        md = ns.get_markdown(cl, p["id"])
        rec = ns.summarize_page(p, md)
        meta = ns.parse_metadata(md) or {}
        lin = meta.get("lineage") or {}
        if args.state != "all" and (meta.get("syncState") or "closed") != args.state:
            continue
        if args.mode and lin.get("mode") != args.mode:
            continue
        rec.update({
            "syncState": meta.get("syncState"), "device": (meta.get("device") or {}).get("device"),
            "lastTurn": (meta.get("sync") or {}).get("lastTurn"), "mode": lin.get("mode"),
            "subagents": len(lin.get("subagents") or []),
        })
        out.append(rec)
    return {"source": "notion", "items": out}


def cmd_show(args):
    cl = client()
    ns.validate_slug(args.slug)
    page = find_page(cl, args.slug)
    if not page:
        raise SyncError("no session page with slug %s" % args.slug)
    md = ns.get_markdown(cl, page["id"])
    if args.max_bytes and len(md.encode("utf-8")) > args.max_bytes:
        md = ns.truncate_utf8(md, args.max_bytes) + "\n\n…(truncated; use --max-bytes 0 for full)"
    return {"record": ns.summarize_page(page, md), "markdown": md, "truncated": bool(args.max_bytes) and "truncated" in md}


def cmd_search(args):
    # wiki-sessions holds 1000+ archive pages and the client is rate-limited (~0.35s/request,
    # plus one body fetch per page), so a database-wide body scan takes minutes. Notion's
    # /v1/search is no help either: it tokenises and weights titles, so a phrase that only
    # lives in a page body never comes back.
    # Default: exact substring scan over this device's registry (pages this skill wrote).
    # --all: also scan the remote pages of every synced tool (slow, capped by --max-scan).
    cl = client()
    needle = args.query.lower()
    if args.all:
        listing = cmd_list(argparse.Namespace(tool=args.tool, state="all", limit=args.max_scan, mode=None, remote=True))
        candidates = [(i["slug"], i.get("pageId")) for i in listing["items"]]
    else:
        candidates = [(slug, e.get("pageId")) for slug, e in load_index().items()
                      if not args.tool or e.get("tool") == args.tool]
        candidates.sort(key=lambda kv: (load_index()[kv[0]].get("updatedAt") or ""), reverse=True)
        candidates = candidates[: args.max_scan]
    scored = []
    for slug, page_id in candidates:
        if not page_id:
            continue
        md = ns.get_markdown(cl, page_id)
        body = ns.strip_metadata(md)
        low = body.lower()
        i = low.find(needle)
        if i < 0:
            continue
        meta = ns.parse_metadata(md) or {}
        rec = {"slug": slug, "pageId": page_id, "title": meta.get("title") or "", "tool": meta.get("sourceTool"),
               "device": (meta.get("device") or {}).get("device"), "syncState": meta.get("syncState"),
               "mode": (meta.get("lineage") or {}).get("mode"), "updatedAt": meta.get("updatedAt")}
        rec["snippet"] = body[max(0, i - 80): i + 200].replace("\n", " ")
        scored.append((low.count(needle), i, rec))
    # Most occurrences first, then earliest position in the page.
    scored.sort(key=lambda x: (-x[0], x[1]))
    return {"query": args.query, "scanned": len(candidates), "items": [rec for _, _, rec in scored[: args.limit]]}


def push_inbox(tool, payload):
    """Host adapters whose transcript is only readable from inside the host (DSH) pipe a
    rendered document here. It is stored verbatim and read back by StdinReader."""
    payload = payload or {}
    session_id = payload.get("sessionId") or ""
    if not session_id:
        raise SyncError("push payload needs sessionId")
    turns = payload.get("turns") or []
    for t in turns:
        for k in ("ordinal", "items"):
            if k not in t:
                raise SyncError("every turn needs %r" % k)
    inbox = STATE_DIR / "inbox"
    inbox.mkdir(parents=True, exist_ok=True)
    p = inbox / ("%s__%s.json" % (tool, session_id))
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps({
        "tool": tool, "sessionId": session_id,
        "title": payload.get("title") or "", "cwd": payload.get("cwd") or "",
        "parentSessionId": payload.get("parentSessionId"),
        "subagents": payload.get("subagents") or [],
        # Verbatim: adapters may attach their own keys (ZCode's turnId) that later pushes merge on.
        "turns": turns,
    }, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, p)
    return {"tool": tool, "sessionId": session_id, "turns": len(turns), "inbox": str(p)}


def cmd_push(args):
    """`push --stdin --tool dsh` → store, then behave exactly like `sync` for that tool."""
    raw = sys.stdin.read()
    try:
        payload = json.loads(raw) if raw.strip() else {}
    except ValueError as e:
        raise SyncError("push: stdin is not valid JSON (%s)" % e)
    if not payload.get("sessionId"):
        payload["sessionId"] = args.session
    if payload.get("turns") or not (STATE_DIR / "inbox" / ("%s__%s.json" % (args.tool, payload["sessionId"]))).exists():
        stored = push_inbox(args.tool, payload)
    else:
        # No turns in the body and an inbox already exists: keep it and only re-sync.
        stored = {"tool": args.tool, "sessionId": payload["sessionId"], "turns": -1,
                  "inbox": str(STATE_DIR / "inbox" / ("%s__%s.json" % (args.tool, payload["sessionId"])))}
    args.session = stored["sessionId"]
    return {"pushed": stored, "sync": cmd_sync(args)}


def cmd_status(args):
    return {"state": load_state(args.tool, args.session), "slug": _slug(args.tool, args.session)}


def main(argv):
    p = argparse.ArgumentParser(prog="session-sync")
    sub = p.add_subparsers(dest="cmd", required=True)
    def common(sp, need_session=True):
        sp.add_argument("--tool", required=True, choices=TOOLS)
        if need_session:
            sp.add_argument("--session", required=True)
    for name, fn, need in (("start", cmd_start, True), ("sync", cmd_sync, True), ("close", cmd_close, True), ("status", cmd_status, True)):
        sp = sub.add_parser(name)
        common(sp, need)
        if name == "start":
            sp.add_argument("--title")
            sp.add_argument("--cwd")
        if name == "sync":
            sp.add_argument("--force", action="store_true", help="即使没有新回合也重写页面")
        sp.set_defaults(fn=fn)
    sp = sub.add_parser("push", help="宿主适配器把渲染好的 turns 从 stdin 送入并同步（DSH 用）")
    sp.add_argument("--tool", required=True, choices=TOOLS)
    sp.add_argument("--session", help="stdin 为空对象时用它指定会话")
    # sync may fall through to start for a session it has never seen, which reads these.
    sp.add_argument("--title")
    sp.add_argument("--cwd")
    sp.add_argument("--force", action="store_true")
    sp.set_defaults(fn=cmd_push)
    sp = sub.add_parser("list")
    sp.add_argument("--tool", help="只看某个工具（kimi-code / dsh / pi / zcode）")
    sp.add_argument("--state", default="all", choices=("live", "closed", "all"))
    sp.add_argument("--mode", help="按运行模式过滤：tower / swarm")
    sp.add_argument("--limit", type=int, default=30)
    sp.add_argument("--remote", action="store_true", help="查 Notion（能看到别的设备写的页），而不是本机注册表")
    sp.set_defaults(fn=cmd_list)
    sp = sub.add_parser("show"); sp.add_argument("--slug", required=True); sp.add_argument("--max-bytes", type=int, default=24000); sp.set_defaults(fn=cmd_show)
    sp = sub.add_parser("search")
    sp.add_argument("--query", required=True)
    sp.add_argument("--limit", type=int, default=10)
    sp.add_argument("--tool", help="只扫某个工具的会话页（tool 属性精确匹配）")
    sp.add_argument("--all", action="store_true", help="连历史归档一起扫（1000+ 页，很慢，受 --max-scan 限制）")
    sp.add_argument("--max-scan", type=int, default=400, help="最多拉取多少页做正文匹配")
    sp.set_defaults(fn=cmd_search)
    args = p.parse_args(argv)
    try:
        print(json.dumps(args.fn(args), ensure_ascii=False, indent=2))
        return 0
    except ns.SecretFound as e:
        print(json.dumps({"error": "secret-scan-blocked", "detail": str(e)}, ensure_ascii=False), file=sys.stderr)
        return 4
    except (SyncError, ns.CliError) as e:
        print(json.dumps({"error": str(e)}, ensure_ascii=False), file=sys.stderr)
        return 1
    except Exception as e:  # never leak tokens in tracebacks
        print(json.dumps({"error": ns.sanitize_error(e)}, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
