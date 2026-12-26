// Regression tests for the just grammar, run by test/run.sh inside VS Code's Electron (node mode).
// Each check is [line, text, scope] : every token covering `text` on that line must have a scope
// containing `scope`. Prefix scope with "!" to require that no covering token has it.
// Optional 4th element picks the nth occurrence of `text` on the line (0-based).
// `./test/run.sh dump FILE` prints the scopes of every token in FILE instead.
const fs = require("fs");
const path = require("path");
const [appDir, grammarPath, mode, dumpFile] = process.argv.slice(2);
const mods = path.join(appDir, "node_modules.asar");
const tm = require(path.join(mods, "vscode-textmate"));
const onig = require(path.join(mods, "vscode-oniguruma"));

// Built-in grammars by scope name, so embedded shell/python/... are the real ones VS Code uses.
const grammars = { "source.just": grammarPath };
for (const ext of fs.readdirSync(path.join(appDir, "extensions"))) {
  const pkg = path.join(appDir, "extensions", ext, "package.json");
  if (!fs.existsSync(pkg)) continue;
  for (const g of JSON.parse(fs.readFileSync(pkg, "utf8")).contributes?.grammars ?? [])
    if (g.scopeName && g.path) grammars[g.scopeName] ??= path.join(appDir, "extensions", ext, g.path);
}

