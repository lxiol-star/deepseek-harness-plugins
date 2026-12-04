#!/usr/bin/env python3
"""ZCode hook entry for session-sync.  Usage: zcode_hook.py start|sync

ZCode fires its `Stop` hook BEFORE the turn is written to sqlite / the rollout log, so reading
the transcript back from disk inside the hook always sees "no turns yet". The hook payload
itself, however, already carries everything the page needs for this turn (the user prompt is
not in it, so it is read from the previous `UserPromptSubmit`). The hook therefore appends the
turn to a local inbox and pushes the accumulated turns through `sync.py push --stdin`.

Strictly fail-open: nothing is ever written to stdout as a decision, and no failure can
reach the ZCode turn.
"""

import json
import os
import pathlib
import subprocess
import sys
import time

HERE = pathlib.Path(__file__).resolve().parent
SYNC = HERE / "sync.py"
STATE_DIR = pathlib.Path(os.environ.get("SESSION_SYNC_HOME", str(pathlib.Path.home() / ".session-sync")))
LOG = STATE_DIR / "hook.log"
MAX_LOG_BYTES = 200_000
INBOX = STATE_DIR / "inbox"
SESSION_KEYS = ("session_id", "sessionId", "session", "conversation_id", "conversationId", "thread_id", "threadId")


def log(msg):
    try:
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        if LOG.exists() and LOG.stat().st_size > MAX_LOG_BYTES:
            LOG.write_text("")
        with LOG.open("a", encoding="utf-8") as f:
            f.write("%s [zcode] %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg.rstrip()))
    except Exception:
        pass


def read_event():
    try:
        raw = sys.stdin.read()
        return json.loads(raw) if raw.strip() else {}
    except Exception:
        return {}


def find_session(event):
    for key in SESSION_KEYS:
        value = event.get(key)
        if isinstance(value, str) and value:
            return value
    return os.environ.get("ZCODE_SESSION_ID") or ""


def prompt_store(session_id):
    return STATE_DIR / "zcode-prompts" / ("%s.json" % session_id)


def remember_prompt(session_id, text, cwd):
    """UserPromptSubmit fires before the turn exists; keep the prompt for the Stop that follows."""
    try:
        p = prompt_store(session_id)
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_suffix(".tmp")
        tmp.write_text(json.dumps({"text": text, "cwd": cwd or "", "at": int(time.time() * 1000)}, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, p)
    except Exception as e:
        log("prompt store failed: %r" % (e,))


def take_prompt(session_id):
    try:
        return json.loads(prompt_store(session_id).read_text(encoding="utf-8"))
    except Exception:
        return {}


def inbox_path(session_id):
    # Same inbox the DSH adapter uses, so StdinReader finds it for `tool=zcode` too.
    return INBOX / ("zcode__%s.json" % session_id)


def load_inbox(session_id):
    try:
        return json.loads(inbox_path(session_id).read_text(encoding="utf-8"))
    except Exception:
        return {"title": "", "cwd": "", "turns": []}


def append_turn(session_id, event, prompt):
    """Add this turn's record to the inbox, keyed by turnId so a retried Stop cannot duplicate it."""
    data = load_inbox(session_id)
    turns = data.get("turns") or []
    turn_id = event.get("turnId") or event.get("turn_id") or str(int(time.time() * 1000))
    if any(t.get("turnId") == turn_id for t in turns):
        return data, False
    text = (prompt.get("text") or "").strip()
    if not text:
        return data, False
    cwd = event.get("cwd") or prompt.get("cwd") or data.get("cwd") or ""
    ts = event.get("timestamp")
    started = None
    if isinstance(ts, (int, float)):
        started = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts / 1000 if ts > 1e11 else ts))
    elif isinstance(ts, str):
        started = ts
    reply = event.get("responseText") or event.get("last_assistant_message") or ""
    item = {"ordinal": len(turns), "turnId": turn_id, "status": "ended",
            "started_at": started or prompt.get("at") and time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(prompt["at"] / 1000)),
            "items": [{"role": "user", "text": text}]}
    # The payload counts tool calls but does not itemise them; one summary line keeps the page honest.
    count = event.get("toolCallCount")
    if isinstance(count, int) and count > 0:
        item["items"].append({"role": "tool", "name": "工具调用 ×%d" % count, "input": "", "output": "", "is_error": False})
    if reply.strip():
        item["items"].append({"role": "assistant", "text": reply.strip()})
    turns.append(item)
    data.update({"tool": "zcode", "sessionId": session_id, "cwd": cwd,
                 "title": data.get("title") or text.split("\n")[0][:120], "turns": turns})
    return data, True


def main(argv):
    action = argv[1] if len(argv) > 1 else "sync"
    event = read_event()
    session_id = find_session(event)
    if not session_id:
        log("no session id in %s event; nothing to do" % action)
        return 0

    if action == "prompt":
        remember_prompt(session_id, event.get("prompt") or event.get("text") or "", event.get("cwd"))
        return 0

    if action == "sync":
        prompt = take_prompt(session_id)
        data, added = append_turn(session_id, event, prompt)
        if not added and data.get("turns"):
            log("sync %s: turn already recorded; nothing new" % session_id)
            return 0
        if not data.get("turns"):
            log("sync %s: no prompt known for this turn; NOT synced" % session_id)
            return 0
        payload = json.dumps({k: v for k, v in data.items() if k not in ("tool", "sessionId")}, ensure_ascii=False)
        cmd = [sys.executable, "-B", str(SYNC), "push", "--tool", "zcode", "--session", session_id]
    else:
        # start: create the page for the session; cwd comes from the event.
        payload = ""
        cmd = [sys.executable, "-B", str(SYNC), "start", "--tool", "zcode", "--session", session_id]
        if event.get("cwd"):
            cmd += ["--cwd", event["cwd"]]

    try:
        proc = subprocess.run(cmd, input=payload, capture_output=True, text=True, timeout=120)
    except subprocess.TimeoutExpired:
        log("timeout %s %s" % (action, session_id))
        return 1
    except Exception as e:  # never propagate
        log("error launching sync for %s: %s" % (session_id, e))
        return 1

    if proc.returncode == 0:
        log("ok %s %s %s" % (action, session_id, (proc.stdout or "").strip().replace("\n", " ")[:200]))
        return 0
    log("FAIL(%d) %s %s :: %s" % (proc.returncode, action, session_id, (proc.stderr or "").strip()[:300]))
    if proc.returncode == 4:
        sys.stderr.write("session-sync: 未同步，本轮内容命中凭据扫描；详见 %s\n" % LOG)
    return proc.returncode


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv))
    except Exception as e:  # last-resort: fail-open
        log("hook crashed: %r" % (e,))
        sys.exit(1)
