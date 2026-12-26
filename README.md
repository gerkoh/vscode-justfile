# Justfile Syntax (local)

VS Code syntax highlighting for [just](https://github.com/casey/just) files
(`justfile`, `Justfile`, `.justfile`, any case, `*.just`).

- Everything at the top level: comments, `set`, `alias`, `import`/`mod` (incl. `?`), `export`/`unexport`,
  eager `:=` and lazy `=` assignments, attributes with arguments, recipe headers (`@`, `+`/`*`/`$`
  parameters, defaults, dependencies with arguments, `&&`, `module::recipe`). Recipes named after a
  keyword (`set x:`, `mod x:`, `export x='a':`) are recipes, as they are to just.
- Expressions: strings with escapes (invalid escapes flagged), `'''`/`"""` indented strings, backticks,
  `f'…'` format strings and `x'…'` shell-expanded strings, `if`/`else`, operators, function calls, lists.
- Multi-line items: `\` continuations and `( { [` spanning lines, in headers, parameters and assignments.
- Recipe bodies: highlighted as shell, or by shebang as Python (incl. `uv run`), JS, TS (deno/tsx),
  Ruby, Perl, Lua or PowerShell. `[script('python3')]` and `[script: 'python3']` recipes take the
  language named in the attribute. `{{ }}` and `{{{{` are recognised everywhere in a body, even inside
  strings, comments and heredocs. Heredocs with indented terminators work. `@`/`-` line prefixes.

## Language servers for script recipes

Script recipes (a `#!` first line, `[script('cmd')]`, or `[script]` + `set script-interpreter`) are
handed to whatever language servers you have installed. Each body is written to a hidden file with the
right extension (`.py`, `.ts`, `.js`, `.sh`, ...) in VS Code's per-workspace extension storage (nothing
in your repo), and the results are mapped back onto the justfile:

- hover, completion, go to definition, signature help: from the server (e.g. Pylance), always.
- problems: Python bodies are linted with your own `ruff` (PATH, else the Ruff extension's bundled
  one) using the project's ruff config. Anything else a server reports for the hidden files is shown
  too. Pylance only reports for files open in a tab unless `python.analysis.diagnosticMode` is
  `"workspace"`; set that to also get Pylance's errors in recipes (it then checks the whole project
  in the background, and also lists the hidden files in the Problems panel).
- `{{ }}` is replaced by same-length `_____` placeholders, and problems on them are dropped.
- Line-by-line recipes (no shebang/`[script]`) are not sent: each line is a separate shell command.

Settings: `justfile.languageServerForwarding`, `justfile.ruff`, `justfile.ruffPath`.
Command: **Just: Show Script Recipe as Seen by Its Language Server**.
`./test/e2e.sh` runs the end-to-end check in a throwaway VS Code window (opened twice) with your
Python extensions.

Known limit: a bare `[script]` body is *coloured* as one shell script, just's default, even when
`set script-interpreter` names another language; the setting can be anywhere in the file, out of a
TextMate grammar's reach. Its language server features do follow the setting.

## Build and install

    ./build.sh            # regenerate grammar, run tests, package .vsix, install into VS Code
    ./build.sh --no-install

Then run **Developer: Reload Window**. Edit `grammar.py` (it generates
`syntaxes/just.tmLanguage.json`), add a case to `test/cases.js`, rerun `./build.sh`.

Requirements: macOS VS Code, `python3`, `zip`, `node` optional. No npm packages: tests run on VS Code's own bundled
TextMate engine and built-in language grammars. Set `VSCODE_APP` or `CODE` if VS Code lives elsewhere.
`./test/run.sh dump FILE` prints the scope of every token in FILE.
