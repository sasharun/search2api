#!/usr/bin/env python3
"""Thin CLI client for search2api.

Supports seven capabilities plus residential proxy leases:
  search2api.py search "question" [--provider auto|keenable|exa|jina|...]
  search2api.py fetch URL [--provider auto|keenable|tavily|jina|...]
  search2api.py serp "keyword" [--gl us] [--hl en] [--num 10] [--provider auto|serper|apify|serpapi|jina|searlo]
  search2api.py maps "coffee" [--ll @37.3382,-121.8863,13z | --location "San Jose, CA"] [--gl us] [--hl en] [--num 20] [--provider auto|searlo|serper]
  search2api.py ai "prompt" [--platform chatgpt|copilot|gemini] [--gl us] [--hl en] [--provider auto|searlo]   (15-60 s)
  search2api.py email someone@example.com [more@example.com ...] [--provider auto|searlo]   (max 25)
  search2api.py browse URL [--format markdown|html|cleaned_html|readability|links|screenshot|pdf] [--max-chars 20000]
                [--delay MS] [--screenshot] [--pdf] [--full-page] [--links] [--proxy-url URL] [--region us-east] [--json] [--provider auto|steel]
  search2api.py proxy lease [--country us|de|any] [--rotating] [--minutes 30] [--socks5] [--target URL] [--json]   (all optional; advanced: --type T --pool ID --vendor V --no-check)
  search2api.py proxy report LEASE_ID ok|bad [--reason captcha] [--target URL]
  search2api.py proxy release LEASE_ID
  search2api.py proxy leases [--active]
  search2api.py proxy stats [--by pool|vendor|country] [--since 2026-12-19T00:00:00Z]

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


def call_hub(path, payload, timeout=None, method=None):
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
        data=json.dumps(payload).encode("utf-8") if payload is not None else None,
        headers=headers,
        method=method or ("POST" if payload is not None else "GET"),
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.load(resp)
    except urllib.error.HTTPError as e:
        body = e.read()[:300].decode("utf-8", "replace").strip()
        raise RuntimeError(f"HTTP {e.code} {body}") from None


def format_email(r):
    flags = [f for f, on in (("disposable", r.get("disposable")), ("role", r.get("roleAccount")), ("catch-all", r.get("catchAll")), ("no-mx", r.get("mxFound") is False)) if on]
    score = f" score={r['score']}" if r.get("score") is not None else ""
    extra = f" [{', '.join(flags)}]" if flags else ""
    reason = f" — {r['reason']}" if r.get("reason") else ""
    prov = f" ({r['provider']})" if r.get("provider") else ""
    return f"{r.get('email')}: {r.get('status')}{score}{extra}{prov}{reason} via {r.get('engine')}"


def proxy_cmd(args):
    """proxy lease/report/release/leases/stats — residential proxy leases through the search2api relay."""
    if not args:
        print(__doc__, file=sys.stderr)
        return 1
    sub, rest = args[0], args[1:]
    opts, pos, i = {}, [], 0
    while i < len(rest):
        a = rest[i]
        if a in ("--country", "--type", "--minutes", "--target", "--pool", "--vendor", "--reason", "--by", "--since") and i + 1 < len(rest):
            opts[a[2:]] = rest[i + 1]
            i += 2
        elif a.startswith("--"):
            opts[a[2:]] = True
            i += 1
        else:
            pos.append(a)
            i += 1
    as_json = bool(opts.get("json"))
    if sub == "lease":
        # Minimal body: the server defaults everything (US, sticky 30 min, pools in priority order).
        payload = {}
        if opts.get("rotating"):
            payload["sticky"] = False
        if opts.get("socks5"):
            payload["protocol"] = "socks5"
        for k in ("country", "type", "target", "pool", "vendor"):
            if k in opts:
                payload[k] = opts[k]
        if "minutes" in opts:
            payload["minutes"] = int(opts["minutes"])
        if opts.get("no-check"):
            payload["check"] = False
        try:
            res = call_hub("/api/v1/proxy/lease", payload, timeout=120.0)
        except RuntimeError as e:
            print(f"search2api proxy lease failed: {e}", file=sys.stderr)
            return 1
        if as_json:
            print(json.dumps(res, ensure_ascii=False, indent=2))
            return 0
        print(res["proxyUrl"])
        print(f"# lease {res['leaseId']} sticky={res['sticky']} expires {res['expiresAt']}", file=sys.stderr)
        if res.get("stickyNote"):
            print(f"# note: {res['stickyNote']}", file=sys.stderr)
        print(f"# exit {res.get('exitIp')} {res.get('country') or ''} {res.get('city') or ''} — {res.get('isp') or ''}", file=sys.stderr)
        if res.get("quotaWarning"):
            print(f"# warning: {res['quotaWarning']}", file=sys.stderr)
        return 0
    try:
        if sub == "report" and len(pos) >= 2:
            payload = {"ok": pos[1].lower() in ("ok", "good", "true", "1")}
            for k in ("reason", "target"):
                if k in opts:
                    payload[k] = opts[k]
            res = call_hub(f"/api/v1/proxy/lease/{pos[0]}/report", payload)
        elif sub == "release" and pos:
            res = call_hub(f"/api/v1/proxy/lease/{pos[0]}", None, method="DELETE")
        elif sub == "leases":
            res = call_hub("/api/v1/proxy/leases" + ("?active=1" if opts.get("active") else ""), None)
        elif sub == "stats":
            q = f"?by={opts.get('by', 'pool')}" + (f"&since={opts['since']}" if "since" in opts else "")
            res = call_hub("/api/v1/proxy/stats" + q, None)
        else:
            print(__doc__, file=sys.stderr)
            return 1
    except RuntimeError as e:
        print(f"search2api proxy {sub} failed: {e}", file=sys.stderr)
        return 1
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


def main(argv):
    if len(argv) >= 2 and argv[1] == "proxy":
        return proxy_cmd(argv[2:])
    if len(argv) < 3 or argv[1] not in ("search", "fetch", "serp", "maps", "ai", "email", "browse"):
        print(__doc__, file=sys.stderr)
        return 1
    mode = argv[1]
    provider = "auto"
    gl = "us"
    hl = "en"
    num = None
    platform = "chatgpt"
    ll = None
    location = None
    browse = {}
    as_json = False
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
        elif raw[i] == "--platform" and i + 1 < len(raw):
            platform = raw[i + 1]
            i += 2
        elif raw[i] == "--ll" and i + 1 < len(raw):
            ll = raw[i + 1]
            i += 2
        elif raw[i] == "--location" and i + 1 < len(raw):
            location = raw[i + 1]
            i += 2
        elif raw[i] in ("--format", "--region", "--proxy-url") and i + 1 < len(raw):
            browse[{"--format": "format", "--region": "region", "--proxy-url": "proxyUrl"}[raw[i]]] = raw[i + 1]
            i += 2
        elif raw[i] in ("--max-chars", "--delay", "--timeout") and i + 1 < len(raw):
            browse[{"--max-chars": "maxChars", "--delay": "delay", "--timeout": "timeout"}[raw[i]]] = int(raw[i + 1])
            i += 2
        elif raw[i] in ("--screenshot", "--pdf", "--full-page", "--links", "--use-proxy"):
            browse[{"--screenshot": "screenshot", "--pdf": "pdf", "--full-page": "fullPage", "--links": "includeLinks", "--use-proxy": "useProxy"}[raw[i]]] = True
            i += 1
        elif raw[i] == "--json":
            as_json = True
            i += 1
        else:
            args.append(raw[i])
            i += 1
    try:
        if mode == "search":
            res = call_hub("/api/v1/search", {"query": " ".join(args), "provider": provider}, timeout=None)
        elif mode == "fetch":
            res = call_hub("/api/v1/fetch", {"url": args[0], "provider": provider}, timeout=None)
        elif mode == "serp":
            res = call_hub("/api/v1/serp", {"query": " ".join(args), "gl": gl, "hl": hl, "num": num or 10, "provider": provider}, timeout=190.0)
        elif mode == "maps":
            payload = {"query": " ".join(args), "gl": gl, "hl": hl, "provider": provider}
            if ll:
                payload["ll"] = ll
            if location:
                payload["location"] = location
            if num:
                payload["num"] = num
            res = call_hub("/api/v1/maps", payload, timeout=None)
        elif mode == "browse":
            res = call_hub("/api/v1/browse", {"url": args[0], "provider": provider, **browse}, timeout=150.0)
            if not res.get("ok"):
                raise RuntimeError(res.get("error") or "hub returned error")
            if as_json:
                print(json.dumps(res, ensure_ascii=False, indent=2))
                return 0
            head = f"{res.get('title') or ''} — {res.get('finalUrl') or res.get('url')} [HTTP {res.get('statusCode')}] via {res.get('engine')}"
            notes = []
            if res.get("truncated"):
                notes.append(f"truncated to {res.get('contentChars')} of {res.get('totalChars')} chars")
            if res.get("blocked"):
                notes.append(f"BLOCKED: {res.get('blockedReason')}")
            for k in ("screenshotUrl", "pdfUrl"):
                if res.get(k):
                    notes.append(f"{k}: {res[k]}")
            cost = res.get("costUsd", res.get("estimatedCostUsd"))
            if cost is not None:
                notes.append(f"cost ≈ ${cost}")
            print(head)
            for n in notes:
                print(f"# {n}")
            if res.get("content"):
                print()
                print(res["content"])
            return 0
        elif mode == "ai":
            res = call_hub("/api/v1/ai", {"query": " ".join(args), "platform": platform, "gl": gl, "hl": hl, "provider": provider}, timeout=150.0)
        else:
            emails = [a for a in " ".join(args).replace(",", " ").split() if a]
            payload = {"emails": emails, "provider": provider} if len(emails) > 1 else {"email": emails[0], "provider": provider}
            res = call_hub("/api/v1/email/verify", payload, timeout=180.0 if len(emails) > 1 else 90.0)
            if "results" in res:
                for r in res["results"]:
                    if r.get("ok"):
                        print(format_email(r))
                    else:
                        print(f"{r.get('email')}: error — {r.get('error')}")
                return 0 if res.get("ok") else 1
            if not res.get("ok"):
                raise RuntimeError(res.get("error") or "hub returned error")
            print(format_email(res))
            return 0
        if not res.get("ok"):
            raise RuntimeError(res.get("error") or "hub returned error")
        print(res["markdown"])
        return 0
    except Exception as e:
        print(f"search2api {mode} failed: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
