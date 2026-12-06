#!/usr/bin/env bash
# Opens a throwaway VS Code window (separate profile) with this extension plus the installed
# Python extensions, and checks forwarding to Pylance/Ruff end to end.
set -euo pipefail
app="${VSCODE_APP:-/Applications/Visual Studio Code.app}"
here="$(cd "$(dirname "$0")/.." && pwd)"
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/ext" "$tmp/ws" "$tmp/ud/User"; [[ -n "${E2E_SETTINGS:-}" ]] && echo "$E2E_SETTINGS" > "$tmp/ud/User/settings.json"
for e in "$HOME"/.vscode/extensions/{ms-python.*,charliermarsh.ruff-*}; do [[ -d $e ]] && ln -s "$e" "$tmp/ext/"; done
cat > "$tmp/ws/justfile" <<'JUST'
v := "x"

[script('python3')]
py:
  import os
  total = 1
  print(os.path.join("a", "{{v}}"))
  y = {{v}}
  print(total)
  missing_name

lw:
  echo {{v}} undefined_shell_word

sb:
  #!/usr/bin/env python3
  shebang_missing
JUST
E2E_OUT="$tmp/out.json" E2E_EXPECT_PYLANCE="${E2E_EXPECT_PYLANCE:-}" "$app/Contents/MacOS/Code" --user-data-dir="$tmp/ud" --extensions-dir="$tmp/ext" \
  --extensionDevelopmentPath="$here" --extensionTestsPath="$here/test/e2e/index.js" \
  --disable-workspace-trust --skip-welcome --skip-release-notes "$tmp/ws" >"$tmp/log" 2>&1 || true
[[ -f "$tmp/out.json" ]] || { echo "no result; VS Code log:"; tail -30 "$tmp/log"; exit 1; }
cat "$tmp/out.json"
! grep -q '"ok": false\|"error"' "$tmp/out.json"
