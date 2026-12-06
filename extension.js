// Hands the bodies of script recipes to whatever language servers are installed (Pylance, Ruff, ...).
// Each script body is written to a hidden "shadow" file with the right extension, opened (not shown)
// so the language servers analyse it, and their diagnostics, hovers, completions, definitions and
// signature help are mapped back onto the justfile. The shadow file keeps the justfile's line numbers:
// lines outside the body are blank and body lines are de-indented, so mapping is a column shift.
"use strict";
const vscode = require("vscode");
const crypto = require("crypto");
const cp = require("child_process");
const fs = require("fs");
const path = require("path");
const { parseScripts } = require("./parse");

const SHADOW_DIR = "shadow";
/** justfile uri string -> { version, scripts: [{ name, lang, ext, start, end, indent, holes, uri }] } */
const state = new Map();
/** shadow uri string -> { just: justfile uri string, open: boolean } */
const shadows = new Map();
let diagnostics;
let storageRoot;

function enabled() {
  return vscode.workspace.getConfiguration("justfile").get("languageServerForwarding", true);
}

function shadowUri(justUri, script) {
  const dir = crypto.createHash("sha1").update(justUri.toString()).digest("hex").slice(0, 12);
  const safe = script.name.replace(/[^A-Za-z0-9_-]/g, "_");
  return vscode.Uri.joinPath(storageRoot, SHADOW_DIR, dir, `justfile_${safe}${script.ext}`);
}

/** Shadow text: same line count as the justfile, only this script's body, de-indented. */
function shadowText(lines, script) {
  const out = new Array(lines.length).fill("");
  for (let i = script.start; i < script.end; i++) {
    let line = lines[i].slice(Math.min(script.indent, lines[i].length - lines[i].trimStart().length));
    // {{ }} becomes underscores of the same length, so columns line up and the code stays parseable.
    for (const h of script.holes.filter((h) => h.line === i))
      line = line.slice(0, h.start - script.indent) + "_".repeat(h.end - h.start) + line.slice(h.end - script.indent);
    out[i] = line;
  }
  if (script.shebang) out[script.start] = ""; // a shebang that isn't on line 1 breaks JS/TS parsers
  return out.join("\n");
}

const pending = new Map();
function scheduleSync(doc, delay = 250) {
  clearTimeout(pending.get(doc.uri.toString()));
  pending.set(doc.uri.toString(), setTimeout(() => sync(doc), delay));
}

async function sync(doc) {
  const key = doc.uri.toString();
  pending.delete(key);
  if (!enabled()) return clear(key);
  const lines = doc.getText().split(/\r?\n/);
  const scripts = parseScripts(lines);
  const old = state.get(key);
  const entry = { version: doc.version, scripts };
  state.set(key, entry);

  const live = new Set();
  await Promise.all(scripts.map(async (s) => {
    s.uri = shadowUri(doc.uri, s);
    live.add(s.uri.toString());
    await writeShadow(s.uri, shadowText(lines, s), key);
  }));
  // Recipes that disappeared or were renamed: forget their shadow files.
  for (const s of old?.scripts ?? []) if (!live.has(s.uri.toString())) forget(s.uri);
  publish(key);
  await lintPython(doc, entry, lines);
  if (state.get(key) === entry) publish(key);
}

// ---- ruff ----------------------------------------------------------------------------------------
// Pylance only reports problems for files shown in an editor tab (unless python.analysis.diagnosticMode
// is "workspace"), so for Python bodies we also run the user's own ruff on each body directly.

// Whole-file rules that are meaningless for a recipe body.
const RUFF_IGNORE = /^(?:D100|D104|INP001|CPY001|EXE\d+|W292|W391|E303|E302|E305)$/;

function ruffPath() {
  const configured = vscode.workspace.getConfiguration("justfile").get("ruffPath");
  if (configured) return configured;
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    const p = path.join(dir, "ruff");
    if (fs.existsSync(p)) return p;
  }
  const ext = vscode.extensions.getExtension("charliermarsh.ruff");
  const bundled = ext && path.join(ext.extensionPath, "bundled", "libs", "bin", "ruff");
  return bundled && fs.existsSync(bundled) ? bundled : undefined;
}

function runRuff(bin, text, stdinFilename, cwd) {
  return new Promise((resolve) => {
    const proc = cp.execFile(bin, ["check", "--output-format=json", "--no-fix", "--quiet", "--stdin-filename", stdinFilename, "-"],
      { cwd, maxBuffer: 16 * 1024 * 1024, timeout: 15000 }, (err, stdout) => {
        try { resolve(JSON.parse(stdout || "[]")); } catch { resolve(err ? [] : []); }
      });
    proc.stdin.end(text);
  });
}

