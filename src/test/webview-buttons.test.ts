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

suite("Webview buttons", () => {
  test("use attributes that <vscode-button> supports", () => {
    const panels = path.resolve(__dirname, "..", "..", "src", "panels");
    const offenders = fs.readdirSync(panels, { recursive: true, encoding: "utf8" })
      .filter(file => file.endsWith(".ts"))
      .filter(file => /<vscode-button[^`]*?\sappearance=/.test(fs.readFileSync(path.join(panels, file), "utf8")));
    assert.deepStrictEqual(offenders, [], "appearance= is ignored: use `secondary` or `icon-only`");
  });
});
