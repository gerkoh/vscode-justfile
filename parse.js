// Finds script recipes in a justfile: recipes whose body runs as one script (a `#!` first line,
// `[script('cmd')]`, or `[script]`), as opposed to line-by-line shell recipes.
"use strict";

const NAME = "[A-Za-z_][A-Za-z0-9_-]*";
const NOT_RECIPE = new RegExp(`^(?:${NAME}\\s*:?=(?!=)|#|\\[|\\s|$)`);
const KEYWORD = /^(?:set|alias|import|mod|export|unexport)[\s?]/;
/** `set x:` and `mod x:` are recipes named after a keyword: their header has a `:` that is not `:=`. */
const hasRecipeColon = (line) => line.replace(/'[^']*'|"(?:\\.|[^"\\])*"|`[^`]*`|#.*$|:=/g, "").includes(":");

// interpreter -> [language id, shadow file extension]. First match wins.
const LANGS = [
  [/^(?:python[0-9.]*|pypy[0-9.]*|uv run|uvx? .*python)/, "python", ".py"],
  [/^(?:deno|tsx|ts-node)\b/, "typescript", ".ts"],
  [/^(?:node(?:js)?|bun|zx)\b/, "javascript", ".js"],
  [/^ruby\b/, "ruby", ".rb"],
  [/^perl\b/, "perl", ".pl"],
  [/^lua(?:jit)?\b/, "lua", ".lua"],
  [/^(?:pwsh|powershell)\b/, "powershell", ".ps1"],
  [/^(?:bash|sh|zsh|dash|ksh|ash)\b/, "shellscript", ".sh"],
];

/** "/usr/bin/env -S uv run --script" -> "uv run --script"; "/usr/bin/python3 -u" -> "python3 -u" */
function interpreter(cmd) {
  const words = cmd.trim().split(/\s+/).filter(Boolean);
  if (words.length && /(^|\/)env$/.test(words[0])) {
    words.shift();
    while (words[0]?.startsWith("-") || /^\w+=/.test(words[0] ?? "")) words.shift();
  }
  if (words.length) words[0] = words[0].replace(/^.*\//, "");
  return words.join(" ");
}

function language(cmd) {
  const interp = interpreter(cmd);
  for (const [re, lang, ext] of LANGS) if (re.test(interp)) return { lang, ext };
  return undefined;
}

/** The strings in a piece of just source ('...' or "..."), in order. */
const strings = (text) => [...text.matchAll(/(['"])((?:\\.|(?!\1).)*)\1/g)].map((m) => m[2]);

function parenDepth(line) {
  let depth = 0;
  line.replace(/'[^']*'|"(?:\\.|[^"\\])*"|`[^`]*`|#.*$/g, "").replace(/[()]/g, (c) => (depth += c === "(" ? 1 : -1, c));
  return depth;
}

/** {{ ... }} spans on a line (not {{{{ escapes), as column ranges. Unclosed ones run to the end. */
function holes(line, lineNo) {
  const out = [];
  const re = /\{\{\{\{|\{\{/g;
  let m;
  while ((m = re.exec(line))) {
    if (m[0].length === 4) continue;
    const close = line.indexOf("}}", m.index + 2);
    const end = close < 0 ? line.length : close + 2;
    out.push({ line: lineNo, start: m.index, end });
    re.lastIndex = end;
  }
  return out;
}

const SETTING = /^set\s+script-interpreter\s*:=\s*(.*)$/;

function parseScripts(lines) {
  const scripts = [];
  const files = new Set();
  let attrs = "";
  // Settings apply to the whole file wherever they are written, so find this one first.
  let scriptInterpreter = "sh -eu"; // just's default for [script] recipes
  for (const line of lines) {
    const setting = SETTING.exec(line);
    const items = setting && strings(setting[1]);
    if (items?.length) scriptInterpreter = items.join(" ");
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (SETTING.test(line)) continue;
    if (line.startsWith("[")) { attrs += " " + line; continue; }
    if (/^#/.test(line) || /^\s*$/.test(line)) continue;
    const header = new RegExp(`^@?(${NAME})`).exec(line);
    if (!header || NOT_RECIPE.test(line)) { attrs = ""; continue; }

    // Header may continue over lines with `\` or open parentheses.
    let depth = parenDepth(line), last = i;
    while (last + 1 < lines.length && (/\\$/.test(lines[last]) || depth > 0)) depth += parenDepth(lines[++last]);
    if (KEYWORD.test(line) && !hasRecipeColon(lines.slice(i, last + 1).join(" "))) { attrs = ""; continue; }
    i = last;

    let start = i + 1, end = start;
    for (let j = start; j < lines.length && /^(?:[ \t]|$)/.test(lines[j]); j++) if (lines[j].trim()) end = j + 1;
    const body = lines.slice(start, end);
    const first = body.find((l) => l.trim());
    const recipeAttrs = attrs;
    attrs = "";
    i = Math.max(i, end - 1);
    if (!first) continue;

    let cmd;
    const shebang = first.trim().startsWith("#!");
    if (shebang) {
      cmd = first.trim().slice(2);
      while (body[0] !== undefined && !body[0].trim()) { body.shift(); start++; }
    } else {
      // Look for the attribute name outside strings, so [doc('a script')] doesn't count.
      const masked = recipeAttrs.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, (m) => "\0".repeat(m.length));
      const at = masked.search(/\bscript\b/);
      if (at < 0) continue; // line-by-line recipe: each line is a separate shell command
      // [script], [script('cmd', 'arg')] or [script: 'cmd']
      const arg = /^script\s*(?:\(([^)]*)\)|:\s*((['"]).*?\3))?/.exec(recipeAttrs.slice(at));
      // The command and its arguments are separate strings: [script('uv', 'run', '--script')].
      cmd = strings(arg[1] ?? arg[2] ?? "").join(" ") || scriptInterpreter;
    }
    const lang = language(cmd);
    if (!lang) continue;

    const indent = Math.min(...body.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length));
    // Recipes may share a name ([linux] and [macos] variants); `file` is unique within the justfile.
    let file = header[1];
    for (let n = 2; files.has(file); n++) file = `${header[1]}_${n}`;
    files.add(file);
    scripts.push({
      name: header[1], file, ...lang, start, end, indent, shebang,
      holes: body.flatMap((l, k) => holes(l, start + k)),
    });
  }
  return scripts;
}

module.exports = { parseScripts, interpreter, language };
