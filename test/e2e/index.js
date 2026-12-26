// End-to-end check inside a real VS Code with the installed language servers (run by test/e2e.sh).
const vscode = require("vscode");
const fs = require("fs");
const path = require("path");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 90000) {
  const t = Date.now();
  for (;;) {
    const v = await fn();
    if (v || Date.now() - t > ms) return v;
    await sleep(500);
  }
}

exports.run = async function () {
  const out = { checks: [] };
  const check = (name, ok, detail) => out.checks.push({ name, ok: !!ok, detail });
  try {
    const ws = vscode.workspace.workspaceFolders[0].uri;
    const os_ = require("os");
    if (process.env.E2E_PROBES) {
    const probe = async (label, uri, show) => {
      await vscode.workspace.fs.writeFile(uri, Buffer.from("import sys\nprobe_missing\n"));
      const pd = await vscode.workspace.openTextDocument(uri);
      if (show) await vscode.window.showTextDocument(pd, { preview: false });
      return [label, uri, pd];
    };
    const probes = [
      await probe("ws-hidden", vscode.Uri.joinPath(ws, "sub", "a.py"), false),
      await probe("tmp-hidden", vscode.Uri.file(path.join(os_.tmpdir(), "probe-b-" + Date.now() + ".py")), false),
      await probe("tmp-shown", vscode.Uri.file(path.join(os_.tmpdir(), "probe-c-" + Date.now() + ".py")), true),
    ];
    await sleep(25000);
    out.probes = probes.map(([l, u]) => `${l}: ${vscode.languages.getDiagnostics(u).map((g) => `[${g.source}] ${g.message}`).join(" | ")}`);
    }
    // Opened the way a user does (no API reference that would keep the document alive after its tab closes).
    await vscode.commands.executeCommand("vscode.open", vscode.Uri.joinPath(ws, "justfile"));
    const doc = vscode.window.activeTextEditor.document;
    check("language is just", doc.languageId === "just", doc.languageId);
    const lines = doc.getText().split("\n");
    const L = (s) => lines.findIndex((l) => l.includes(s));
    const diags = () => vscode.languages.getDiagnostics(doc.uri);

    const d = await waitFor(() => { const x = diags(); return x.some((g) => /missing_name/.test(g.message)) && x; }, 40000);
    out.all = vscode.languages.getDiagnostics().map(([u, ds]) => `${u.toString().slice(-40)}: ${ds.map((g) => `${g.range.start.line} [${g.source}] ${g.message}`).join(" | ")}`);
    out.docs = vscode.workspace.textDocuments.map((t) => `${t.languageId} ${t.uri.toString().slice(-50)}`);
    out.diagnostics = (d || diags()).map((g) => `${g.range.start.line}:${g.range.start.character}-${g.range.end.character} [${g.source}] ${g.message}`);
    check("undefined name reported on the right line+column", d && d.some((g) => g.range.start.line === L("missing_name") && g.range.start.character === lines[L("missing_name")].indexOf("missing_name")));
    check("no diagnostics on {{ }} placeholders", d && !d.some((g) => lines[g.range.start.line].slice(g.range.start.character, g.range.end.character).includes("{{")));
    check("nothing from line-by-line recipes", d && !d.some((g) => g.range.start.line > L("lw:") && g.range.start.line < L("sb:")));
    check("shebang python recipe analysed too", d && d.some((g) => g.range.start.line === L("shebang_missing")));
    check("same-named recipes are analysed separately", d && ["dup_linux_missing", "dup_macos_missing"].every((n) => d.some((g) => g.range.start.line === L(n) && g.message.includes(n))));

    const osLine = L("os.path"), osCol = lines[osLine].indexOf("os.path");
    // The language server may still be starting: retry until it answers.
    const hover = await waitFor(async () => {
      const h = await vscode.commands.executeCommand("vscode.executeHoverProvider", doc.uri, new vscode.Position(osLine, osCol + 1));
      return h?.length && h;
    }, 120000);
    const htext = (hover || []).flatMap((h) => h.contents.map((c) => c.value ?? String(c))).join(" ");
    check("hover forwarded", /module|os/.test(htext), htext.slice(0, 120));

    const comp = await vscode.commands.executeCommand("vscode.executeCompletionItemProvider", doc.uri, new vscode.Position(osLine, osCol + 3), ".");
    const labels = (comp?.items || []).map((i) => i.label.label ?? i.label);
    check("completion after os. forwarded", labels.includes("path"), labels.slice(0, 8).join(","));

    const useLine = L("print(total)"), useCol = lines[useLine].indexOf("total");
    const defs = await vscode.commands.executeCommand("vscode.executeDefinitionProvider", doc.uri, new vscode.Position(useLine, useCol + 1));
    const def = defs?.[0];
    const defUri = def && (def.targetUri ?? def.uri), defRange = def && (def.targetSelectionRange ?? def.targetRange ?? def.range);
    check("definition maps back into the justfile", defUri?.toString() === doc.uri.toString() && defRange.start.line === L("total = "),
      defUri && `${defUri.toString()} ${defRange?.start.line}:${defRange?.start.character}`);

    // Two recipes named `dup`: each needs its own shadow file for requests to reach the right body.
    for (const name of ["dup_total", "dup_other"]) {
      const line = L(`print(${name})`);
      const found = await vscode.commands.executeCommand("vscode.executeDefinitionProvider", doc.uri, new vscode.Position(line, lines[line].indexOf(name) + 1));
      const range = found?.[0] && (found[0].targetSelectionRange ?? found[0].targetRange ?? found[0].range);
      check(`definition of ${name} in one of two same-named recipes`, range?.start.line === L(`${name} = `), range && range.start.line);
    }

    // Edit: add a new undefined name and expect a fresh diagnostic.
    const ed = vscode.window.activeTextEditor;
    await ed.edit((e) => e.insert(new vscode.Position(L("missing_name") + 1, 0), "  another_missing\n"));
    const d2 = await waitFor(() => diags().some((g) => /another_missing/.test(g.message)), 30000);
    check("diagnostics follow edits", d2, diags().map((g) => g.message).join(" | ").slice(0, 200));

    // A request that arrives while a sync is running (the debounce is 250 ms) must wait for it.
    for (const [i, delay] of [0, 200, 260, 300, 400].entries()) {
      const at = L("print(total)") + 1 + i;
      await ed.edit((e) => e.insert(new vscode.Position(at, 0), "  os.\n"));
      await sleep(delay);
      const c = await vscode.commands.executeCommand("vscode.executeCompletionItemProvider", doc.uri, new vscode.Position(at, 5), ".");
      const got = (c?.items || []).map((x) => x.label.label ?? x.label);
      check(`completion ${delay} ms after an edit sees the edit`, got.includes("path"), got.slice(0, 5).join(","));
    }

    if (process.env.E2E_STALE) check("shadow files of an earlier session are removed at startup", !fs.existsSync(process.env.E2E_STALE));

    // Closing the justfile takes its shadow files away.
    const shadowFiles = vscode.workspace.textDocuments.map((t) => t.uri.fsPath).filter((f) => f.includes(`${path.sep}shadow${path.sep}`));
    await ed.document.save();
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    const gone = await waitFor(() => vscode.workspace.textDocuments.every((t) => t.uri.toString() !== doc.uri.toString()) && shadowFiles.every((f) => !fs.existsSync(f)), 20000);
    check("closing the justfile removes its shadow files", shadowFiles.length >= 4 && gone, `${shadowFiles.length} files, left: ${shadowFiles.filter((f) => fs.existsSync(f)).length}`);
    if (process.env.E2E_PLANT && shadowFiles.length) {
      // For the next run: a file as an earlier session would have left it.
      const stale = path.join(path.dirname(path.dirname(shadowFiles[0])), "stale", "justfile_old.py");
      fs.mkdirSync(path.dirname(stale), { recursive: true });
      fs.writeFileSync(stale, "x = 1\n");
      fs.writeFileSync(process.env.E2E_PLANT, stale);
    }

    if (process.env.E2E_EXPECT_PYLANCE)
      check("Pylance diagnostics forwarded", diags().some((g) => /Pylance/.test(g.source) && /missing_name/.test(g.message)),
        diags().map((g) => g.source).join(","));
  } catch (e) {
    out.error = String(e && e.stack || e);
  }
  fs.writeFileSync(process.env.E2E_OUT, JSON.stringify(out, null, 2));
};
