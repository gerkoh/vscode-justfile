// Unit tests for parse.js (plain node).
const assert = require("assert");
const { parseScripts, interpreter } = require("../parse");
const src = `set script-interpreter := ['uv', 'run', '--script']
[doc('a script thing')]
lw:
  echo {{x}}
[script('python3')]
py a='x:y' \\
   b='z':
  import os
  print("{{a}}", {{b}}, "{{{{")

[script]
uvs:
    print(1)
sb:
  #!/usr/bin/env -S deno run
  const x: number = 1
[group('g')]
[script("node")]
js: dep
  console.log(1)
sh:
  #!/bin/bash
  echo hi
unk:
  #!/usr/bin/env Rscript
  x
x := 'a'
[linux]
sh:
  #!/bin/sh
  echo linux
[script: 'python3']
colon:
  print(1)
[script]
late:
  x = 1`;
// Settings count wherever they are, including after the recipes that use them.
const late = parseScripts(["[script]", "a:", "  x = 1", "set script-interpreter := ['python3']"]);
assert.deepStrictEqual(late.map((s) => s.lang), ["python"]);
const got = Object.fromEntries(parseScripts(src.split("\n")).map((s) => [s.name, s]));
const all = parseScripts(src.split("\n"));
assert.deepStrictEqual(all.map((s) => s.name), ["py", "uvs", "sb", "js", "sh", "sh", "colon", "late"]);
// Same-named recipes get distinct shadow files.
assert.deepStrictEqual(all.filter((s) => s.name === "sh").map((s) => s.file), ["sh", "sh_2"]);
assert.strictEqual(got.colon.lang, "python");
assert.strictEqual(got.late.lang, "python");
assert.deepStrictEqual([got.py.lang, got.py.start, got.py.end, got.py.indent], ["python", 7, 9, 2]);
assert.deepStrictEqual(got.py.holes, [{ line: 8, start: 9, end: 14 }, { line: 8, start: 17, end: 22 }]);
assert.strictEqual(got.uvs.lang, "python");
assert.deepStrictEqual([got.sb.lang, got.sb.shebang, got.sb.start], ["typescript", true, 14]);
assert.strictEqual(got.js.lang, "javascript");
assert.strictEqual(got.sh.lang, "shellscript");
assert.strictEqual(interpreter("/usr/bin/env -S FOO=1 uv run --script"), "uv run --script");
assert.strictEqual(interpreter("/usr/bin/python3 -u"), "python3 -u");
// Keywords are recipe names when the line has a recipe colon.
const kw = parseScripts(["set x:", "  #!/usr/bin/env python3", "  x = 1", "set shell := ['a:b']", "import 'a:b.just'", "mod foo 'p:q'", "export E := 'a:b'"]);
assert.deepStrictEqual(kw.map((s) => [s.name, s.lang]), [["set", "python"]]);
// The interpreter's arguments are part of the command; a backtick value is not a recipe colon.
const more = parseScripts(["[script('uv', 'run', '--script')]", "a:", "  x = 1", "export X := `echo a:b`", "export y='d':", "  #!/usr/bin/env node", "  1"]);
assert.deepStrictEqual(more.map((s) => [s.name, s.lang]), [["a", "python"], ["export", "javascript"]]);
// A keyword-named recipe whose header runs over several lines.
const cont = parseScripts(["mod x \\", "   y='z':", "  #!/bin/bash", "  true", "export p=(", "  'a'", " ):", "  #!/bin/bash", "  true", "export E := (", "  'q:r'", ")"]);
assert.deepStrictEqual(cont.map((s) => [s.name, s.start]), [["mod", 2], ["export", 7]]);
console.log("parse tests passed");
