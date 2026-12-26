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
/** justfile uri string -> { version, scripts: [{ name, file, lang, ext, start, end, indent, holes, uri, text }] } */
const state = new Map();
/** shadow uri string -> { just: justfile uri string, open: boolean } */
const shadows = new Map();
let diagnostics;
let storageRoot;
/** Resolves once shadow files left by an earlier session are gone; every sync waits for it. */
let startup = Promise.resolve();

function enabled() {
  return vscode.workspace.getConfiguration("justfile").get("languageServerForwarding", true);
}

function shadowUri(justUri, script) {
  const dir = crypto.createHash("sha1").update(justUri.toString()).digest("hex").slice(0, 12);
  return vscode.Uri.joinPath(storageRoot, SHADOW_DIR, dir, `justfile_${script.file}${script.ext}`);
}

/** Shadow text: same line count as the justfile, only this script's body, de-indented. */
function shadowText(lines, script) {
  const out = new Array(lines.length).fill("");
  for (let i = script.start; i < script.end; i++) {
    out[i] = lines[i].slice(Math.min(script.indent, lines[i].length - lines[i].trimStart().length));
  }
  // {{ }} becomes underscores of the same length, so columns line up and the code stays parseable.
  for (const h of script.holes) {
    const line = out[h.line];
    out[h.line] = line.slice(0, h.start - script.indent) + "_".repeat(h.end - h.start) + line.slice(h.end - script.indent);
  }
  if (script.shebang) out[script.start] = ""; // a shebang that isn't on line 1 breaks JS/TS parsers
  return out.join("\n");
}

/** justfile uri string -> debounce timer of a sync that has not started */
const pending = new Map();
/** justfile uri string -> promise of the last sync started; syncs of one justfile run one at a time */
const running = new Map();

function scheduleSync(doc, delay = 250) {
  const key = doc.uri.toString();
  clearTimeout(pending.get(key));
  pending.set(key, setTimeout(() => sync(doc), delay));
}

/** Resolves when the shadow files match the document (ruff results follow later). */
function sync(doc) {
  const key = doc.uri.toString();
  clearTimeout(pending.get(key));
  pending.delete(key);
  const p = (running.get(key) ?? startup).then(() => doSync(doc, key))
    .catch((e) => console.error("justfile: sync failed", e))
    .finally(() => { if (running.get(key) === p) running.delete(key); });
  running.set(key, p);
  return p;
}

async function doSync(doc, key) {
  if (doc.isClosed || !enabled()) return clear(key);
  const lines = doc.getText().split(/\r?\n/);
  const scripts = parseScripts(lines);
  const old = state.get(key);
  const oldByUri = new Map((old?.scripts ?? []).map((s) => [s.uri.toString(), s]));
  const entry = { version: doc.version, scripts };
  for (const s of scripts) {
    s.uri = shadowUri(doc.uri, s);
    s.text = shadowText(lines, s);
  }
  state.set(key, entry);

  await Promise.all(scripts.map((s) => writeShadow(s.uri, s.text, key)));
  // The justfile was closed (or forwarding turned off) while writing: take the files away again.
  if (state.get(key) !== entry) return scripts.forEach((s) => forget(s.uri));
  // Recipes that disappeared or were renamed: forget their shadow files.
  const live = new Set(scripts.map((s) => s.uri.toString()));
  for (const [uri, s] of oldByUri) if (!live.has(uri)) forget(s.uri);
  lintPython(doc, key, entry, oldByUri);
}

// ---- ruff ----------------------------------------------------------------------------------------
// Pylance only reports problems for files shown in an editor tab (unless python.analysis.diagnosticMode
// is "workspace"), so for Python bodies we also run the user's own ruff on each body directly.

// Whole-file rules that are meaningless for a recipe body.
const RUFF_IGNORE = /^(?:D100|D104|INP001|CPY001|EXE\d+|W292|W391|E303|E302|E305)$/;
const RUFF_CONFIG = /(?:^|[\\/])(?:pyproject\.toml|\.?ruff\.toml)$/;

/** { bin } once looked up; reset when settings or the installed extensions change. */
let ruffBin;
function ruffPath() {
  if (ruffBin) return ruffBin.bin;
  ruffBin = { bin: findRuff() };
  return ruffBin.bin;
}

function findRuff() {
  const configured = vscode.workspace.getConfiguration("justfile").get("ruffPath");
  if (configured) {
    // A bare command name is left to the system to find; a path that leads nowhere is a mistake.
    if (!path.isAbsolute(configured) || fs.existsSync(configured)) return configured;
    vscode.window.showWarningMessage(`justfile.ruffPath: "${configured}" does not exist, so Python recipes are not linted with ruff.`);
    return undefined;
  }
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    const p = path.join(dir, "ruff");
    if (fs.existsSync(p)) return p;
  }
  const ext = vscode.extensions.getExtension("charliermarsh.ruff");
  const bundled = ext && path.join(ext.extensionPath, "bundled", "libs", "bin", "ruff");
  return bundled && fs.existsSync(bundled) ? bundled : undefined;
}

