#!/usr/bin/env bash
# pstack-devin/setup.sh — Cross-platform setup for pstack on Devin (Cloud Linux & Local macOS/Linux/WSL).
#
# Usage:
#   pstack-devin/setup.sh [options]
#
# Options:
#   --check               Check environment and dependencies without installing anything.
#   --with-formal         Also install mise (needed by /pstack:statechart for TLA+/TLC and Lean 4).
#   --install-plugin      Install pstack-devin/plugin via `devin plugins install --local` if devin CLI exists.
#   --project-dir <dir>   Link pstack skills into <dir>/.devin/skills/ (alternative to user-level plugin).
#   -h, --help            Show this help.
#
# Environment variables (secrets are never stored on disk by this script):
#   GH_TOKEN / GITHUB_TOKEN   GitHub token used by `gh`, `watch-pr`, and `worktree-audit.sh`.
#   PSTACK_TRANSCRIPTS_DIR    Optional transcript directory for `worktree-audit.sh`.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$SCRIPT_DIR/plugin"
WATCH_PR_SCRIPTS="$PLUGIN_DIR/skills/poteto-mode/scripts"

CHECK_ONLY=0
WITH_FORMAL=0
INSTALL_PLUGIN=0
PROJECT_DIR=""

usage() {
  sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
  case "$1" in
    --check) CHECK_ONLY=1; shift ;;
    --with-formal) WITH_FORMAL=1; shift ;;
    --install-plugin) INSTALL_PLUGIN=1; shift ;;
    --project-dir)
      [ $# -ge 2 ] || { echo "error: --project-dir requires a path" >&2; exit 2; }
      PROJECT_DIR="$2"
      shift 2
      ;;
    -h|--help) usage; exit 0 ;;
    *) echo "error: unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

# Ensure common user-local bin paths are searchable.
export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"

detect_os() {
  local uname_s
  uname_s="$(uname -s)"
  case "$uname_s" in
    Darwin) echo "macos" ;;
    Linux)
      if grep -qiE 'microsoft|wsl' /proc/version 2>/dev/null; then
        echo "wsl"
      else
        echo "linux"
      fi
      ;;
    *) echo "other:$uname_s" ;;
  esac
}

detect_surface() {
  if [ -n "${DEVIN_SESSION_ID:-}" ] || [ -d "/home/ubuntu/.devin-files" ]; then
    echo "devin-cloud"
  else
    echo "local"
  fi
}

semver_num() {
  local cmd="$1"
  command -v "$cmd" >/dev/null 2>&1 || { echo 0; return; }
  "$cmd" --version 2>/dev/null | sed -n '1s/[^0-9]*\([0-9]*\)\.\([0-9]*\)\.\([0-9]*\).*/\1 \2 \3/p' | {
    read -r major minor patch || true
    echo $(( ${major:-0} * 1000000 + ${minor:-0} * 1000 + ${patch:-0} ))
  }
}

has_statechart_runtime() {
  local node_v bun_v deno_v
  node_v="$(semver_num node)"
  bun_v="$(semver_num bun)"
  deno_v="$(semver_num deno)"
  if [ "$node_v" -ge 23006000 ] || { [ "$node_v" -ge 22018000 ] && [ "$node_v" -lt 23000000 ]; }; then
    return 0
  fi
  [ "$bun_v" -ge 1001005 ] && return 0
  [ "$deno_v" -ge 2000000 ] && return 0
  return 1
}

can_sudo_nopass() {
  [ "$(id -u)" -eq 0 ] || sudo -n true >/dev/null 2>&1
}

install_pkg() {
  local pkg="$1"
  local os="$2"
  if [ "$os" = "macos" ] && command -v brew >/dev/null 2>&1; then
    brew install "$pkg"
    return 0
  fi
  if [ "$os" = "linux" ] || [ "$os" = "wsl" ]; then
    if command -v apt-get >/dev/null 2>&1 && can_sudo_nopass; then
      local apt_pkg="$pkg"
      [ "$pkg" = "rg" ] && apt_pkg="ripgrep"
      if [ "$(id -u)" -eq 0 ]; then
        apt-get update -qq && apt-get install -y -qq "$apt_pkg"
      else
        sudo apt-get update -qq && sudo apt-get install -y -qq "$apt_pkg"
      fi
      return 0
    fi
  fi
  return 1
}

install_bun() {
  if command -v bun >/dev/null 2>&1; then
    return 0
  fi
  echo "Installing bun..."
  curl -fsSL https://bun.sh/install | bash
  export PATH="$HOME/.bun/bin:$PATH"
}

install_mise() {
  if command -v mise >/dev/null 2>&1; then
    return 0
  fi
  echo "Installing mise..."
  curl -fsSL https://mise.run | sh
  export PATH="$HOME/.local/bin:$PATH"
}

OS="$(detect_os)"
SURFACE="$(detect_surface)"
echo "pstack-devin setup"
echo "  os:      $OS"
echo "  surface: $SURFACE"
echo "  plugin:  $PLUGIN_DIR"

