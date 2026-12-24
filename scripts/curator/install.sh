#!/usr/bin/env bash
set -euo pipefail

# --check compares the installed copy with this checkout, and this checkout with
# origin/main, without changing either. Exit status: 0 up to date, 1 outdated,
# 2 origin/main could not be read.
CHECK=0
case "${1:-}" in
  "") ;;
  --check) CHECK=1 ;;
  *) echo "usage: install.sh [--check]" >&2; exit 1 ;;
esac

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
TARGET="${LTM_CURATOR_LIBEXEC:-$HOME/.local/libexec/ltm-curator}"
PLIST_TARGET="${LTM_CURATOR_PLIST:-$HOME/Library/LaunchAgents/com.user.ltm-shared-curator.plist}"
SYSTEMD_TARGET="${LTM_CURATOR_SYSTEMD_DIR:-$HOME/.config/systemd/user}"
case "${LTM_CURATOR_SCHEDULER:-$(uname -s)}" in
  Darwin|launchd) SCHEDULER=launchd ;;
  Linux|systemd) SCHEDULER=systemd ;;
  *) echo "unsupported curator scheduler" >&2; exit 1 ;;
esac

render() {
  sed -e "s|__LIBEXEC__|$TARGET|g" -e "s|__HOME__|$HOME|g" -e "s|__REPO_ROOT__|$ROOT_DIR|g" "$1"
}

if [[ "$CHECK" == "1" ]]; then
  STATUS=0
  # Reads the expected content from stdin.
  compare() {
    if ! cmp -s - "$1"; then
      echo "outdated: $(basename "$1")"
      STATUS=1
    fi
  }
  compare "$TARGET/run-curation.sh" < "$ROOT_DIR/scripts/curator/run-curation.sh"
  compare "$TARGET/SKILL.md" < "$ROOT_DIR/skills/shared-memory-curator/SKILL.md"
  if [[ "$SCHEDULER" == "launchd" ]]; then
    compare "$PLIST_TARGET" < <(render "$ROOT_DIR/launchd/com.user.ltm-shared-curator.plist")
  else
    compare "$SYSTEMD_TARGET/ltm-curator.service" < <(render "$ROOT_DIR/systemd/ltm-curator.service")
    compare "$SYSTEMD_TARGET/ltm-curator.timer" < <(render "$ROOT_DIR/systemd/ltm-curator.timer")
  fi

  # Only paths the curator runs from; other releases need no local update.
  CURATOR_PATHS=(scripts/curator src/lib skills/shared-memory-curator systemd launchd package.json pnpm-lock.yaml)
  if ! GIT_TERMINAL_PROMPT=0 git -C "$ROOT_DIR" -c http.lowSpeedLimit=1 -c http.lowSpeedTime=20 \
    fetch --quiet origin main 2>/dev/null; then
    echo "could not compare with origin/main"
    [[ "$STATUS" == "1" ]] || STATUS=2
  elif ! git -C "$ROOT_DIR" diff --quiet HEAD FETCH_HEAD -- "${CURATOR_PATHS[@]}"; then
    echo "outdated: checkout differs from origin/main"
    STATUS=1
  fi
  [[ "$STATUS" != "0" ]] || echo "curator is up to date"
  exit "$STATUS"
fi

CLAUDE="${CLAUDE_BIN:?set CLAUDE_BIN to the absolute Claude CLI path}"
LOG_DIR="${LTM_CURATOR_LOG_DIR:-$HOME/.local/state/ltm-curator}"

case "$CLAUDE" in
  /*) ;;
  *) echo "CLAUDE_BIN must be absolute" >&2; exit 1 ;;
esac
if [[ ! -x "$ROOT_DIR/node_modules/.bin/tsx" ]]; then
  echo "install repository dependencies before staging the curator" >&2
  exit 1
fi

mkdir -p "$TARGET" "$LOG_DIR"
chmod 700 "$TARGET" "$LOG_DIR"
cp "$ROOT_DIR/scripts/curator/run-curation.sh" "$TARGET/run-curation.sh"
cp "$ROOT_DIR/skills/shared-memory-curator/SKILL.md" "$TARGET/SKILL.md"
chmod 700 "$TARGET/run-curation.sh"
bash -n "$TARGET/run-curation.sh"
echo "staged curator assets in $TARGET"

install_rendered() {
  render "$1" > "$2"
  chmod 600 "$2"
}

if [[ "$SCHEDULER" == "launchd" ]]; then
  mkdir -p "$(dirname "$PLIST_TARGET")"
  install_rendered "$ROOT_DIR/launchd/com.user.ltm-shared-curator.plist" "$PLIST_TARGET"
  echo "load with: launchctl bootstrap gui/$(id -u) $PLIST_TARGET"
else
  mkdir -p "$SYSTEMD_TARGET"
  install_rendered "$ROOT_DIR/systemd/ltm-curator.service" "$SYSTEMD_TARGET/ltm-curator.service"
  install_rendered "$ROOT_DIR/systemd/ltm-curator.timer" "$SYSTEMD_TARGET/ltm-curator.timer"
  echo "enable with: systemctl --user daemon-reload && systemctl --user enable --now ltm-curator.timer"
fi
