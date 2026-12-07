#!/usr/bin/python3
"""Perform one fixed ephemeral check using the Hub account and its login shell."""
import json
import subprocess
import tempfile


def check():
    with tempfile.TemporaryDirectory() as directory:
        result = subprocess.run(
            ["/bin/bash", "-ic", 'exec "$@"', "hub-login-check", "/usr/local/bin/codex",
             "exec", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only",
             "-c", "project_doc_max_bytes=0", "--json",
             "Reply with OK. Do not use any tools."],
            cwd=directory, stdin=subprocess.DEVNULL, capture_output=True, timeout=90,
        )
    replied = completed = False
    for line in result.stdout.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if not isinstance(event, dict):
            continue
        item = event.get("item") or {}
        if event.get("type") == "item.completed" and item.get("type") == "agent_message":
            replied |= bool(item.get("text", "").strip())
        completed |= event.get("type") == "turn.completed"
    if result.returncode == 0 and replied and completed:
        return "ok"
    detail = (result.stderr + result.stdout).lower()
    if any(marker in detail for marker in (b"401 unauthorized", b"not logged in", b"refresh_token_expired")):
        return "login"
    return "failed"


if __name__ == "__main__":
    try:
        print(check())
    except subprocess.TimeoutExpired:
        print("timeout")
    except OSError:
        print("failed")
