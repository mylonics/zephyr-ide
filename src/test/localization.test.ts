import * as assert from "assert";
import * as fs from "fs";
import * as ts from "typescript";
import * as path from "path";

suite("Localization catalogs", () => {
  const root = path.resolve(__dirname, "../..");
  const read = (name: string) => JSON.parse(fs.readFileSync(path.join(root, name), "utf8"));
  const english: Record<string, string> = read("package.nls.json");
  const localesOf = (dir: string, pattern: RegExp) =>
    fs.readdirSync(path.join(root, dir)).flatMap(file => pattern.exec(file)?.[1] ?? []).sort();
  const locales = localesOf(".", /^package\.nls\.(.+)\.json$/);
  const manifest = (locale: string): Record<string, string> => read(`package.nls.${locale}.json`);
  const bundle = (locale: string): Record<string, string> => read(`l10n/bundle.l10n.${locale}.json`);

  test("every translated locale has both a manifest and a runtime catalog", () => {
    assert.ok(locales.includes("zh-cn"), "expected at least the Simplified Chinese catalog");
    assert.deepStrictEqual(localesOf("l10n", /^bundle\.l10n\.(.+)\.json$/), locales);
  });

  test("every manifest message resolves in English and each locale", () => {
    const manifestText = fs.readFileSync(path.join(root, "package.json"), "utf8");
    const keys = Array.from(manifestText.matchAll(/"%([^%"\n]+)%"/g), match => match[1]);
    assert.ok(keys.length > 0);
    for (const key of keys) { assert.ok(english[key]?.trim(), key); }
    for (const locale of locales) {
      const messages = manifest(locale);
      assert.deepStrictEqual(Object.keys(messages).sort(), Object.keys(english).sort(), locale);
      for (const key of keys) { assert.ok(messages[key]?.trim(), `${locale}: ${key}`); }
    }
  });

  test("the empty views link to the same actions in every locale", () => {
    const links = (message: string) => Array.from(message.matchAll(/\]\(([^)]+)\)/g), match => match[1]);
    const views = Object.keys(english).filter(key => key.endsWith(".welcome"));
    assert.ok(views.length > 0);
    for (const locale of locales) {
      for (const key of views) {
        assert.deepStrictEqual(links(manifest(locale)[key]), links(english[key]), `${locale}: ${key}`);
      }
    }
  });

  test("literal runtime messages match every locale's catalog", () => {
    const used = new Set<string>();
    const files = ts.sys.readDirectory(path.join(root, "src"), [".ts"], ["**/test/**"]);
    for (const file of files) {
      const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
      const panelFunctions = new Set(["panelText"]);
      for (const statement of source.statements) {
        if (!ts.isImportDeclaration(statement)) { continue; }
        const bindings = statement.importClause?.namedBindings;
        if (!bindings || !ts.isNamedImports(bindings)) { continue; }
        for (const item of bindings.elements) {
          if (item.propertyName?.text === "panelText") { panelFunctions.add(item.name.text); }
        }
      }
      function visit(node: ts.Node): void {
        if (ts.isCallExpression(node)) {
          const name = node.expression.getText(source);
          const arg = node.arguments[0];
          if ((panelFunctions.has(name) || /(?:^|\.)l10n\.t$/.test(name)) &&
              arg && ts.isStringLiteralLike(arg)) {
            used.add(arg.text);
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(source);
    }
    for (const locale of locales) {
      const messages = bundle(locale);
      const missing = [...used].filter(message => !messages[message]).sort();
      const unused = Object.keys(messages).filter(message => !used.has(message)).sort();
      assert.deepStrictEqual(missing, [], `${locale}: messages without a translation`);
      assert.deepStrictEqual(unused, [], `${locale}: translations no longer referenced by code`);
    }
  });

  test("runtime translations reference only arguments supplied by the source message", () => {
    for (const locale of locales) {
      for (const [source, translation] of Object.entries(bundle(locale))) {
        assert.ok(translation.trim(), `${locale}: ${source}`);
        for (const placeholder of translation.match(/\{\d+\}/g) ?? []) {
          assert.ok(source.includes(placeholder), `${locale}: ${source} ${placeholder}`);
        }
      }
    }
  });

  test("translations keep the codicons of the source message", () => {
    const icons = (message: string) => (message.match(/\$\([a-z0-9~-]+\)/g) ?? []).sort();
    for (const locale of locales) {
      for (const [source, translation] of Object.entries(bundle(locale))) {
        assert.deepStrictEqual(icons(translation), icons(source), `${locale}: ${source}`);
      }
      for (const [key, translation] of Object.entries(manifest(locale))) {
        assert.deepStrictEqual(icons(translation), icons(english[key] ?? ""), `${locale}: ${key}`);
      }
    }
  });
});
