#!/usr/bin/env python3
"""Thin CLI client for search2api.

Supports three capabilities:
  search2api.py search "question" [--provider auto|keenable|exa|jina|...]
  search2api.py fetch URL [--provider auto|keenable|tavily|jina|...]
  search2api.py serp "keyword" [--gl us] [--hl en] [--num 10] [--provider auto|serper|apify|serpapi|jina]

Reads SEARCH2API_URL, SEARCH2API_TOKEN, SEARCH2API_TIMEOUT from env or ~/.config/search2api.env
(legacy WEB_RESEARCH_HUB_* names and ~/.config/web-research-hub.env still work).
"""
import json
import os
import sys
import urllib.error
import urllib.request

ENV_FILES = [
    os.path.expanduser("~/.config/web-research-hub.env"),  # legacy
    os.path.expanduser("~/.config/search2api.env"),
]
KEYS = ("URL", "TOKEN", "TIMEOUT")


def load_cfg():
    raw = {}
    for env_file in ENV_FILES:
        if os.path.exists(env_file):
            with open(env_file, encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if line and not line.startswith("#") and "=" in line:
                        k, v = line.split("=", 1)
                        raw[k.strip()] = v.strip()
    raw.update({k: v for k, v in os.environ.items() if k.startswith(("SEARCH2API_", "WEB_RESEARCH_HUB_"))})
    cfg = {}
    for key in KEYS:
        value = raw.get(f"SEARCH2API_{key}", raw.get(f"WEB_RESEARCH_HUB_{key}"))
        if value is not None:
            cfg[key] = value
    return cfg


def call_hub(path, payload, timeout=None):
    cfg = load_cfg()
    base = cfg.get("URL", "http://127.0.0.1:6277").rstrip("/")
    token = cfg.get("TOKEN", "").strip()
    if timeout is None:
        try:
            timeout = max(5.0, float(cfg.get("TIMEOUT", "65")))
        except ValueError:
            timeout = 65.0
    # Explicit UA: Cloudflare Browser Integrity Check rejects the default Python-urllib UA (error 1010)
    headers = {"Content-Type": "application/json", "Accept": "application/json", "User-Agent": "search2api-client/0.1 (+https://github.com/sasharun/search2api)"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(
        f"{base}{path}",
        data=json.dumps(payload).encode("utf-8"),
        headers=headers,
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.load(resp)
    except urllib.error.HTTPError as e:
        body = e.read()[:300].decode("utf-8", "replace").strip()
        raise RuntimeError(f"HTTP {e.code} {body}") from None


def main(argv):
    if len(argv) < 3 or argv[1] not in ("search", "fetch", "serp"):
        print(__doc__, file=sys.stderr)
        return 1
    mode = argv[1]
    provider = "auto"
    gl = "us"
    hl = "en"
    num = 10
    raw = argv[2:]
    args = []
    i = 0
    while i < len(raw):
        if raw[i] == "--provider" and i + 1 < len(raw):
            provider = raw[i + 1]
            i += 2
        elif raw[i] == "--gl" and i + 1 < len(raw):
            gl = raw[i + 1]
            i += 2
        elif raw[i] == "--hl" and i + 1 < len(raw):
            hl = raw[i + 1]
            i += 2
        elif raw[i] == "--num" and i + 1 < len(raw):
            num = int(raw[i + 1])
            i += 2
        else:
            args.append(raw[i])
            i += 1
    try:
        if mode == "search":
            res = call_hub("/api/v1/search", {"query": " ".join(args), "provider": provider}, timeout=None)
        elif mode == "fetch":
            res = call_hub("/api/v1/fetch", {"url": args[0], "provider": provider}, timeout=None)
        else:
            res = call_hub("/api/v1/serp", {"query": " ".join(args), "gl": gl, "hl": hl, "num": num, "provider": provider}, timeout=190.0)
        if not res.get("ok"):
            raise RuntimeError(res.get("error") or "hub returned error")
        print(res["markdown"])
        return 0
    except Exception as e:
        print(f"search2api {mode} failed: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
