#!/usr/bin/env bash
# Regenerate the grammar, run the tests, package a .vsix (no vsce/npm needed) and install it.
#   ./build.sh            build + test + install
#   ./build.sh --no-install
# Needs: python3, zip, and VS Code (its `code` CLI and bundled TextMate engine are used).
set -euo pipefail
cd "$(dirname "$0")"

app="${VSCODE_APP:-/Applications/Visual Studio Code.app}"
code_cli="${CODE:-}"
if [[ -z "$code_cli" ]]; then
  if command -v code >/dev/null 2>&1; then code_cli=code
  elif [[ -x "$app/Contents/Resources/app/bin/code" ]]; then code_cli="$app/Contents/Resources/app/bin/code"
  fi
fi

python3 grammar.py
./test/run.sh
node test/parse.test.js 2>/dev/null || ELECTRON_RUN_AS_NODE=1 "$app/Contents/MacOS/Code" test/parse.test.js

engine=$(sed -n 's/.*"vscode": *"\([^"]*\)".*/\1/p' package.json | head -1)
desc=$(sed -n 's/.*"description": *"\([^"]*\)".*/\1/p' package.json | head -1)
ver=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' package.json | head -1)
out="justfile-syntax-$ver.vsix"
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/extension"
cp -R package.json language-configuration.json README.md extension.js parse.js syntaxes "$tmp/extension/"
cat > "$tmp/extension.vsixmanifest" <<XML
<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="justfile-syntax" Version="$ver" Publisher="local"/>
    <DisplayName>Justfile Syntax (local)</DisplayName>
    <Description xml:space="preserve">$desc</Description>
    <Categories>Programming Languages</Categories>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="$engine"/>
    </Properties>
  </Metadata>
  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>
  </Assets>
</PackageManifest>
XML
cat > "$tmp/[Content_Types].xml" <<'XML'
<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json"/>
  <Default Extension=".md" ContentType="text/markdown"/>
  <Default Extension=".js" ContentType="application/javascript"/>
  <Default Extension=".vsixmanifest" ContentType="text/xml"/>
</Types>
XML
rm -f ./*.vsix
(cd "$tmp" && zip -qr - '[Content_Types].xml' extension.vsixmanifest extension) > "$out"
echo "built $out"

[[ "${1:-}" == "--no-install" ]] && exit 0
[[ -n "$code_cli" ]] || { echo "VS Code CLI not found; set CODE=/path/to/code or install $out manually" >&2; exit 1; }
"$code_cli" --install-extension "$PWD/$out" --force 2>&1 | grep -v -e DEP0169 -e trace-deprecation
echo 'Now run "Developer: Reload Window" in VS Code.'
