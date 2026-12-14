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

import { checkPackageAvailable, HostToolsManifest, PlatformPackage } from "../setup_utilities/host_tools";
import manifestData from "../setup_utilities/host-tools-manifest.json";

/** Create an executable that prints `output` whatever arguments it is given. */
function makeFakeTool(dir: string, basename: string, output: string): string {
  if (os.platform() === "win32") {
    const filePath = path.join(dir, `${basename}.cmd`);
    fs.writeFileSync(filePath, `@echo off\r\necho ${output}\r\n`);
    return filePath;
  }
  const filePath = path.join(dir, basename);
  fs.writeFileSync(filePath, `#!/bin/sh\necho '${output}'\n`);
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

function fakeCMake(checkCommand: string): PlatformPackage {
  return {
    name: "CMake",
    package: "cmake",
    check_command: checkCommand,
    min_version: { minimum: "3.28", zephyr: "4.5", upgrade_hint: "Upgrade CMake." },
  };
}

suite("Host Tool Minimum Version Test Suite", () => {
  let tmpDir: string;

  setup(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-tool-min-version-"));
  });

  teardown(() => {
    fs.removeSync(tmpDir);
  });

  test("An older CMake stays available but reports a warning", async () => {
    const cmake = makeFakeTool(tmpDir, "fake-cmake-old", "cmake version 3.22.1");

    const status = await checkPackageAvailable(fakeCMake(cmake));

    assert.strictEqual(status.available, true, "an older CMake still works for older Zephyr releases");
    assert.ok(status.warning, "expected a minimum-version warning");
    assert.ok(status.warning!.includes("3.22.1"), `warning should name the installed version: ${status.warning}`);
    assert.ok(status.warning!.includes("3.28"), `warning should name the minimum: ${status.warning}`);
    assert.ok(status.warning!.includes("4.5"), `warning should name the Zephyr release: ${status.warning}`);
  });

  test("A CMake at or above the minimum reports no warning", async () => {
    for (const version of ["3.28.0", "3.31.6", "4.1.2"]) {
      const cmake = makeFakeTool(tmpDir, `fake-cmake-${version}`, `cmake version ${version}`);
      const status = await checkPackageAvailable(fakeCMake(cmake));
      assert.strictEqual(status.available, true, version);
      assert.strictEqual(status.warning, undefined, `${version} should not warn`);
    }
  });

  test("Output without a version reports no warning", async () => {
    const cmake = makeFakeTool(tmpDir, "fake-cmake-unversioned", "cmake");

    const status = await checkPackageAvailable(fakeCMake(cmake));

    assert.strictEqual(status.available, true);
    assert.strictEqual(status.warning, undefined);
  });

  test("A missing CMake is unavailable, not warned about", async () => {
    const status = await checkPackageAvailable(fakeCMake(path.join(tmpDir, "definitely-not-installed")));

    assert.strictEqual(status.available, false);
    assert.strictEqual(status.warning, undefined);
  });

  test("Every platform's CMake entry declares the same minimum version", () => {
    const manifest = manifestData as HostToolsManifest;
    const cmakeEntries = Object.entries(manifest.platform_packages)
      .flatMap(([manager, packages]) => packages
        .filter(pkg => pkg.name === "CMake")
        .map(pkg => ({ manager, pkg })));

    assert.ok(cmakeEntries.length > 0, "expected CMake entries in the host tools manifest");
    const minimums = new Set(cmakeEntries.map(({ pkg }) => pkg.min_version?.minimum));
    assert.deepStrictEqual([...minimums], ["3.28"], "all CMake entries should share one minimum");
    for (const { manager, pkg } of cmakeEntries) {
      assert.ok(pkg.min_version?.upgrade_hint.trim(), `${manager}: CMake entry needs an upgrade hint`);
    }
  });
});
