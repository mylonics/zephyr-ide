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
import * as path from "upath";

import { deletableBuildFolder, getBuildFolder, ProjectConfig } from "../project_utilities/project";
import type { BuildConfig } from "../project_utilities/build_selector";
import type { WorkspaceConfig } from "../setup_utilities/types";

function makeWs(rootPath: string): WorkspaceConfig {
  return { rootPath } as unknown as WorkspaceConfig;
}

function makeProject(relPath: string): ProjectConfig {
  return {
    name: path.basename(relPath),
    relPath,
    buildConfigs: {},
    confFiles: { config: [], overlay: [] },
    twisterConfigs: {},
  };
}

function makeBuild(name: string, relPath?: string): BuildConfig {
  return { name, relPath } as unknown as BuildConfig;
}

suite("getBuildFolder Test Suite", () => {
  test("defaults to project relPath + build name when relPath is absent", () => {
    const ws = makeWs("/workspace");
    const project = makeProject("apps/sensors/accel_polling");
    const build = makeBuild("build/nrf52840dk/nrf52840");
    assert.strictEqual(
      getBuildFolder(ws, project, build),
      path.join("/workspace", "apps/sensors/accel_polling", "build/nrf52840dk/nrf52840"),
    );
  });

  test("uses build relPath relative to workspace root when set", () => {
    const ws = makeWs("/workspace");
    const project = makeProject("apps/sensors/accel_polling");
    const build = makeBuild("my_build", "build/nrf52840dk/nrf52840");
    assert.strictEqual(
      getBuildFolder(ws, project, build),
      path.join("/workspace", "build/nrf52840dk/nrf52840"),
    );
  });

  test("build relPath can point outside the project folder", () => {
    const ws = makeWs("/workspace");
    const project = makeProject("apps/sensors/accel_polling");
    const build = makeBuild("custom_name", "shared_builds/accel");
    assert.strictEqual(
      getBuildFolder(ws, project, build),
      path.join("/workspace", "shared_builds/accel"),
    );
  });

  test("falls back to name-based path when relPath is empty string", () => {
    const ws = makeWs("/workspace");
    const project = makeProject("apps/myapp");
    const build = makeBuild("build/debug", "");
    // empty string is falsy — should fall back to default
    assert.strictEqual(
      getBuildFolder(ws, project, build),
      path.join("/workspace", "apps/myapp", "build/debug"),
    );
  });

  test("falls back to default when relPath is an absolute path", () => {
    const ws = makeWs("/workspace");
    const project = makeProject("apps/myapp");
    const build = makeBuild("my_build", "/absolute/build/path");
    // absolute relPath is not allowed — should fall back to default
    assert.strictEqual(
      getBuildFolder(ws, project, build),
      path.join("/workspace", "apps/myapp", "my_build"),
    );
  });

  test("falls back to default when relPath escapes the workspace root via ../", () => {
    const ws = makeWs("/workspace");
    const project = makeProject("apps/myapp");
    const build = makeBuild("my_build", "../../outside");
    // path.resolve('/workspace', '../../outside') => '/outside', escaping root
    assert.strictEqual(
      getBuildFolder(ws, project, build),
      path.join("/workspace", "apps/myapp", "my_build"),
    );
  });

  test("allows relPath with internal .. that still stays within workspace root", () => {
    const ws = makeWs("/workspace");
    const project = makeProject("apps/myapp");
    const build = makeBuild("my_build", "apps/../shared_builds/out");
    // resolves to /workspace/shared_builds/out — still within root
    assert.strictEqual(
      getBuildFolder(ws, project, build),
      path.resolve("/workspace", "shared_builds/out"),
    );
  });

  test("handles Windows-style backslash separators in relPath", () => {
    // Users may store relPath with backslashes in zephyr-ide.json on Windows;
    // upath.toUnix() converts them so the path resolves correctly on all platforms.
    const ws = makeWs("/workspace");
    const project = makeProject("apps/myapp");
    const build = makeBuild("my_build", "shared_builds\\nrf52840");
    assert.strictEqual(
      getBuildFolder(ws, project, build),
      path.resolve("/workspace", "shared_builds/nrf52840"),
    );
  });

  test("falls back to default when relPath resolves to the workspace root", () => {
    const ws = makeWs("/workspace");
    const project = makeProject("apps/myapp");

    for (const relPath of [".", "apps/.."]) {
      const build = makeBuild("my_build", relPath);
      assert.strictEqual(
        getBuildFolder(ws, project, build),
        path.join("/workspace", "apps/myapp", "my_build"),
      );
    }
  });
});

suite("deletableBuildFolder Test Suite", () => {
  let root: string;

  setup(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "zide-remove-build-")); });
  teardown(() => { fs.removeSync(root); });

  function workspace(builds: Record<string, string | undefined>): WorkspaceConfig {
    const project = makeProject("app");
    for (const [name, relPath] of Object.entries(builds)) {
      project.buildConfigs[name] = makeBuild(name, relPath);
    }
    return { rootPath: root, projects: { app: project } } as unknown as WorkspaceConfig;
  }

  test("offers a configured build folder", () => {
    fs.outputFileSync(path.join(root, "app", "b1", "CMakeCache.txt"), "");
    assert.strictEqual(deletableBuildFolder(workspace({ b1: undefined }), "app", "b1"), path.join(root, "app", "b1"));
  });

  test("never offers a folder that is not a CMake build folder", () => {
    // A build relPath pointing at the project's sources.
    fs.outputFileSync(path.join(root, "app", "CMakeLists.txt"), "");
    assert.strictEqual(deletableBuildFolder(workspace({ b1: "app" }), "app", "b1"), undefined);
    assert.strictEqual(deletableBuildFolder(workspace({ b2: undefined }), "app", "b2"), undefined, "missing folder");
  });

  test("does not offer a folder another build uses", () => {
    fs.outputFileSync(path.join(root, "out", "CMakeCache.txt"), "");
    assert.strictEqual(deletableBuildFolder(workspace({ b1: "out", b2: "out" }), "app", "b1"), undefined);
  });
});
