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
x := 'a'`;
const got = Object.fromEntries(parseScripts(src.split("\n")).map((s) => [s.name, s]));
assert.deepStrictEqual(Object.keys(got), ["py", "uvs", "sb", "js", "sh"]);
assert.deepStrictEqual([got.py.lang, got.py.start, got.py.end, got.py.indent], ["python", 7, 9, 2]);
assert.deepStrictEqual(got.py.holes, [{ line: 8, start: 9, end: 14 }, { line: 8, start: 17, end: 22 }]);
assert.strictEqual(got.uvs.lang, "python");
assert.deepStrictEqual([got.sb.lang, got.sb.shebang, got.sb.start], ["typescript", true, 14]);
assert.strictEqual(got.js.lang, "javascript");
assert.strictEqual(got.sh.lang, "shellscript");
assert.strictEqual(interpreter("/usr/bin/env -S FOO=1 uv run --script"), "uv run --script");
assert.strictEqual(interpreter("/usr/bin/python3 -u"), "python3 -u");
console.log("parse tests passed");
