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
import * as fs from "fs";
import * as os from "os";
import * as path from "upath";
import * as vscode from "vscode";
import { readBuildFiles } from "../build_data/build-files";
import { WorkspaceConfig } from "../setup_utilities/types";
import { BuildFilesView } from "../tree_views/BuildFilesView";
import { ConfigItem } from "../tree_views/ProjectConfigView";

suite("Build files", () => {
  const originalQuickPick = vscode.window.showQuickPick;
  let root: string;
  let wsConfig: WorkspaceConfig;

  const write = (file: string, content = "") => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  };
  const absolute = (files: string[]) => files.map(file => path.join(root, file));
  const relative = (files: string[]) => files.map(file => path.relative(root, file));

  /** Writes what CMake and the compiler leave in a build folder. */
  const build = (folder: string, app: string, sources: string[], { kconfig, devicetree }: { kconfig: string[]; devicetree: string[] }, hasBuildInfo = true) => {
    write(`${folder}/compile_commands.json`, JSON.stringify(sources.map(file => ({ directory: root, command: "cc", file: path.join(root, file) }))));
    write(`${folder}/CMakeCache.txt`, [
      `APPLICATION_SOURCE_DIR:PATH=${root}/${app}`, `ZEPHYR_BASE:PATH=${root}/zephyr`, `BOARD_DIR:PATH=${root}/zephyr/boards/acme/apex`,
      `CONF_FILE:STRING=${app === "app" ? "prj.conf" : ""}`, `EXTRA_CONF_FILE:UNINITIALIZED=${absolute(kconfig.slice(2)).join(";")}`,
    ].join("\n"));
    write(`${folder}/zephyr_modules.txt`, `"hal":"${root}/modules/hal":"\${ZEPHYR_HAL_CMAKE_DIR}"\n"unused":"${root}/modules/unused":""\n`);
    const list = (files: string[]) => `    files:\n${absolute(files).map(file => `     - '${file}'\n`).join("")}`;
    if (hasBuildInfo) {
      write(`${folder}/build_info.yml`, `cmake:\n  devicetree:\n${list(devicetree)}  kconfig:\n${list(kconfig)}`);
    }
    write(`${folder}/zephyr/zephyr.dts.pre`, absolute(["zephyr/misc/empty_file.c", devicetree[0], "zephyr/dts/soc.dtsi", ...devicetree])
      .map(file => `# 1 "${file}" 1\n/ { };\n`).join(""));
    for (const output of [".config", "zephyr.dts", "zephyr.elf", "zephyr_pre0.elf", "zephyr.hex", "zephyr.signed.hex", "zephyr.map", "zephyr.stat"]) {
      write(`${folder}/zephyr/${output}`, "x");
    }
  };
  const boardFiles = ["zephyr/boards/acme/apex/apex_defconfig", "zephyr/boards/acme/apex/apex.dts"];
  const sources = [
    "app/src/util.c", "app/src/main.c", "app/src/main.c", "zephyr/kernel/init.c", "zephyr/kernel/sched.c",
    "zephyr/drivers/gpio/gpio.c", "modules/hal/src/hal.c", "app/debug/zephyr/isr_tables.c", "shared/crc.c",
  ];
  const config = {
    kconfig: [boardFiles[0], "app/prj.conf", "app/extra.conf", "app/debug.conf"],
    devicetree: [boardFiles[1], "app/boards/apex.overlay"],
  };

  setup(() => {
    root = path.toUnix(fs.mkdtempSync(path.join(os.tmpdir(), "zide-files-")));
    for (const file of [...sources.filter(file => !file.includes("/debug/")), ...config.kconfig, ...config.devicetree, "app/CMakeLists.txt"]) { write(file); }
    wsConfig = {
      rootPath: root,
      activeProject: "app",
      projects: {
        app: {
          name: "app", relPath: "app", twisterConfigs: {},
          confFiles: { config: [{ path: "app/extra.conf", extra: true }], overlay: [] },
          buildConfigs: {
            debug: {
              name: "debug", board: "apex", relBoardSubDir: "acme/apex", westBuildArgs: ["--sysbuild"], westBuildCMakeArgs: ["-DA=1"],
              confFiles: { config: [{ path: "app/debug.conf", extra: true }], overlay: [] },
            },
          },
        },
      },
      projectStates: { app: { activeBuildConfig: "debug", buildStates: { debug: {} } } },
      activeSetupState: { setupPath: root, zephyrDir: `${root}/zephyr` },
    } as unknown as WorkspaceConfig;
  });

  teardown(async () => {
    (vscode.window as any).showQuickPick = originalQuickPick;
    // VS Code lets go of the folder of a closed file a bit later, and Windows can't delete it before.
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const newView = () => new BuildFilesView({ workspaceState: { get: () => undefined } } as unknown as vscode.ExtensionContext, wsConfig);
  const outline = (items: ConfigItem[], indent = ""): string[] => items.flatMap(item =>
    [`${indent}${String(item.label)}${item.description ? ` | ${String(item.description)}` : ""}`, ...outline(item.children, `${indent}  `)]);
  const find = (label: string, items = newView().getChildren()): ConfigItem | undefined => {
    for (const item of items) {
      const found = item.label === label ? item : find(label, item.children);
      if (found) { return found; }
    }
    return undefined;
  };

  test("the compiled files are grouped by the innermost folder they are in", () => {
    assert.strictEqual(readBuildFiles(path.join(root, "app/debug")), undefined, "before the first build");
    build("app/debug", "app", sources, config);
    const files = readBuildFiles(path.join(root, "app/debug"))!;
    assert.deepStrictEqual(relative(files.application), ["app/src/util.c", "app/src/main.c"]);
    assert.deepStrictEqual(relative(files.zephyr), ["zephyr/kernel/init.c", "zephyr/kernel/sched.c", "zephyr/drivers/gpio/gpio.c"]);
    assert.deepStrictEqual(files.modules.map(({ name, files }) => [name, ...relative(files)]), [["hal", "modules/hal/src/hal.c"]]);
    assert.deepStrictEqual(relative(files.generated), ["app/debug/zephyr/isr_tables.c"]);
    assert.deepStrictEqual(relative(files.other), ["shared/crc.c"]);
    assert.deepStrictEqual(files.outputs.map(file => path.basename(file)), ["zephyr.elf", "zephyr.hex", "zephyr.signed.hex", "zephyr.map"]);

    build("build", "zephyr/samples/hello", ["zephyr/samples/hello/main.c", "zephyr/kernel/init.c"], config);
    assert.deepStrictEqual(relative(readBuildFiles(path.join(root, "build"))!.application), ["zephyr/samples/hello/main.c"], "a sample in the Zephyr folder");
  });

  test("the config files are found with and without build_info.yml", () => {
    build("new", "app", sources, config);
    build("old", "app", sources, config, false);
    for (const folder of ["new", "old"]) {
      const files = readBuildFiles(path.join(root, folder))!;
      assert.deepStrictEqual(relative(files.kconfig), config.kconfig, folder);
      assert.deepStrictEqual(relative(files.devicetree), config.devicetree, folder);
    }
  });

  test("the files are read again after a build, and not while CMake writes them", () => {
    build("app/debug", "app", sources, config);
    const count = () => readBuildFiles(path.join(root, "app/debug"))?.application.length;
    assert.strictEqual(count(), 2);
    build("app/debug", "app", [...sources, "app/src/new.c"], config);
    assert.strictEqual(count(), 3);
    write("app/debug/compile_commands.json", "[{");
    assert.strictEqual(count(), undefined);
  });

  test("the view lists every file of the active build", () => {
    build("app/debug", "app", sources, config);
    assert.deepStrictEqual(outline(newView().getChildren()), [
      "Application | 2",
      "  main.c | src",
      "  util.c | src",
      "  CMakeLists.txt",
      "Kconfig | prj.conf, extra.conf, debug.conf",
      "  apex_defconfig | Board",
      "  prj.conf",
      "  extra.conf | Whole Project",
      "  debug.conf | This Build",
      "  .config | Merged result",
      "Devicetree | apex.overlay",
      "  apex.dts | Board",
      "  apex.overlay | boards",
      "  zephyr.dts | Merged result",
      "Zephyr | 3",
      "  drivers/gpio | 1",
      "    gpio.c",
      "  kernel | 2",
      "    init.c",
      "    sched.c",
      "Modules | 1",
      "  hal | 1",
      "    src | 1",
      "      hal.c",
      "Generated | 1",
      "  zephyr | 1",
      "    isr_tables.c",
      "Other Files | 1",
      "  crc.c | shared",
      "Outputs | .elf .hex .map",
      "  zephyr.elf | 1 KB",
      "  zephyr.hex | 1 KB",
      "  zephyr.signed.hex | 1 KB",
      "  zephyr.map | 1 KB",
      "Build Arguments | --sysbuild -- -DA=1",
    ]);
    const open = newView().getChildren().filter(item => item.collapsibleState === vscode.TreeItemCollapsibleState.Expanded);
    assert.deepStrictEqual(open.map(item => item.label), ["Application"], "the other groups start closed");
  });

  test("before the first build the view shows what is already known", () => {
    assert.deepStrictEqual(outline(newView().getChildren()), [
      "Application",
      "  main.c | src",
      "  CMakeLists.txt",
      "Kconfig | prj.conf, extra.conf, debug.conf",
      "  prj.conf",
      "  extra.conf | Whole Project",
      "  debug.conf | This Build",
      "Devicetree | apex.dts",
      "  apex.dts | Board",
      "Build Arguments | --sysbuild -- -DA=1",
      "Build to list every file",
    ]);
    wsConfig.projects.app.confFiles.config[0].extra = false;
    assert.strictEqual(find("prj.conf"), undefined, "replaced by the file of the project");
  });

  test("a project without a build shows its own files, and adds to the whole project", () => {
    wsConfig.projects.app.buildConfigs = {};
    wsConfig.projectStates.app.activeBuildConfig = undefined;
    assert.deepStrictEqual(outline(newView().getChildren()), [
      "Application", "  main.c | src", "  CMakeLists.txt", "Kconfig | prj.conf, extra.conf", "  prj.conf", "  extra.conf | Whole Project", "Devicetree",
    ]);
    assert.strictEqual(find("Kconfig")?.data.build, undefined);
    wsConfig.activeProject = undefined;
    assert.deepStrictEqual(newView().getChildren(), []);
  });

  test("a file that was added after the build says so, and only added files can be removed", () => {
    build("app/debug", "app", sources, config);
    wsConfig.projects.app.buildConfigs.debug.confFiles.overlay.push({ path: "app/late.overlay", extra: true });
    const late = find("late.overlay")!;
    assert.strictEqual(late.description, "This Build, from the next build on");
    assert.deepStrictEqual(late.data, { project: "app", build: "debug", files: "overlay", file: "app/late.overlay" });
    assert.deepStrictEqual(find("extra.conf")?.data, { project: "app", build: undefined, files: "config", file: "app/extra.conf" });
    assert.deepStrictEqual(["late.overlay", "extra.conf", "prj.conf", "apex.dts", "apex_defconfig"].map(name => find(name)?.contextValue),
      ["configFile", "configFile", undefined, "boardFile", undefined]);
  });

  test("the other images of sysbuild have their own group, without buttons to change them", () => {
    build("app/debug/app", "app", sources.map(file => file.replace("app/debug/", "app/debug/app/")), config);
    build("app/debug/mcuboot", "modules/boot", ["modules/boot/main.c", "zephyr/kernel/init.c"], { kconfig: [boardFiles[0]], devicetree: [boardFiles[1]] });
    const domain = (name: string) => `  - name: ${name}\n    build_dir: ${root}/app/debug/${name}\n`;
    write("app/debug/domains.yaml", `default: app\ndomains:\n${domain("app")}${domain("mcuboot")}`);

    const items = newView().getChildren();
    assert.deepStrictEqual(items.map(item => item.label),
      ["Application", "Kconfig", "Devicetree", "Zephyr", "Modules", "Generated", "Other Files", "Outputs", "mcuboot", "Build Arguments"]);
    const image = find("mcuboot", items)!;
    assert.strictEqual(image.description, "Image, 2 files");
    assert.deepStrictEqual(image.children.map(item => item.label), ["Application", "Kconfig", "Devicetree", "Zephyr", "Outputs"]);

    const all = (list: ConfigItem[]): ConfigItem[] => list.flatMap(item => [item, ...all(item.children)]);
    assert.ok(all([image]).every(item => !item.contextValue));
    const ids = all(items).flatMap(item => item.id ?? []);
    assert.strictEqual(new Set(ids).size, ids.length, "VS Code needs different IDs");
  });

  test("a big application gets folders", () => {
    const many = Array.from({ length: 12 }, (_, index) => `app/src/part${index % 2}/file${index}.c`);
    build("app/debug", "app", many, config);
    assert.deepStrictEqual(find("Application")?.children.map(item => `${String(item.label)} ${String(item.description ?? "")}`.trim()), ["src 12", "CMakeLists.txt"]);
    assert.deepStrictEqual(find("src")?.children.map(item => item.label), ["part0", "part1"]);
  });

  test("a build file can be found by name and opened", async () => {
    build("app/debug", "app", sources, config);
    const shown: string[] = [];
    (vscode.window as any).showQuickPick = async (items: vscode.QuickPickItem[]) => {
      shown.push(...items.map(item => item.kind === vscode.QuickPickItemKind.Separator ? `# ${item.label}` : `${item.label} | ${item.description}`));
      return items.find(item => item.label === "sched.c");
    };
    await newView().openBuildFile();
    assert.deepStrictEqual(shown.filter(row => /^#|main|sched|crc/.test(row)), [
      "# Application", "main.c | app/src", "# Kconfig", "# Devicetree", "# Zephyr", "sched.c | zephyr/kernel", "# Modules", "# Generated",
      "# Other Files", "crc.c | shared", "# Outputs",
    ]);
    assert.strictEqual(vscode.window.activeTextEditor?.document.uri.fsPath, vscode.Uri.file(path.join(root, "zephyr/kernel/sched.c")).fsPath);
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  });
});
