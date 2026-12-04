#!/usr/bin/env python3
"""Kimi Code hook entry for session-sync.  Usage: kimi_hook.py <start|sync|origin|subagent|heartbeat|close>

Reads the hook event JSON from stdin and maps it onto sync.py. Strictly fail-open: any failure
is logged to stderr and returns a non-zero exit, and nothing is ever written to stdout as a
decision, so a broken sync can never block or alter the user's turn.

Event map (config.toml):
  SessionStart      → start      create the page
  TurnStarted       → origin      record who started the turn (user / subagent task / system trigger)
  Stop              → sync        rebuild the page from the transcript
  SubagentStop      → subagent    record a finished sub-agent (name fallback for the lineage table)
  SessionHeartbeat  → heartbeat   stamp liveness locally (no network: it fires every 60s)
  SessionEnd        → close       mark the page closed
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
HEARTBEAT_STALE_S = 180  # the host beats every 60s; 3 missed beats = assume the session is gone


def log(msg):
    try:
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        if LOG.exists() and LOG.stat().st_size > MAX_LOG_BYTES:
            LOG.write_text("")
        with LOG.open("a", encoding="utf-8") as f:
            f.write("%s %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg.rstrip()))
    except Exception:
        pass


def read_event():
    try:
        raw = sys.stdin.read()
        return json.loads(raw) if raw.strip() else {}
    except Exception:
        return {}


def sidecar_path(session_id):
    return STATE_DIR / "live" / ("%s.json" % session_id)


def write_sidecar(session_id, **patch):
    """Small local facts that later syncs fold into the page metadata."""
    try:
        p = sidecar_path(session_id)
        p.parent.mkdir(parents=True, exist_ok=True)
        data = {}
        if p.is_file():
            try:
                data = json.loads(p.read_text(encoding="utf-8"))
            except Exception:
                data = {}
        data.update(patch)
        tmp = p.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, p)
    except Exception as e:
        log("sidecar write failed for %s: %r" % (session_id, e))


def run_sync(action, session_id, cwd=""):
    cmd = [sys.executable, "-B", str(SYNC), action, "--tool", "kimi-code", "--session", session_id]
    if action == "start" and cwd:
        cmd += ["--cwd", cwd]
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=90)
    except subprocess.TimeoutExpired:
        log("timeout %s %s" % (action, session_id))
        return None
    except Exception as e:  # never propagate
        log("error launching sync for %s: %s" % (session_id, e))
        return None


def is_subagent_event(event):
    agent = event.get("agent")
    if isinstance(agent, dict) and (agent.get("parent_session_id") or agent.get("team_name") or agent.get("is_subagent")):
        return True
    return bool(event.get("agent_id")) and event.get("agent_id") != "main"


def main(argv):
    action = argv[1] if len(argv) > 1 else "sync"
    event = read_event()
    session_id = event.get("session_id") or os.environ.get("KIMI_CODE_SESSION_ID") or ""
    cwd = event.get("cwd") or os.environ.get("KIMI_CODE_WORKSPACE_ROOT") or ""
    event_name = event.get("hook_event_name") or action
    if not session_id:
        log("no session_id for %s; nothing to do (event=%s)" % (action, event_name))
        return 0

    # Heartbeat: local only. It fires every 60s and must never cost a Notion request.
    if action == "heartbeat":
        write_sidecar(session_id, heartbeatAt=int(time.time()))
        return 0

    # Sub-agents are not separate pages: they are summarised in the parent's lineage table.
    # SubagentStop carries the agent's name, which the spawn prompt does not always reveal.
    if action == "subagent":
        # SubagentStop carries `agent_name` (the agent type/role, e.g. "explore") and `response`,
        # but NOT the host's `agent-N` id, so it cannot be joined to the on-disk agent directory.
        # Keep it as its own ordered record; sync lines it up with the nearest sub-agent by time.
        agent_obj = event.get("agent") if isinstance(event.get("agent"), dict) else {}
        name = event.get("agent_name") or event.get("name") or agent_obj.get("name") or "unknown"
        response = event.get("response")
        write_sidecar(session_id, **{"subagent:%d" % int(time.time() * 1000): {
            "name": name, "endedAt": int(time.time()),
            "response": (response if isinstance(response, str) else json.dumps(response, ensure_ascii=False))[:400] if response else None}})
        log("subagent stop %s (%s) in %s" % (name, event_name, session_id))
        return 0

    if is_subagent_event(event):
        log("skip sub-agent event %s (%s)" % (session_id, event_name))
        return 0

    # TurnStarted: who started this turn decides how the session reads in the lineage.
    if action == "origin":
        origin_kind = event.get("origin_kind") or ("user" if event.get("source") == "user" else None)
        if origin_kind:
            write_sidecar(session_id, **{"origin:%d" % int(time.time() * 1000): {
                "kind": origin_kind, "name": event.get("origin_name"), "at": int(time.time())}})
        return 0

    proc = run_sync(action, session_id, cwd)
    if proc is None:
        return 1

    # Stop fires the instant the turn ends; the host persists the turn to its transcript API a
    # moment later. A first read of zero turns is a race, not "nothing to sync" — retry briefly.
    if action == "sync" and proc.returncode == 0 and '"reason": "no turns yet"' in (proc.stdout or ""):
        for attempt in range(3):
            time.sleep(1.5)
            proc = run_sync(action, session_id, cwd) or proc
            log("retry %d sync %s → %s" % (attempt + 1, session_id, (proc.stdout or "").strip().replace("\n", " ")[:160]))
            if '"reason": "no turns yet"' not in (proc.stdout or "") or proc.returncode != 0:
                break

    if proc.returncode == 0:
        log("ok %s %s %s" % (action, session_id, (proc.stdout or "").strip().replace("\n", " ")[:200]))
        return 0
    # 4 = secret-scan blocked. Surface it: the user should know a turn was NOT synced.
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