/** ruff's JSON results, or undefined when it could not run. */
function runRuff(bin, text, stdinFilename, cwd) {
  return new Promise((resolve) => {
    const proc = cp.execFile(bin, ["check", "--output-format=json", "--no-fix", "--quiet", "--stdin-filename", stdinFilename, "-"],
      { cwd, maxBuffer: 16 * 1024 * 1024, timeout: 15000 }, (_err, stdout) => {
        // ruff exits 1 when it finds problems, so the exit code says nothing; the output does.
        try { resolve(JSON.parse(stdout)); } catch { resolve(undefined); }
      });
    proc.stdin.on("error", () => {}); // a missing or crashed ruff closes the pipe; execFile reports it
    proc.stdin.end(text);
  });
}

function ruffDiagnostics(s, results) {
  const out = [];
  for (const r of Array.isArray(results) ? results : []) {
    if (!r.location || !r.end_location) continue; // not tied to a place in the body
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
    out.push(d);
  }
  return out;
}

/** Publishes at once with what is already known, and again when ruff has answered. */
function lintPython(doc, key, entry, oldByUri) {
  const cfg = vscode.workspace.getConfiguration("justfile");
  // ruff needs a real folder to find the project's configuration from (local, or the remote host's).
  const onDisk = doc.uri.scheme === "file" || doc.uri.scheme === "vscode-remote";
  const py = cfg.get("ruff", true) && onDisk ? entry.scripts.filter((s) => s.lang === "python") : [];
  const bin = py.length && ruffPath();
  if (!bin) return publish(key);
  entry.ruffRan = true;
  const dir = path.dirname(doc.uri.fsPath);
  const jobs = [];
  for (const s of py) {
    // Body only (no padding) so whitespace rules behave; rows are mapped back with s.start.
    s.body = s.text.split("\n").slice(s.start, s.end).join("\n") + "\n";
    const prev = oldByUri.get(s.uri.toString());
    if (prev?.ruff && prev.body === s.body) {
      // Unchanged body (the edit was elsewhere in the justfile): same results, new line numbers.
      s.ruff = prev.ruff;
      s.ruffDiagnostics = ruffDiagnostics(s, s.ruff);
      continue;
    }
    s.ruffDiagnostics = prev?.ruffDiagnostics ?? []; // shown until the new results arrive
    // A filename next to the justfile makes ruff use the project's own configuration.
    jobs.push(runRuff(bin, s.body, path.join(dir, `justfile_${s.file}.py`), dir).then((results) => {
      s.ruff = results;
      s.ruffDiagnostics = ruffDiagnostics(s, results ?? []);
    }));
  }
  publish(key);
  if (jobs.length) {
    Promise.all(jobs).then(() => state.get(key) === entry && publish(key))
      .catch((e) => console.error("justfile: ruff failed", e));
  }
}

/** Forget cached ruff answers (its configuration or binary changed) and lint again. */
function relint() {
  ruffBin = undefined;
  for (const entry of state.values()) for (const s of entry.scripts) s.ruff = undefined;
  vscode.workspace.textDocuments.filter(isJust).forEach((d) => scheduleSync(d, 0));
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
  clearTimeout(pending.get(key));
  pending.delete(key);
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
  const out = [];
  for (const s of entry.scripts) {
    if (s.ruffDiagnostics) out.push(...s.ruffDiagnostics);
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

/** Resolves when the shadow files are up to date with the document. */
function ready(doc) {
  const key = doc.uri.toString();
  const e = state.get(key);
  if (!e || e.version !== doc.version || pending.has(key)) return sync(doc);
  return running.get(key); // a sync of this version may still be writing its files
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

// Not the read-only copies behind diff views and the like (git:, output:, ...).
const isJust = (doc) => doc.languageId === "just" && /^(?:file|untitled|vscode-remote)$/.test(doc.uri.scheme);

function activate(context) {
  storageRoot = context.storageUri ?? context.globalStorageUri;
  // Shadow files of justfiles that were still open when the window last closed. Workspace storage
  // belongs to this window alone; the global fallback may be in use by another window.
  if (context.storageUri)
    startup = Promise.resolve(vscode.workspace.fs.delete(vscode.Uri.joinPath(storageRoot, SHADOW_DIR), { recursive: true })).catch(() => {});
  diagnostics = vscode.languages.createDiagnosticCollection("just-embedded");
  const sel = { language: "just" };
  context.subscriptions.push(
    diagnostics,
    // VS Code only reloads an open document from disk when something watches its folder, and
    // nothing watches extension storage: without this the servers keep the first text they saw.
    vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.joinPath(storageRoot, SHADOW_DIR), "**")),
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
      if (e.affectsConfiguration("justfile")) relint();
    }),
    vscode.workspace.onDidSaveTextDocument((d) => RUFF_CONFIG.test(d.uri.path) && relint()),
    vscode.extensions.onDidChange(() => { ruffBin = undefined; }),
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
