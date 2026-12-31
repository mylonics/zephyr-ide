/*
Copyright 2026 mylonics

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
import { checkProjectPath, defaultProjectPath, parseRepositoryAddress } from "../setup_utilities/west-project-source";

suite("Adding a west project", () => {
  test("understands git addresses and GitHub links", () => {
    const cases: [string, ReturnType<typeof parseRepositoryAddress>][] = [
      ["https://example.com/group/lib.git", { name: "lib", url: "https://example.com/group/lib.git", revision: undefined }],
      ["  owner/my.lib ", { name: "my.lib", url: "https://github.com/owner/my.lib", revision: undefined }],
      ["git@github.com:owner/hal_x.git", { name: "hal_x", url: "git@github.com:owner/hal_x.git", revision: undefined }],
      ["ssh://git@example.com:2222/lib", { name: "lib", url: "ssh://git@example.com:2222/lib", revision: undefined }],
      ["https://github.com/owner/lib/", { name: "lib", url: "https://github.com/owner/lib", revision: undefined }],
      ["https://github.com/owner/lib/commit/0123abc", { name: "lib", url: "https://github.com/owner/lib", revision: "0123abc" }],
      ["https://github.com/owner/lib/pull/7/commits/0123abc", { name: "lib", url: "https://github.com/owner/lib", revision: "0123abc" }],
      ["https://github.com/owner/lib/tree/feature/one", { name: "lib", url: "https://github.com/owner/lib", revision: "feature/one" }],
      ["https://github.com/owner/lib/releases/tag/v1.0", { name: "lib", url: "https://github.com/owner/lib", revision: "v1.0" }],
    ];
    for (const [input, expected] of cases) { assert.deepStrictEqual(parseRepositoryAddress(input), expected, input); }
    for (const input of ["", "lib", "a b/c", "ext::sh -c id", "/tmp/lib", "--upload-pack=x", "https://example.com/a b"]) {
      assert.strictEqual(parseRepositoryAddress(input), undefined, input);
    }
  });

  test("puts HALs and libraries where Zephyr does", () => {
    assert.strictEqual(defaultProjectPath("hal_acme"), "modules/hal/acme");
    assert.strictEqual(defaultProjectPath("mylib"), "modules/lib/mylib");
  });

  test("refuses folders that west can't use", () => {
    const used = ["zephyr", "modules/lib/a"];
    assert.strictEqual(checkProjectPath("modules/lib/b", used), undefined);
    assert.strictEqual(checkProjectPath("modules/lib/ab", used), undefined);
    for (const folder of ["", "/abs", "C:/x", "../up", "a/../b", "a//b", "a/.", "a b", "modules/lib/a", "Modules/lib/A", "modules/lib/a/sub", "modules"]) {
      assert.ok(checkProjectPath(folder, used), folder);
    }
  });
});
