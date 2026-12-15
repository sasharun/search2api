#!/usr/bin/env bash
# search2api one-line installer
#   Skill  -> ~/.agents/skills/search2api (Codex, OpenCode) + symlink ~/.claude/skills/search2api (Claude Code)
#   MCP    -> registers the remote MCP endpoint in claude / codex / opencode when --mcp is given
#
#   curl -fsSL https://raw.githubusercontent.com/sasharun/search2api/main/install.sh | bash -s -- --url https://search.example.com --token XXX [--mcp | --mcp-only]
set -euo pipefail

REPO="${SEARCH2API_REPO:-sasharun/search2api}"
REF="${SEARCH2API_REF:-main}"
RAW="https://raw.githubusercontent.com/$REPO/$REF"
URL="${SEARCH2API_URL:-}"
TOKEN="${SEARCH2API_TOKEN:-}"
DO_SKILL=1
DO_MCP=0

usage() {
  cat <<'EOF'
用法: install.sh --url <网关地址> [--token <访问Token>] [--mcp | --mcp-only]

  --url        search2api 网关地址，例如 https://search.example.com
  --token      访问 Token（网关开启鉴权时必填）
  --mcp        安装 Skill 的同时，把 MCP 注册到本机已装的 claude / codex / opencode
  --mcp-only   只注册 MCP，不装 Skill
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --url) URL="${2:-}"; shift 2 ;;
    --token) TOKEN="${2:-}"; shift 2 ;;
    --mcp) DO_MCP=1; shift ;;
    --mcp-only) DO_MCP=1; DO_SKILL=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $1" >&2; usage >&2; exit 1 ;;
  esac
done

[ -n "$URL" ] || { echo "缺少 --url" >&2; usage >&2; exit 1; }
URL="${URL%/}"
case "$TOKEN" in "<"*">") echo "请把 <你的TOKEN> 换成真实 Token" >&2; exit 1 ;; esac

ok()   { printf '\033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '\033[33m!\033[0m %s\n' "$*"; }
have() { command -v "$1" >/dev/null 2>&1; }
have curl || { echo "需要 curl" >&2; exit 1; }

# 1. client config (0600)
mkdir -p "$HOME/.config"
( umask 077
  { echo "SEARCH2API_URL=$URL"; if [ -n "$TOKEN" ]; then echo "SEARCH2API_TOKEN=$TOKEN"; fi; } > "$HOME/.config/search2api.env" )
chmod 600 "$HOME/.config/search2api.env"
ok "已写入 ~/.config/search2api.env"

# 2. skill
if [ "$DO_SKILL" = 1 ]; then
  have python3 || warn "没找到 python3，Skill 脚本需要 Python 3 才能运行"
  DEST="$HOME/.agents/skills/search2api"
  mkdir -p "$DEST/scripts"
  curl -fsSL "$RAW/skills/search2api/SKILL.md" -o "$DEST/SKILL.md"
  curl -fsSL "$RAW/skills/search2api/scripts/search2api.py" -o "$DEST/scripts/search2api.py"
  chmod +x "$DEST/scripts/search2api.py"
  ok "Skill 已安装到 $DEST（Codex / OpenCode）"
  if [ -d "$HOME/.claude" ] || have claude; then
    mkdir -p "$HOME/.claude/skills"
    LINK="$HOME/.claude/skills/search2api"
    if [ -e "$LINK" ] && [ ! -L "$LINK" ]; then mv "$LINK" "$LINK.bak.$(date +%s)"; warn "已备份旧的 $LINK"; fi
    ln -sfn "$DEST" "$LINK"
    ok "已链接到 $LINK（Claude Code）"
  fi
  if have python3; then
    if python3 "$DEST/scripts/search2api.py" search "search2api connectivity check" >/dev/null 2>/tmp/search2api-install.err; then
      ok "连通性测试通过"
    else
      warn "连通性测试失败：$(head -c 300 /tmp/search2api-install.err)"
    fi
  fi
fi

# 3. MCP
if [ "$DO_MCP" = 1 ]; then
  MCP_URL="$URL/mcp"
  if have claude; then
    claude mcp remove --scope user search2api >/dev/null 2>&1 || true
    if [ -n "$TOKEN" ]; then
      claude mcp add --transport http --scope user search2api "$MCP_URL" --header "Authorization: Bearer $TOKEN" >/dev/null
    else
      claude mcp add --transport http --scope user search2api "$MCP_URL" >/dev/null
    fi
    ok "Claude Code 已注册 MCP（user scope）"
  fi
  if have codex || [ -d "$HOME/.codex" ]; then
    mkdir -p "$HOME/.codex"
    CFG="$HOME/.codex/config.toml"
    touch "$CFG"
    # drop an old [mcp_servers.search2api] block, then append a fresh one
    awk 'BEGIN{skip=0} /^\[/{skip=($0 ~ /^\[mcp_servers\.search2api(\.|\])/)} !skip' "$CFG" > "$CFG.tmp" && mv "$CFG.tmp" "$CFG"
    {
      echo ""
      echo "[mcp_servers.search2api]"
      echo "url = \"$MCP_URL\""
      if [ -n "$TOKEN" ]; then echo "http_headers = { \"Authorization\" = \"Bearer $TOKEN\" }"; fi
    } >> "$CFG"
    chmod 600 "$CFG"
    ok "Codex 已写入 ~/.codex/config.toml"
  fi
  if have opencode; then
    if [ -n "$TOKEN" ]; then
      opencode mcp add search2api --global --url "$MCP_URL" --header "Authorization=Bearer $TOKEN" >/dev/null 2>&1 \
        && ok "OpenCode 已注册 MCP（global）" || warn "OpenCode 注册失败，请参考管理台「接入与设置」手动添加"
    else
      opencode mcp add search2api --global --url "$MCP_URL" >/dev/null 2>&1 \
        && ok "OpenCode 已注册 MCP（global）" || warn "OpenCode 注册失败，请参考管理台「接入与设置」手动添加"
    fi
  fi
  have claude || have codex || [ -d "$HOME/.codex" ] || have opencode || warn "没检测到 claude / codex / opencode，MCP 未注册"
fi

echo
ok "完成！重开一个 AI 会话，说“帮我搜一下……”就会用上 search2api。"