if [ ! -f "$PLUGIN_DIR/.devin-plugin/plugin.json" ]; then
  echo "Plugin build missing; running python3 pstack-devin/build.py..."
  python3 "$SCRIPT_DIR/build.py"
fi

# 1. Core CLI tools
MISSING_CORE=()
for tool in git python3 jq rg gh; do
  if command -v "$tool" >/dev/null 2>&1; then
    printf "  [ok]      %-10s %s\n" "$tool" "$(command -v "$tool")"
  else
    if [ "$CHECK_ONLY" -eq 0 ] && install_pkg "$tool" "$OS"; then
      printf "  [added]   %-10s %s\n" "$tool" "$(command -v "$tool")"
    else
      printf "  [missing] %-10s\n" "$tool"
      MISSING_CORE+=("$tool")
    fi
  fi
done

# 2. Bun (required by watch-pr; also satisfies statechart)
if command -v bun >/dev/null 2>&1; then
  printf "  [ok]      %-10s %s (%s)\n" "bun" "$(command -v bun)" "$(bun --version)"
else
  if [ "$CHECK_ONLY" -eq 0 ]; then
    install_bun
    printf "  [added]   %-10s %s (%s)\n" "bun" "$(command -v bun)" "$(bun --version)"
  else
    printf "  [missing] %-10s (required for watch-pr)\n" "bun"
  fi
fi

# 3. Statechart runtime (Node 22.18-22.x / 23.6+, Bun 1.1.5+, or Deno 2.0+)
if has_statechart_runtime; then
  printf "  [ok]      %-10s runtime available\n" "statechart"
else
  printf "  [missing] %-10s needs Node 22.18+/23.6+, Bun 1.1.5+, or Deno 2.0+\n" "statechart"
fi

# 4. Optional formal verification toolchain manager (mise)
if command -v mise >/dev/null 2>&1; then
  printf "  [ok]      %-10s %s\n" "mise" "$(command -v mise)"
elif [ "$WITH_FORMAL" -eq 1 ] && [ "$CHECK_ONLY" -eq 0 ]; then
  install_mise
  printf "  [added]   %-10s %s\n" "mise" "$(command -v mise)"
else
  printf "  [opt]     %-10s not installed (pass --with-formal for TLA+/Lean 4)\n" "mise"
fi

# 5. Install watch-pr dependencies (commander)
if [ -d "$WATCH_PR_SCRIPTS" ]; then
  if [ -f "$WATCH_PR_SCRIPTS/node_modules/commander/package.json" ]; then
    printf "  [ok]      %-10s dependencies installed\n" "watch-pr"
  elif [ "$CHECK_ONLY" -eq 0 ] && command -v bun >/dev/null 2>&1; then
    (cd "$WATCH_PR_SCRIPTS" && bun install --frozen-lockfile)
    printf "  [added]   %-10s dependencies installed\n" "watch-pr"
  else
    printf "  [missing] %-10s run setup.sh without --check to install commander\n" "watch-pr"
  fi
fi

# 6. Check GitHub auth (env var or gh CLI; never print secrets)
if [ -n "${GH_TOKEN:-}" ] || [ -n "${GITHUB_TOKEN:-}" ]; then
  printf "  [ok]      %-10s authenticated via environment variable\n" "github"
elif command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
  printf "  [ok]      %-10s authenticated via gh CLI\n" "github"
else
  printf "  [warn]    %-10s not authenticated (set GH_TOKEN/GITHUB_TOKEN or run 'gh auth login')\n" "github"
fi

# 7. Optional: install plugin via devin CLI
if [ "$INSTALL_PLUGIN" -eq 1 ] && [ "$CHECK_ONLY" -eq 0 ]; then
  if command -v devin >/dev/null 2>&1; then
    devin plugins install --local "$PLUGIN_DIR" --yes
    printf "  [ok]      %-10s installed locally via devin CLI\n" "plugin"
  else
    echo "  [info]    devin CLI not found. Install from GitHub on a machine with Devin CLI:"
    echo "            devin plugins install souljazzfunk/lab#pstack-devin/plugin"
  fi
fi

# 8. Optional: link skills into a target repository's .devin/skills/
if [ -n "$PROJECT_DIR" ] && [ "$CHECK_ONLY" -eq 0 ]; then
  mkdir -p "$PROJECT_DIR/.devin/skills"
  for skill_dir in "$PLUGIN_DIR"/skills/*; do
    [ -d "$skill_dir" ] || continue
    skill_name="$(basename "$skill_dir")"
    ln -sfn "$skill_dir" "$PROJECT_DIR/.devin/skills/$skill_name"
  done
  cp "$PLUGIN_DIR/devin.md" "$PROJECT_DIR/.devin/pstack-devin.md"
  printf "  [ok]      %-10s linked %d skills into %s/.devin/skills/\n" \
    "project" "$(find "$PLUGIN_DIR/skills" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')" "$PROJECT_DIR"
fi

if [ "${#MISSING_CORE[@]}" -gt 0 ]; then
  echo "Missing core tools: ${MISSING_CORE[*]}" >&2
  exit 1
fi

echo "Done."
