// Finds script recipes in a justfile: recipes whose body runs as one script (a `#!` first line,
// `[script('cmd')]`, or `[script]`), as opposed to line-by-line shell recipes.
"use strict";

const NAME = "[A-Za-z_][A-Za-z0-9_-]*";
const NOT_RECIPE = new RegExp(`^(?:(?:set|alias|import|mod|export|unexport)[\\s?]|${NAME}\\s*:?=(?!=)|#|\\[|\\s|$)`);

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

/** Strings in just: '...', "...", ''' ''', """ """ - first list item or plain value. */
function firstString(text) {
  const m = /(['"])((?:\\.|(?!\1).)*)\1/.exec(text);
  return m ? m[2] : undefined;
}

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

function parseScripts(lines) {
  const scripts = [];
  let attrs = "";
  let scriptInterpreter = "sh -eu"; // just's default for [script] recipes
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const setting = /^set\s+script-interpreter\s*:=\s*(.*)$/.exec(line);
    if (setting) {
      const items = [...setting[1].matchAll(/(['"])((?:\\.|(?!\1).)*)\1/g)].map((m) => m[2]);
      if (items.length) scriptInterpreter = items.join(" ");
      continue;
    }
    if (line.startsWith("[")) { attrs += " " + line; continue; }
    if (/^#/.test(line) || /^\s*$/.test(line)) continue;
    const header = new RegExp(`^@?(${NAME})`).exec(line);
    if (!header || NOT_RECIPE.test(line)) { attrs = ""; continue; }

    // Header may continue over lines with `\` or open parentheses.
    let depth = parenDepth(line);
    while (i + 1 < lines.length && (/\\$/.test(lines[i]) || depth > 0)) depth += parenDepth(lines[++i]);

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
      const script = at < 0 ? null : /^script\s*(\(([^)]*)\))?/.exec(recipeAttrs.slice(at));
      if (!script) continue; // line-by-line recipe: each line is a separate shell command
      cmd = script[1] ? firstString(script[2]) ?? scriptInterpreter : scriptInterpreter;
    }
    const lang = language(cmd);
    if (!lang) continue;

    const indent = Math.min(...body.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length));
    scripts.push({
      name: header[1], ...lang, start, end, indent, shebang,
      holes: body.flatMap((l, k) => holes(l, start + k)),
    });
  }
  return scripts;
}

module.exports = { parseScripts, interpreter, language };
