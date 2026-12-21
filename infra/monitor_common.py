"""Shared utilities for iPredict Python monitors (cert, disk, synthetic)."""

import json
import os
import shutil
import subprocess
import sys
import urllib.request

LEVEL_RANK = {"ok": 0, "notice": 1, "warn": 2, "high": 3, "critical": 4}


def load_state(path, default=None):
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except (FileNotFoundError, json.JSONDecodeError):
        return {} if default is None else default()


def save_state(path, state):
    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    tmp = f"{path}.tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(state, fh, indent=2, sort_keys=True)
    os.replace(tmp, path)


def default_state_path(app_name):
    base = os.environ.get("XDG_STATE_HOME") or os.path.join(
        os.path.expanduser("~"), ".local", "state"
    )
    return os.path.join(base, app_name, "state.json")


def dispatch(
    text,
    level,
    cfg,
    dry_run,
    quiet=False,
    level_rank=None,
    email_env_var="MONITOR_EMAIL_TO",
):
    ranks = level_rank or LEVEL_RANK
    out = sys.stderr if quiet else sys.stdout
    print(text, file=out, flush=True)
    print("-" * 78, file=out, flush=True)
    if dry_run:
        print(f"(dry-run: {level} alert not sent)", file=out, flush=True)
        return
    webhook = cfg.get("webhook_url")
    if webhook:
        fmt = cfg.get("webhook_format", "slack")
        payload = {"content": text} if fmt == "discord" else {"text": text}
        if fmt == "generic":
            payload = {"level": level, "message": text}
        req = urllib.request.Request(
            webhook,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                print(f"webhook: HTTP {resp.status}", file=out, flush=True)
        except Exception as exc:  # noqa: BLE001
            print(f"webhook delivery FAILED: {exc}", file=sys.stderr, flush=True)
    email_to = cfg.get("email_to")
    if email_to and ranks.get(level, 0) >= ranks["high"]:
        subject = text.splitlines()[0][:120]
        if shutil.which("sendmail"):
            proc = subprocess.run(
                ["sendmail", "-t"],
                input=f"To: {email_to}\nSubject: {subject}\n\n{text}\n",
                text=True,
                capture_output=True,
                timeout=20,
            )
            print(f"email: sendmail rc={proc.returncode}", file=out, flush=True)
        elif shutil.which("mail"):
            proc = subprocess.run(
                ["mail", "-s", subject, email_to],
                input=text,
                text=True,
                capture_output=True,
                timeout=20,
            )
            print(f"email: mail rc={proc.returncode}", file=out, flush=True)
        else:
            print(
                f"email: no sendmail/mail binary found — configure one or drop {email_env_var}",
                file=sys.stderr,
                flush=True,
            )


def ping_heartbeat(url, timeout):
    if not url:
        return
    try:
        req = urllib.request.Request(url, method="GET")
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            print(f"heartbeat: HTTP {resp.status}", file=sys.stderr, flush=True)
    except Exception as exc:  # noqa: BLE001
        print(f"heartbeat failed: {exc}", file=sys.stderr, flush=True)


def read_env_config(prefix, extra=None):
    cfg = {
        "webhook_url": os.environ.get(f"{prefix}_WEBHOOK_URL", "").strip(),
        "webhook_format": os.environ.get(f"{prefix}_WEBHOOK_FORMAT", "slack").strip(),
        "email_to": os.environ.get(f"{prefix}_EMAIL_TO", "").strip(),
        "heartbeat_url": os.environ.get(f"{prefix}_HEARTBEAT_URL", "").strip(),
    }
    if extra:
        for key, (env_var, default) in extra.items():
            val = os.environ.get(env_var, "").strip()
            cfg[key] = val or default
    return cfg