const C = (src, ...checks) => ({ src, checks });
const cases = {
  "comments and shebang of the justfile itself": C(
    "#!/usr/bin/env just --justfile\n# doc comment\nfoo: # trailing\n  echo hi # shell comment",
    [0, "#!/usr/bin/env just --justfile", "comment"],
    [1, "doc comment", "comment"],
    [2, "# trailing", "comment"],
    [3, "# shell comment", "comment"],
  ),
  "settings": C(
    "set shell := ['bash', '-cu']\nset dotenv-load\nset positional-arguments := true",
    [0, "set", "keyword.other.set"], [0, "shell", "setting"], [0, "'bash'", "string.quoted.single"],
    [0, "[", "brackets.begin"], [1, "dotenv-load", "setting"], [2, "true", "constant.language.boolean"],
  ),
  "assignments: eager, lazy, export, unexport, continuation, multi-line": C(
    [
      "a := 'x' + \\",
      "     'y'",
      "b = \"lazy\"",
      "export C := env('HOME', '/') / 'bin'",
      "unexport D",
      "e := if os() == 'macos' {",
      "  'mac'",
      "} else if a =~ 'x+' {",
      "  'other'",
      "} else { 'z' }",
      "f := (",
      "  'p' +",
      "  'q'",
      ")",
      "g := ```",
      "    echo multi",
      "  ```",
    ].join("\n"),
    [0, "a", "variable.other"], [0, ":=", "keyword.operator.assignment"], [0, "\\", "line-continuation"],
    [1, "'y'", "string.quoted.single"], [1, "'y'", "!embedded"],
    [2, "b", "variable.other"], [2, "=", "keyword.operator.assignment"], [2, "\"lazy\"", "string.quoted.double"],
    [3, "export", "storage.modifier.export"], [3, "env", "support.function"], [3, "/", "keyword.operator", 1],
    [4, "unexport", "storage.modifier.unexport"],
    [5, "if", "keyword.control.conditional"], [5, "==", "keyword.operator"],
    [6, "'mac'", "string.quoted.single"], [6, "'mac'", "!embedded"],
    [7, "else", "keyword.control"], [7, "=~", "keyword.operator"],
    [8, "'other'", "!embedded"],
    [11, "'p'", "string"], [11, "'p'", "!embedded"], [12, "'q'", "!embedded"],
    [15, "echo multi", "string.interpolated.backtick.block"], [15, "echo multi", "!embedded"],
  ),
  "strings: escapes, raw, indented, format, shell-expanded": C(
    [
      "a := \"tab\\there \\u{1F600} bad\\q\"",
      "b := 'raw \\n'",
      "c := '''",
      "  indented",
      "'''",
      "d := f'Hi {{name}} {{{{literal'",
      "e := x'~/$FOO'",
      "g := \"a#b\" # real comment",
    ].join("\n"),
    [0, "\\t", "constant.character.escape"], [0, "\\u{1F600}", "constant.character.escape"],
    [0, "\\q", "invalid.illegal"],
    [1, "\\n", "!escape"],
    [3, "indented", "string.quoted.single.block"],
    [5, "f", "storage.type.string"], [5, "{{", "interpolation.begin"], [5, "name", "variable.other"],
    [5, "{{{{", "escape.interpolation"],
    [6, "x", "storage.type.string"], [6, "~/$FOO", "string.quoted.single"],
    [7, "a#b", "string"], [7, "# real comment", "comment"],
  ),
  "aliases, imports, modules": C(
    "alias b := build\nalias t := mod::test\nimport? 'a:b.just'\nmod foo 'path/x.just'\nmod? bar",
    [0, "alias", "keyword.other.alias"], [0, "b", "entity.name.function.alias"], [0, "build", "entity.name.function"],
    [1, "mod::test", "entity.name.function"],
    [2, "import", "keyword.control.import"], [2, "?", "keyword.operator.optional"], [2, "'a:b.just'", "string"],
    [3, "foo", "entity.name.namespace"], [3, "'path/x.just'", "string"],
    [4, "bar", "entity.name.namespace"],
  ),
  "attributes": C(
    [
      "[private]",
      "[group('dev'), no-cd]",
      "[arg('n', help=\"Number\", long=\"num\")]",
      "[doc: 'Docs']",
      "[linux] [macos] # either",
      "foo:",
      "  true",
    ].join("\n"),
    [0, "private", "entity.other.attribute-name"],
    [1, "group", "attribute-name"], [1, "'dev'", "string"], [1, "no-cd", "attribute-name"],
    [2, "help", "variable.parameter.keyword"], [2, "\"Number\"", "string"],
    [3, "'Docs'", "string"],
    [4, "linux", "attribute-name"], [4, "macos", "attribute-name"], [4, "# either", "comment"],
    [5, "foo", "entity.name.function"],
  ),
  "recipe headers: params, defaults, deps": C(
    [
      "@build target='a:b' +$flags='#x' *rest=(x + 'y'): clean (test target 'z') && done # c",
      "deploy env=default: mod::check",
      "multi param1 \\",
      "  param2='foo' \\",
      "  *varparam='': dep1 \\",
      "                (dep2 'foo')",
      "  echo {{param1}}",
      "lines param=('foo'",
      "      + 'bar'",
      "    ):",
      "  echo ok",
    ].join("\n"),
    [0, "@", "keyword.operator.quiet"], [0, "build", "entity.name.function"],
    [0, "target", "variable.parameter"], [0, "'a:b'", "string"],
    [0, "+", "variadic"], [0, "$", "keyword.operator.export"], [0, "flags", "variable.parameter"],
    [0, "'#x'", "string"], [0, "'#x'", "!comment"],
    [0, "rest", "variable.parameter"], [0, "'y'", "string"],
    [0, "clean", "dependency"], [0, "test", "dependency"], [0, "target", "variable.other", 1],
    [0, "'z'", "string"], [0, "&&", "subsequent"], [0, "done", "dependency"], [0, "# c", "comment"],
    [1, "default", "variable.other"], [1, "mod::check", "dependency"],
    [2, "multi", "entity.name.function"], [2, "param1", "variable.parameter"],
    [3, "param2", "variable.parameter"], [3, "param2", "!embedded"],
    [4, "varparam", "variable.parameter"], [4, "dep1", "dependency"],
    [5, "dep2", "dependency"], [5, "'foo'", "!embedded"],
    [6, "echo", "embedded.block.shell"], [6, "param1", "meta.interpolation"],
    [7, "lines", "entity.name.function"], [8, "'bar'", "!embedded"], [9, ":", "punctuation.separator.recipe"],
    [10, "echo", "embedded.block.shell"],
  ),
  "linewise body: prefixes, interpolation everywhere, continuations": C(
    [
      "r:",
      "  @echo '{{a}}' \"{{ if b == 'x' { 'y' } else { 'z' } }}\"",
      "  -rm -f {{justfile_directory()}}/x # {{c}} in comment",
      "  @-false",
      "  docker run \\",
      "    -e X=1 \\",
      "    img",
      "  echo '{{ \\",
      "    'long' + \\",
      "    'text' }}'",
      "  echo '{{{{not}}'",
      "",
      "  echo after blank",
      "  [ -f x ] && echo yes",
      "next:",
    ].join("\n"),
    [1, "@", "line-prefix"], [1, "a", "meta.interpolation"], [1, "if", "keyword.control"],
    [1, "'y'", "meta.interpolation"], [1, "}}", "interpolation.end", 0],
    [2, "-", "line-prefix"], [2, "justfile_directory", "support.function"],
    [2, "c", "meta.interpolation"], [2, "# ", "comment"],
    [3, "@-", "line-prefix"],
    [5, "-e", "!line-prefix"], [5, "-e", "embedded.block.shell"],
    [8, "'long'", "meta.interpolation"], [9, "'text'", "meta.interpolation"],
    [10, "{{{{", "escape.interpolation"], [10, "not", "!meta.interpolation"],
    [12, "echo", "embedded.block.shell"],
    [13, "[", "embedded.block.shell"], [13, "[", "!attribute"],
    [14, "next", "entity.name.function"], [14, "next", "!embedded"],
  ),
  "unbalanced quote stays inside its recipe": C(
    "a:\n  echo don't\n  echo more\nb:\n  echo b",
    [3, "b", "entity.name.function"], [3, "b", "!string"], [4, "echo", "embedded.block.shell"],
  ),
  "shebang recipes: language detection, heredocs, comments": C(
    [
      "py:",
      "  #!/usr/bin/env python3",
      "  import os  # {{x}}",
      "  print(f\"{os.sep} {{name}}\")",
      "uvs:",
      "  #!/usr/bin/env -S uv run --script",
      "  print('{{y}}')",
      "js:",
      "  #!/usr/bin/env node",
      "  console.log(`{{z}}`) // {{w}}",
      "sh:",
      "  #!/usr/bin/env bash",
      "  set -euo pipefail",
      "  cat <<EOF",
      "  hi {{name}}",
      "  EOF",
      "  echo after",
      "  cat <<-'Q' | jq .",
      "  raw {{k}}",
      "  Q",
      "rb:",
      "  #!/usr/bin/ruby",
      "  puts \"{{v}}\"",
      "odd:",
      "  #!/usr/bin/env Rscript",
      "  print({{v}})",
      "done:",
    ].join("\n"),
    [1, "#!/usr/bin/env python3", "shebang"],
    [2, "import", "embedded.block.python"], [2, "import", "keyword.control.import.python"],
    [2, "# ", "comment"], [2, "x", "meta.interpolation"],
    [3, "print", "embedded.block.python"], [3, "name", "meta.interpolation"],
    [6, "print", "embedded.block.python"], [6, "y", "meta.interpolation"],
    [9, "console", "embedded.block.javascript"], [9, "z", "meta.interpolation"], [9, "w", "meta.interpolation"],
    [12, "set", "embedded.block.shell"],
    [13, "<<", "heredoc"], [14, "hi", "string.unquoted.heredoc"], [14, "name", "meta.interpolation"],
    [15, "EOF", "heredoc.delimiter"], [16, "echo", "!heredoc"], [16, "echo", "embedded.block.shell"],
    [18, "k", "meta.interpolation"], [19, "Q", "heredoc.delimiter"],
    [22, "puts", "embedded.block.ruby"], [22, "v", "meta.interpolation"],
    [25, "v", "meta.interpolation"], [25, "print", "embedded.block.other"],
    [26, "done", "entity.name.function"], [26, "done", "!embedded"],
  ),
  "shebang with env assignments; {{ }} after a long word": C(
    "py:\n  #!/usr/bin/env -S FOO=1 python3 -u\n  import os\nsh:\n  cat /" + "long-path/".repeat(8) + "{{zz()}} " + " ".repeat(40) + "{{qq()}}",
    [2, "import", "keyword.control.import.python"],
    [4, "zz", "support.function"], [4, "qq", "support.function"], [4, "{{", "interpolation.begin", 1],
  ),
  "keywords as recipe names": C(
    "import:\n  true\nset:\n  true\nalias:\n  true\nmod:\n  true\nexport:\n  true",
    [0, "import", "entity.name.function"], [2, "set", "entity.name.function"],
    [4, "alias", "entity.name.function"], [6, "mod", "entity.name.function"], [8, "export", "entity.name.function"],
  ),
  "keywords as recipe names, with parameters": C(
    "set x y='a:b': dep\n  true\nmod x:\n  true\nimport x:\n  true\nunexport x:\n  true\nset shell := ['a:b']\nimport 'a:b.just'\nmod foo 'p:q'\nset x \\\n  y='z':\n  true\nmod x \\\n  y='z':\n  true\nset d := `echo a:b`\nunexport GONE # c\nmod? bar # c\nimport? x'~/a.just'",
    [0, "set", "entity.name.function"], [0, "x", "variable.parameter"], [0, "dep", "dependency"],
    [2, "mod", "entity.name.function"], [4, "import", "entity.name.function"], [6, "unexport", "entity.name.function"],
    [8, "set", "keyword.other.set"], [9, "import", "keyword.control.import"], [10, "mod", "keyword.control.import"],
    [11, "set", "entity.name.function"], [12, "y", "variable.parameter"], [13, "true", "embedded.block.shell"],
    [14, "mod", "entity.name.function"], [16, "true", "embedded.block.shell"],
    [17, "set", "keyword.other.set"], [18, "unexport", "storage.modifier.unexport"], [18, "# c", "comment"],
    [19, "mod", "keyword.control.import"], [19, "bar", "entity.name.namespace"], [20, "import", "keyword.control.import"],
  ),
  "[script(...)] recipes take the attribute's language": C(
    [
      "[script('python3')]",
      "[group('g')] # c",
      "@py x='a' *rest: dep",
      "  import os",
      "",
      "  print('{{x}}')  # {{x}}",
      "next:",
      "  echo hi",
      "[private, script: \"/usr/bin/node\"]",
      "js multi \\",
      "   arg='v':",
      "  const a = 1",
      "[script('uv', 'run', '--script')]",
      "uvs:",
      "  import sys",
      "[script]",
      "bare:",
      "  cat <<EOF",
      "  -hi {{x}}",
      "  EOF",
      "[script('bash')]",
      "sh:",
      "  cat <<EOF",
      "  hi {{x}}",
      "  EOF",
      "[doc('a python script')]",
      "plain:",
      "  import os",
      "x := 'a'",
      "[script('Rscript')]",
      "rs:",
      "  print({{x}})",
      "export X := `echo a:b`",
      "export y='d':",
      "  echo hi",
      "[doc('how to script: (x)'), no-script]",
      "notscript:",
      "  import os",
    ].join("\n"),
    [0, "script", "entity.other.attribute-name"], [0, "'python3'", "string.quoted.single"], [0, "]", "attribute.end"],
    [1, "group", "entity.other.attribute-name"], [1, "# c", "comment"],
    [2, "@", "keyword.operator.quiet"], [2, "py", "entity.name.function"], [2, "x", "variable.parameter"],
    [2, "'a'", "string"], [2, "rest", "variable.parameter"], [2, "dep", "dependency"],
    [3, "import", "keyword.control.import.python"], [5, "print", "embedded.block.python"],
    [5, "x", "meta.interpolation"], [5, "# ", "comment"],
    [6, "next", "entity.name.function"], [6, "next", "!embedded"], [7, "echo", "embedded.block.shell"],
    [8, "private", "entity.other.attribute-name"], [9, "js", "entity.name.function"], [10, "arg", "variable.parameter"],
    [10, "arg", "!embedded"], [11, "const", "embedded.block.javascript"],
    [13, "uvs", "entity.name.function"], [14, "import", "keyword.control.import.python"],
    [16, "bare", "entity.name.function"], [17, "cat", "embedded.block.shell"], [18, "hi", "string.unquoted.heredoc"],
    [19, "EOF", "heredoc.delimiter"],
    [21, "sh", "entity.name.function"], [23, "hi", "string.unquoted.heredoc"], [23, "x", "meta.interpolation"],
    [26, "plain", "entity.name.function"], [27, "import", "embedded.block.shell"],
    [28, "x", "variable.other"], [28, "x", "!embedded"],
    [30, "rs", "entity.name.function"], [31, "print", "embedded.block.other"], [31, "x", "meta.interpolation"],
    [32, "export", "storage.modifier.export"], [32, "`echo a:b`", "string.interpolated"],
    [33, "export", "entity.name.function"], [33, "y", "variable.parameter"], [34, "echo", "embedded.block.shell"],
    [36, "notscript", "entity.name.function"], [37, "import", "embedded.block.shell"],
  ),
  "the agent-workflows justfile shape": C(
    [
      "_setup := \"REPO='\" + justfile_directory() + \"' DRY_RUN='\" + dry + \"'; source \\\"$REPO/x.sh\\\"\"",
      "[private]",
      "default:",
      "    @just --justfile '{{justfile()}}' --list",
      "claude:",
      "    #!/usr/bin/env bash",
      "    {{_setup}}",
      "    jq -r '",
      "      \"# Third-party\", (.a[] | \"\\(.install)\")",
      "    ' '{{justfile_directory()}}/manifest.json'",
      "check:",
      "    npm run check",
    ].join("\n"),
    [0, "justfile_directory", "support.function"], [0, "\\\"", "constant.character.escape"],
    [3, "justfile", "meta.interpolation", 1], [3, "--justfile", "!meta.interpolation"],
    [6, "_setup", "meta.interpolation"],
    [8, "# Third-party", "!comment"],
    [9, "justfile_directory", "meta.interpolation"],
    [10, "check", "entity.name.function"], [11, "npm", "embedded.block.shell"],
  ),
};

