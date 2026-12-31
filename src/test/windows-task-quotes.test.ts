/*
Copyright 2026 mylonics
Author Rijesh Augustine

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
import * as fs from "fs-extra";
import * as os from "os";
import * as path from "path";
import { executeTaskHelper, quoteForPowerShell } from "../utilities/utils";

suite("Commands in Windows tasks", () => {
  test("double quotes are escaped for PowerShell only", () => {
    const cmd = 'west build "C:/My Files/app"';
    assert.strictEqual(quoteForPowerShell(cmd, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"), '"west build \\"C:/My Files/app\\""');
    assert.strictEqual(quoteForPowerShell(cmd, "C:\\Program Files\\PowerShell\\7\\pwsh.exe"), '"west build \\"C:/My Files/app\\""');
    assert.strictEqual(quoteForPowerShell(cmd, "C:\\Windows\\System32\\cmd.exe"), cmd);
    assert.strictEqual(quoteForPowerShell(cmd, "C:\\Program Files\\Git\\bin\\bash.exe"), cmd);
    assert.strictEqual(quoteForPowerShell("west update", "pwsh"), "west update");
  });

  test("backslashes in front of a quote are doubled", () => {
    assert.strictEqual(quoteForPowerShell('dir "C:\\a b\\" C:\\', "pwsh"), '"dir \\"C:\\a b\\\\\\" C:\\\\"');
  });

  test("a program gets its arguments as they were written", async function () {
    if (process.platform !== "win32") { this.skip(); }
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "zephyr task "));
    try {
      const script = path.join(root, "args.js");
      await fs.writeFile(script, "require('fs').writeFileSync('args.json', JSON.stringify(process.argv.slice(2)));");
      const command = `node "${script}" "C:/My  Files/app" "a;b" '-DCONF_FILE=a.conf;b.conf' "D:\\plain"`;
      assert.strictEqual(await executeTaskHelper("Quotes Test", command, root), true);
      assert.deepStrictEqual(await fs.readJson(path.join(root, "args.json")), ["C:/My  Files/app", "a;b", "-DCONF_FILE=a.conf;b.conf", "D:\\plain"]);
    } finally {
      await fs.remove(root);
    }
  });

  test("a value with a semicolon stays one value", async function () {
    if (process.platform !== "win32") { this.skip(); }
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "zephyr-task-"));
    try {
      // The step that adds Python to PATH joins the entries like this.
      const step = "$u = 'C:\\first'; $p = 'C:\\second'; $u = if ($u) { \"$u;$p\" } else { $p }; Set-Content -Path path.txt $u";
      assert.strictEqual(await executeTaskHelper("Quotes Test", step, root), true);
      assert.strictEqual((await fs.readFile(path.join(root, "path.txt"), "utf8")).trim(), "C:\\first;C:\\second");
    } finally {
      await fs.remove(root);
    }
  });
});
