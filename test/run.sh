#!/usr/bin/env bash
# Runs test/cases.js with VS Code's own bundled TextMate engine and built-in grammars (no npm install).
set -euo pipefail
app="${VSCODE_APP:-/Applications/Visual Studio Code.app}"
here="$(cd "$(dirname "$0")" && pwd)"
ELECTRON_RUN_AS_NODE=1 "$app/Contents/MacOS/Code" "$here/cases.js" "$app/Contents/Resources/app" "$here/../syntaxes/just.tmLanguage.json" "$@"