function tokenize(grammar, src) {
  let stack = tm.INITIAL;
  return src.split("\n").map((line) => {
    const r = grammar.tokenizeLine(line, stack);
    stack = r.ruleStack;
    return { line, tokens: r.tokens };
  });
}

const wasm = fs.readFileSync(path.join(appDir, "node_modules.asar.unpacked/vscode-oniguruma/release/onig.wasm")).buffer;
onig.loadWASM(wasm).then(async () => {
  const registry = new tm.Registry({
    onigLib: Promise.resolve({ createOnigScanner: (s) => new onig.OnigScanner(s), createOnigString: (s) => new onig.OnigString(s) }),
    loadGrammar: async (scope) => grammars[scope] ? tm.parseRawGrammar(fs.readFileSync(grammars[scope], "utf8"), grammars[scope]) : null,
  });
  const grammar = await registry.loadGrammar("source.just");

  if (mode === "dump") {
    for (const { line, tokens } of tokenize(grammar, fs.readFileSync(dumpFile, "utf8")))
      console.log(tokens.filter((t) => line.slice(t.startIndex, t.endIndex).trim())
        .map((t) => `${JSON.stringify(line.slice(t.startIndex, t.endIndex))} ${t.scopes.slice(1).join(" > ")}`).join("\n") + "\n--");
    return;
  }

  let failed = 0, total = 0;
  for (const [name, { src, checks }] of Object.entries(cases)) {
    const lines = tokenize(grammar, src);
    for (const [ln, text, want, nth = 0] of checks) {
      total++;
      const { line, tokens } = lines[ln];
      let at = -1;
      for (let i = 0; i <= nth; i++) at = line.indexOf(text, at + 1);
      const negate = want.startsWith("!"), needle = negate ? want.slice(1) : want;
      const covering = at < 0 ? [] : tokens.filter((t) => t.startIndex < at + text.length && t.endIndex > at);
      const ok = covering.length > 0 && covering.every((t) => t.scopes.some((s) => s.includes(needle)) !== negate);
      if (!ok) {
        failed++;
        console.log(`FAIL ${name}\n  line ${ln}: ${line}\n  ${JSON.stringify(text)} expected ${want}`);
        for (const t of covering) console.log(`    got ${t.scopes.slice(1).join(" > ") || "(none)"}`);
        if (at < 0) console.log("    text not found on line");
      }
    }
  }
  console.log(`${total - failed}/${total} checks passed`);
  process.exit(failed ? 1 : 0);
}).catch((e) => { console.error(e); process.exit(1); });