async function lintPython(doc, entry, lines) {
  entry.ruff = [];
  const cfg = vscode.workspace.getConfiguration("justfile");
  if (!cfg.get("ruff", true) || doc.uri.scheme !== "file") return;
  const py = entry.scripts.filter((s) => s.lang === "python");
  const bin = py.length && ruffPath();
  if (!bin) return;
  entry.ruffRan = true;
  const dir = path.dirname(doc.uri.fsPath);
  await Promise.all(py.map(async (s) => {
    // Body only (no padding) so whitespace rules behave; map rows back with s.start.
    const text = shadowText(lines, s).split("\n").slice(s.start, s.end).join("\n") + "\n";
    // A filename next to the justfile makes ruff use the project's own configuration.
    const results = await runRuff(bin, text, path.join(dir, `justfile_${s.name}.py`), dir);
    for (const r of results) {
      if (r.code && RUFF_IGNORE.test(r.code)) continue;
      const range = new vscode.Range(
        r.location.row - 1 + s.start, r.location.column - 1,
        r.end_location.row - 1 + s.start, r.end_location.column - 1);
      if (overlapsHole(s, range)) continue;
      const d = new vscode.Diagnostic(rangeFrom(s, range), r.message,
        r.code ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Error);
      d.source = `Ruff (${s.name})`;
      if (r.code) d.code = r.url ? { value: r.code, target: vscode.Uri.parse(r.url) } : r.code;
      if (r.code === "F401" || r.code === "F841") d.tags = [vscode.DiagnosticTag.Unnecessary];
      entry.ruff.push(d);
    }
  }));
}

async function writeShadow(uri, text, justKey) {
  const existing = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
  if (existing && existing.getText() === text) return;
  await vscode.workspace.fs.writeFile(uri, Buffer.from(text, "utf8"));
  shadows.set(uri.toString(), { just: justKey, open: true });
  const doc = await vscode.workspace.openTextDocument(uri);
  // An already-open document reloads from disk asynchronously; wait for it so forwarded
  // requests (completion right after a keystroke) see the current text.
  for (let i = 0; i < 40 && doc.getText() !== text; i++) await new Promise((r) => setTimeout(r, 25));
}

function forget(uri) {
  shadows.delete(uri.toString());
  vscode.workspace.fs.delete(uri).then(undefined, () => {});
}

function clear(key) {
  for (const s of state.get(key)?.scripts ?? []) forget(s.uri);
  state.delete(key);
  diagnostics.delete(vscode.Uri.parse(key));
}

// ---- mapping -------------------------------------------------------------------------------------

function scriptAt(doc, pos) {
  const entry = state.get(doc.uri.toString());
  if (!entry || !enabled()) return undefined;
  return entry.scripts.find((s) => pos.line >= s.start && pos.line < s.end && !(s.shebang && pos.line === s.start));
}
const toShadow = (s, p) => new vscode.Position(p.line, Math.max(0, p.character - s.indent));
const fromShadow = (s, p) => new vscode.Position(p.line, p.character + s.indent);
const rangeFrom = (s, r) => new vscode.Range(fromShadow(s, r.start), fromShadow(s, r.end));
const inBody = (s, r) => r.start.line >= s.start && r.end.line < s.end;
const overlapsHole = (s, r) => s.holes.some((h) =>
  h.line >= r.start.line && h.line <= r.end.line &&
  (h.line !== r.start.line || h.end > r.start.character + s.indent) &&
  (h.line !== r.end.line || h.start < r.end.character + s.indent));

function publish(key) {
  const entry = state.get(key);
  if (!entry) return;
  const out = [...(entry.ruff ?? [])];
  for (const s of entry.scripts) {
    for (const d of vscode.languages.getDiagnostics(s.uri)) {
      if (!inBody(s, d.range) || overlapsHole(s, d.range)) continue;
      // Already linted by our own ruff run; don't show the Ruff extension's copy twice.
      if (entry.ruffRan && s.lang === "python" && /ruff/i.test(d.source ?? "")) continue;
      const m = new vscode.Diagnostic(rangeFrom(s, d.range), d.message, d.severity);
      m.source = d.source ? `${d.source} (${s.name})` : s.name;
      m.code = d.code;
      m.tags = d.tags;
      out.push(m);
    }
  }
  diagnostics.set(vscode.Uri.parse(key), out);
}

function mapLocation(loc) {
  const uri = loc.targetUri ?? loc.uri;
  const sh = shadows.get(uri.toString());
  if (!sh) return loc;
  const s = state.get(sh.just)?.scripts.find((x) => x.uri.toString() === uri.toString());
  if (!s) return undefined;
  const justUri = vscode.Uri.parse(sh.just);
  if (loc.targetUri) {
    return {
      originSelectionRange: loc.originSelectionRange && rangeFrom(s, loc.originSelectionRange),
      targetUri: justUri,
      targetRange: rangeFrom(s, loc.targetRange),
      targetSelectionRange: loc.targetSelectionRange && rangeFrom(s, loc.targetSelectionRange),
    };
  }
  return new vscode.Location(justUri, rangeFrom(s, loc.range));
}

async function ready(doc) {
  const e = state.get(doc.uri.toString());
  if (!e || e.version !== doc.version || pending.has(doc.uri.toString())) await sync(doc);
}

