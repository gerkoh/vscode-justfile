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
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(ws, "justfile"));
    await vscode.window.showTextDocument(doc);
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

    // Edit: add a new undefined name and expect a fresh diagnostic.
    const ed = vscode.window.activeTextEditor;
    await ed.edit((e) => e.insert(new vscode.Position(L("missing_name") + 1, 0), "  another_missing\n"));
    const d2 = await waitFor(() => diags().some((g) => /another_missing/.test(g.message)), 30000);
    check("diagnostics follow edits", d2, diags().map((g) => g.message).join(" | ").slice(0, 200));

    if (process.env.E2E_EXPECT_PYLANCE)
      check("Pylance diagnostics forwarded", diags().some((g) => /Pylance/.test(g.source) && /missing_name/.test(g.message)),
        diags().map((g) => g.source).join(","));
  } catch (e) {
    out.error = String(e && e.stack || e);
  }
  fs.writeFileSync(process.env.E2E_OUT, JSON.stringify(out, null, 2));
};
