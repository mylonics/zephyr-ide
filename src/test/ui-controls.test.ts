/*
Copyright 2024 mylonics

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/


import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";

suite("Shared UI controls", () => {
  const src = path.resolve(__dirname, "..", "..", "src");
  const sources = (dir: string) => fs.readdirSync(path.join(src, dir), { recursive: true, encoding: "utf8" })
    .map(file => path.join(dir, file).split(path.sep).join("/"))
    .filter(file => file.endsWith(".ts") && !file.startsWith("test/"))
    .map(file => ({ file, text: fs.readFileSync(path.join(src, file), "utf8") }));
  const matching = (dir: string, pattern: RegExp) => sources(dir).filter(({ text }) => pattern.test(text)).map(({ file }) => file);

  test("quick picks and input boxes go through multistepQuickPick.ts", () => {
    const allowed = [
      "setup_utilities/west-project-source.ts", // Searches GitHub while the user types.
      "utilities/multistepQuickPick.ts",
    ];
    const users = matching("", /\bwindow\.(?:show|create)(?:QuickPick|InputBox)\b/);
    assert.deepStrictEqual(users.filter(file => !allowed.includes(file)), []);
  });

  test("the commands behind buttons and links exist", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(src, "..", "package.json"), "utf8"));
    const declared = new Set<string>(manifest.contributes.commands.map((entry: { command: string }) => entry.command));
    const text = sources("").map(source => source.text).join("\n");
    const run = Array.from(text.matchAll(/executeCommand(?:<[^>]*>)?\(\s*"(zephyr-ide[\w.-]*)"/g), match => match[1]);
    assert.ok(run.length > 0);
    assert.deepStrictEqual(run.filter(id => !declared.has(id) && !text.includes(`registerCommand("${id}"`)), []);
  });

  test("panels use VS Code Elements for form controls", () => {
    assert.deepStrictEqual(matching("panels", /<(?:input|select)[\s>]/), []);
  });

  test("plain buttons in panels have a shared style", () => {
    const styles = [
      "link-button", "chip", "card-action", "collapsible-header", "tree-toggle",
      "menu-item", "tt-cell", "tt-open", // The Kconfig context menu and the memory table.
    ];
    const css = fs.readdirSync(path.join(src, "panels"), { recursive: true, encoding: "utf8" })
      .filter(file => file.endsWith(".css"))
      .map(file => fs.readFileSync(path.join(src, "panels", file), "utf8")).join("\n");
    for (const style of styles) { assert.ok(css.includes(`.${style}`), style); }
    const offenders = sources("panels").flatMap(({ file, text }) =>
      Array.from(text.matchAll(/<button\s[^>]*/g), match => match[0])
        .filter(tag => !styles.some(style => new RegExp(`class="[^"]*\\b${style}\\b`).test(tag)))
        .map(tag => `${file}: ${tag}`));
    assert.deepStrictEqual(offenders, []);
  });

  test("panels use codicons instead of emoji", () => {
    assert.deepStrictEqual(matching("panels", /[\u{1F000}-\u{1FFFF}\u2600-\u27BF]/u), []);
  });
});