// ---- forwarded requests --------------------------------------------------------------------------

const providers = {
  async provideHover(doc, pos) {
    let s = scriptAt(doc, pos);
    if (!s) return;
    await ready(doc);
    s = scriptAt(doc, pos);
    const hovers = s && await vscode.commands.executeCommand("vscode.executeHoverProvider", s.uri, toShadow(s, pos));
    if (!hovers?.length) return;
    const h = hovers[0];
    return new vscode.Hover(hovers.flatMap((x) => x.contents), h.range && rangeFrom(s, h.range));
  },

  async provideCompletionItems(doc, pos, _token, ctx) {
    if (!scriptAt(doc, pos)) return;
    await ready(doc);
    const s = scriptAt(doc, pos);
    const list = s && await vscode.commands.executeCommand(
      "vscode.executeCompletionItemProvider", s.uri, toShadow(s, pos), ctx.triggerCharacter);
    if (!list) return;
    for (const item of list.items) {
      if (item.range instanceof vscode.Range) item.range = rangeFrom(s, item.range);
      else if (item.range) item.range = { inserting: rangeFrom(s, item.range.inserting), replacing: rangeFrom(s, item.range.replacing) };
      // Edits elsewhere in the file (e.g. auto-imports at the top) would land outside the recipe.
      item.additionalTextEdits = item.additionalTextEdits
        ?.filter((e) => inBody(s, e.range)).map((e) => new vscode.TextEdit(rangeFrom(s, e.range), e.newText));
      item.command = undefined; // commands target the shadow document
    }
    return new vscode.CompletionList(list.items, list.isIncomplete);
  },

  async provideDefinition(doc, pos) {
    if (!scriptAt(doc, pos)) return;
    await ready(doc);
    const s = scriptAt(doc, pos);
    const locs = s && await vscode.commands.executeCommand("vscode.executeDefinitionProvider", s.uri, toShadow(s, pos));
    return locs?.map(mapLocation).filter(Boolean);
  },

  async provideSignatureHelp(doc, pos, _token, ctx) {
    if (!scriptAt(doc, pos)) return;
    await ready(doc);
    const s = scriptAt(doc, pos);
    return s && vscode.commands.executeCommand(
      "vscode.executeSignatureHelpProvider", s.uri, toShadow(s, pos), ctx.triggerCharacter);
  },
};

// ---- lifecycle -----------------------------------------------------------------------------------

const isJust = (doc) => doc.languageId === "just" && doc.uri.scheme !== "output";

function activate(context) {
  storageRoot = context.storageUri ?? context.globalStorageUri;
  diagnostics = vscode.languages.createDiagnosticCollection("just-embedded");
  const sel = { language: "just" };
  context.subscriptions.push(
    diagnostics,
    vscode.languages.registerHoverProvider(sel, providers),
    vscode.languages.registerCompletionItemProvider(sel, providers, ".", "(", "[", "\"", "'", "/", "@", " "),
    vscode.languages.registerDefinitionProvider(sel, providers),
    vscode.languages.registerSignatureHelpProvider(sel, providers, "(", ","),
    vscode.workspace.onDidOpenTextDocument((d) => isJust(d) && scheduleSync(d, 0)),
    vscode.workspace.onDidChangeTextDocument((e) => isJust(e.document) && scheduleSync(e.document)),
    vscode.workspace.onDidCloseTextDocument((d) => {
      if (isJust(d)) return clear(d.uri.toString());
      // VS Code drops hidden documents after a few minutes; reopen so the servers keep analysing.
      const sh = shadows.get(d.uri.toString());
      if (sh) {
        sh.open = false;
        setTimeout(() => shadows.has(d.uri.toString()) &&
          vscode.workspace.openTextDocument(d.uri).then(() => { sh.open = true; }, () => {}), 100);
      }
    }),
    vscode.languages.onDidChangeDiagnostics((e) => {
      const keys = new Set();
      for (const uri of e.uris) {
        const sh = shadows.get(uri.toString());
        if (sh?.open) keys.add(sh.just); // ignore the "cleared" update that follows a close
      }
      keys.forEach(publish);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("justfile")) vscode.workspace.textDocuments.filter(isJust).forEach((d) => scheduleSync(d, 0));
    }),
    vscode.commands.registerCommand("justfile.openEmbeddedScript", async () => {
      const ed = vscode.window.activeTextEditor;
      const s = ed && scriptAt(ed.document, ed.selection.active);
      if (!s) return vscode.window.showInformationMessage("Put the cursor inside a script recipe body.");
      await ready(ed.document);
      vscode.window.showTextDocument(scriptAt(ed.document, ed.selection.active).uri, { viewColumn: vscode.ViewColumn.Beside, preview: true });
    }),
  );
  vscode.workspace.textDocuments.filter(isJust).forEach((d) => scheduleSync(d, 0));
}

function deactivate() {}

module.exports = { activate, deactivate };
