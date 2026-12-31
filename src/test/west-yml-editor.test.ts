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
import * as fs from "fs-extra";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import * as yaml from "js-yaml";
import { addProject, changeProject, checkWestManifest, manifestProjects, removeProject, setModules, setRevision } from "../panels/workspace_panel/west-manifest";
import { importableModules } from "../setup_utilities/west-module-picker";
import { indentLines, isDirty, keepEdits, onContent, onError, reload, type WestYmlDraft } from "../panels/workspace_panel/west-yml-draft";
import { WorkspacePanel } from "../panels/workspace_panel/WorkspacePanel";

suite("west.yml editor", () => {
  suite("draft", () => {
    const loaded = onContent({ text: "" }, "a\n");
    const edited: WestYmlDraft = { ...loaded, text: "a\nmine\n" };

    test("a panel refresh keeps unsaved edits and they can still be saved", () => {
      const refreshed = onContent(edited, "a\n");
      assert.strictEqual(refreshed.text, "a\nmine\n");
      assert.strictEqual(isDirty(refreshed), true);
      assert.strictEqual(refreshed.onDisk, undefined);
    });

    test("without unsaved edits the editor follows the file", () => {
      assert.deepStrictEqual(onContent(loaded, "b\n"), { saved: "b\n", text: "b\n" });
    });

    test("a change on disk is offered instead of replacing the edits", () => {
      const conflict = onContent(edited, "theirs\n");
      assert.strictEqual(conflict.text, "a\nmine\n");
      assert.strictEqual(conflict.onDisk, "theirs\n");
      assert.deepStrictEqual(reload(conflict), { saved: "theirs\n", text: "theirs\n" });
      assert.deepStrictEqual(keepEdits(conflict), { saved: "theirs\n", text: "a\nmine\n" });
    });

    test("saving, or undoing by hand, leaves nothing to save", () => {
      assert.strictEqual(isDirty(onContent(edited, edited.text)), false);
      assert.strictEqual(isDirty({ ...edited, text: "a\n" }), false);
    });

    test("an error is shown without touching the edits, and clears once the file is back", () => {
      const failed = onError(edited, "gone");
      assert.strictEqual(failed.text, "a\nmine\n");
      const back = onContent(failed, "a\n");
      assert.strictEqual(back.error, undefined);
      assert.strictEqual(back.text, "a\nmine\n");
    });
  });

  suite("indentation", () => {
    const text = "a:\n  - b\n\n    c\nd\n";
    const apply = (from: string, to: string, remove = false) => {
      const change = indentLines(text, text.indexOf(from), text.indexOf(to), remove);
      return text.slice(0, change.from) + change.lines + text.slice(change.to);
    };

    test("Tab indents every selected line and keeps the text", () => {
      assert.strictEqual(apply("- b", "c\n"), "a:\n    - b\n\n      c\nd\n");
      assert.strictEqual(apply("a:", "  - b"), "  a:\n  - b\n\n    c\nd\n", "the line after the selection stays");
    });

    test("Shift+Tab removes one level", () => {
      assert.strictEqual(apply("- b", "d", true), "a:\n- b\n\n  c\nd\n");
      assert.strictEqual(apply("d", "d", true), text);
    });

    test("works at the edges of the file", () => {
      assert.deepStrictEqual(indentLines("\na", 0, 0, false), { from: 0, to: 0, lines: "" });
      assert.deepStrictEqual(indentLines("  a", 3, 3, true), { from: 0, to: 3, lines: "a" });
    });
  });

  suite("checks", () => {
    const manifest = (...projects: string[]) => ["manifest:", "  remotes:", "    - name: up", "      url-base: https://example.com", "  projects:", ...projects, ""].join("\n");
    const issues = (text: string) => checkWestManifest(text).map(({ message, line }) => [line, message]);

    test("valid manifests have no issues", () => {
      for (const text of [
        "manifest:\n  projects:\n  self:\n    path: app\n",
        "manifest:\n  defaults:\n    remote: up\n  remotes:\n    - name: up\n      url-base: https://example.com\n  projects:\n    - name: a\n",
        manifest("    - name: a # comment", "      remote: up", "      import: true", "    - name: 'b'", "      url: https://example.com/b"),
      ]) { assert.deepStrictEqual(issues(text), [], text); }
    });

    test("syntax errors carry the line number", () => {
      const [issue] = checkWestManifest(manifest("    - name: a", "     remote: up"));
      assert.strictEqual(issue.line, 7);
    });

    test("reports what west would reject", () => {
      assert.deepStrictEqual(issues("projects: []\n"), [[undefined, 'The file needs a top-level "manifest:" section.']]);
      assert.deepStrictEqual(issues("manifest:\n  projects:\n    name: a\n"), [[2, '"projects" must be a list.']]);
      assert.deepStrictEqual(issues(manifest("    - remote: up")), [[5, 'Every entry in "projects" needs a name.']]);
      assert.deepStrictEqual(issues(manifest("    - name: a")), [[6, 'Project "a" needs a url or a remote.']]);
      assert.deepStrictEqual(issues(manifest("    - name: a", "      remote: upp")), [[7, 'Remote "upp" is not listed under "remotes".']]);
      assert.deepStrictEqual(issues(manifest("    - name: a", "      remote: up", "      url: https://example.com/a")), [[6, 'Project "a" has both a url and a remote. Use one of them.']]);
      assert.deepStrictEqual(issues(manifest("    - name: a", "      remote: up", "    - name: a", "      remote: up")), [[8, 'Project "a" is listed twice.']]);
      assert.deepStrictEqual(issues("manifest:\n  defaults:\n    remote: gone\n"), [[3, 'Remote "gone" is not listed under "remotes".']]);
    });
  });

  suite("project edits", () => {
    const commented = `# Keep this comment
manifest:
  remotes:
    - name: up
      url-base: https://example.com
  projects:
    - name: zephyr
      remote: up
      revision: v4.4.0   # pinned
      import:
        path-prefix: external
        # only what we need
        name-allowlist:
          - cmsis_6     # core
          - hal_nordic  # nRF52
    - name: my-lib
      url: https://example.com/my-lib
  self:
    path: app
`;

    test("lists projects with their folder, revision and modules", () => {
      assert.deepStrictEqual(manifestProjects(commented), [
        { name: "zephyr", revision: "v4.4.0", source: "up", url: "https://example.com/zephyr", path: "external/zephyr", prefix: "external", modules: ["cmsis_6", "hal_nordic"], importFile: "west.yml" },
        { name: "my-lib", revision: undefined, source: "https://example.com/my-lib", url: "https://example.com/my-lib", path: "my-lib", prefix: undefined, modules: undefined, importFile: undefined },
      ]);
      assert.deepStrictEqual(manifestProjects("manifest: ["), []);
    });

    test("changing a revision touches one line and keeps its comment", () => {
      assert.strictEqual(setRevision(commented, "zephyr", "v4.5.0"), commented.replace("v4.4.0", "v4.5.0"));
    });

    test("a missing revision is added, and quoted when YAML would read a number", () => {
      assert.strictEqual(setRevision(commented, "my-lib", "1234567"),
        commented.replace("    - name: my-lib\n", "    - name: my-lib\n      revision: \"1234567\"\n"));
    });

    test("changing the address switches between url and remote on the same line", () => {
      const fork = { url: "https://example.org/me/zephyr", revision: "my-branch" };
      const forked = commented.replace("remote: up", `url: ${fork.url}`).replace("v4.4.0", "my-branch");
      assert.strictEqual(changeProject(commented, "zephyr", fork), forked);
      assert.strictEqual(changeProject(forked, "zephyr", { url: "https://example.com/zephyr.git", revision: "v4.4.0" }), commented);

      // The other repository has another name on the server.
      const renamed = commented.replace("      remote: up\n", "      repo-path: rtos/zephyr.git\n      remote: up\n");
      assert.strictEqual(manifestProjects(renamed)[0].url, "https://example.com/rtos/zephyr.git");
      assert.strictEqual(changeProject(renamed, "zephyr", fork), forked);

      // A project without a line for its remote.
      const inherited = commented.replace("      remote: up\n", "").replace("  projects:\n", "  defaults:\n    remote: up\n  projects:\n");
      assert.strictEqual(manifestProjects(inherited)[0].url, "https://example.com/zephyr");
      assert.strictEqual(changeProject(inherited, "zephyr", { url: fork.url }), inherited.replace("- name: zephyr\n", `- name: zephyr\n      url: ${fork.url}\n`));
    });

    test("changing the folder leaves the prefix out of the path", () => {
      const moved = changeProject(commented, "zephyr", { path: "external/rtos/zephyr" });
      assert.strictEqual(moved, commented.replace("- name: zephyr\n", "- name: zephyr\n      path: rtos/zephyr\n"));
      assert.strictEqual(manifestProjects(moved!)[0].path, "external/rtos/zephyr");
      assert.strictEqual(changeProject(moved!, "zephyr", { path: "external/zephyr" }), moved!.replace("rtos/zephyr", "zephyr"));
      assert.strictEqual(changeProject(commented, "zephyr", { path: "zephyr" }), undefined);
    });

    test("changing modules keeps the other lines, comments included", () => {
      assert.strictEqual(setModules(commented, "zephyr", ["cmsis_6", "hal_nordic", "hal_stm32"]),
        commented.replace("# nRF52\n", "# nRF52\n          - hal_stm32\n"));
      assert.strictEqual(setModules(commented, "zephyr", ["cmsis_6", "picolibc"]),
        commented.replace("          - hal_nordic  # nRF52\n", "          - picolibc\n"));
    });

    test("inline lists stay inline", () => {
      const inline = commented.replace(/name-allowlist:\n.*\n.*\n/, "name-allowlist: [cmsis_6, hal_nordic] # short\n");
      assert.strictEqual(setModules(inline, "zephyr", ["cmsis_6"]), inline.replace(", hal_nordic", ""));
    });

    test("an edit is refused rather than done wrong", () => {
      const multiline = commented.replace(/name-allowlist:\n.*\n.*\n/, "name-allowlist: [cmsis_6,\n          hal_nordic]\n");
      assert.deepStrictEqual(manifestProjects(multiline)[0].modules, ["cmsis_6", "hal_nordic"]);
      assert.strictEqual(setModules(multiline, "zephyr", ["cmsis_6"]), undefined);
      assert.strictEqual(setModules(commented, "zephyr", []), undefined, "an empty list would import everything");
      assert.strictEqual(setModules(commented, "my-lib", ["a"]), undefined);
      assert.strictEqual(setRevision(commented, "gone", "main"), undefined);
      const both = commented.replace("remote: up\n", "remote: up\n      url: https://example.com/zephyr\n");
      assert.strictEqual(changeProject(both, "zephyr", { url: "https://example.org/zephyr" }), undefined);
      assert.strictEqual(setRevision("manifest: {projects: [{name: a, url: b}]}\n", "a", "main"), undefined);
    });

    test("adds a project after the last one, with a remote that is already there", () => {
      const lib = { name: "lib", url: "https://example.com/lib.git", revision: "main", path: "modules/lib/lib" };
      assert.strictEqual(addProject(commented, lib), commented.replace("  self:\n",
        "    - name: lib\n      remote: up\n      revision: main\n      path: modules/lib/lib\n  self:\n"));
      assert.strictEqual(addProject(commented.replace("  self:", "\n  # The app\n  self:"), { ...lib, url: "git@example.com:a/lib", revision: "1234567" }), commented.replace("  self:\n",
        "    - name: lib\n      url: git@example.com:a/lib\n      revision: \"1234567\"\n      path: modules/lib/lib\n\n  # The app\n  self:\n"));
    });

    test("adds the first project", () => {
      const lib = { name: "lib", url: "https://example.com/lib", revision: "main", path: "lib" };
      const entry = "    - name: lib\n      url: https://example.com/lib\n      revision: main\n      path: lib\n";
      assert.strictEqual(addProject("manifest:\n  projects: [] # none yet\n  self:\n    path: app\n", lib), `manifest:\n  projects: # none yet\n${entry}  self:\n    path: app\n`);
      assert.strictEqual(addProject("manifest:\n  projects:\n  self:\n    path: app\n", lib), `manifest:\n  projects:\n${entry}  self:\n    path: app\n`);
      assert.strictEqual(addProject("manifest: {projects: [{name: a, url: b}]}\n", lib), undefined);
    });

    test("removes a project and leaves its neighbors alone", () => {
      const spaced = commented.replace("    - name: my-lib", "\n    # Shared code\n    - name: my-lib");
      const start = spaced.indexOf("    - name: zephyr");
      const removed = removeProject(spaced, "zephyr");
      assert.strictEqual(removed, spaced.slice(0, start) + spaced.slice(spaced.indexOf("\n    # Shared code")));
      assert.strictEqual(removeProject(removed!, "my-lib"), commented.slice(0, start) + "\n    # Shared code\n  self:\n    path: app\n");
      assert.strictEqual(removeProject(commented, "gone"), commented);
      assert.strictEqual(removeProject("manifest: {projects: [{name: a, url: b}]}\n", "a"), undefined);
    });

    test("every bundled template can be edited", async () => {
      const templates = path.resolve(__dirname, "..", "..", "resources", "west_templates");
      for (const file of await fs.readdir(templates)) {
        // Git can check these out with CRLF. The editor turns that into LF, and back when it saves.
        const text = (await fs.readFile(path.join(templates, file), "utf8")).replace(/\r\n/g, "\n");
        assert.deepStrictEqual(checkWestManifest(text), [], file);
        for (const project of manifestProjects(text)) {
          const changed = setRevision(text, project.name, "main");
          assert.strictEqual(manifestProjects(changed ?? "").find(({ name }) => name === project.name)?.revision, "main", file);
          const change = { url: "https://example.org/fork", path: [project.prefix, "fork"].filter(Boolean).join("/") };
          const { url, path: folder } = manifestProjects(changeProject(text, project.name, change) ?? "").find(({ name }) => name === project.name) ?? {};
          assert.deepStrictEqual({ url, path: folder }, change, file);
          const added = addProject(text, { name: "lib", url: "https://example.com/lib", revision: "main", path: "lib" });
          assert.strictEqual(manifestProjects(added ?? "").at(-1)?.name, "lib", file);
          assert.deepStrictEqual(manifestProjects(removeProject(added!, project.name) ?? "").at(-1)?.name, "lib", file);
          if (!project.modules) { continue; }
          const modules = [...project.modules, "hal_nordic"];
          assert.deepStrictEqual(manifestProjects(setModules(text, project.name, modules) ?? "").find(({ name }) => name === project.name)?.modules, modules, file);
        }
      }
    });

    test("offers the modules a project's own manifest lists, nested allowlists included", () => {
      assert.deepStrictEqual(importableModules(yaml.dump({
        manifest: { projects: [{ name: "zephyr", import: { "name-allowlist": ["hal_nordic", "cmsis_6"] } }, { name: "nrfxlib" }] },
      })), ["cmsis_6", "hal_nordic", "nrfxlib", "zephyr"]);
      assert.deepStrictEqual(importableModules("manifest:\n"), []);
    });
  });

  suite("panel", () => {
    let root: string;
    let manifest: string;
    let panel: any;
    let posted: Record<string, any>[];
    let commands: string[];
    const { executeCommand } = vscode.commands;

    setup(async () => {
      root = await fs.mkdtemp(path.join(os.tmpdir(), "zephyr-west-yml-"));
      manifest = path.join(root, "manifest", "west.yml");
      await fs.outputFile(path.join(root, ".west", "config"), "[manifest]\npath = manifest\nfile = west.yml\n");
      await fs.outputFile(manifest, "manifest:\n  projects: []\n");
      posted = [];
      commands = [];
      panel = Object.create(WorkspacePanel.prototype);
      panel._panel = { webview: { postMessage: async (message: Record<string, any>) => posted.push(message) } };
      panel.currentWsConfig = { rootPath: root, activeSetupState: { setupPath: root, initialized: true } };
      Object.defineProperty(vscode.commands, "executeCommand", {
        value: async (command: string) => { commands.push(command); }, configurable: true, writable: true,
      });
    });

    teardown(async () => {
      Object.defineProperty(vscode.commands, "executeCommand", { value: executeCommand, configurable: true, writable: true });
      panel._westYmlWatcher?.watcher.dispose();
      await fs.remove(root);
    });

    test("a missing file is reported as an error, never as editor text", async () => {
      await fs.remove(manifest);
      await panel.loadWestYmlContent();
      assert.strictEqual(posted.length, 1);
      assert.strictEqual(posted[0].content, undefined);
      assert.match(posted[0].error, /not found/);
    });

    test("saves edits based on the current file, then runs west update", async () => {
      await panel.saveWestYml("manifest:\n  projects: [mine]\n", "manifest:\n  projects: []\n", true);
      assert.strictEqual(await fs.readFile(manifest, "utf8"), "manifest:\n  projects: [mine]\n");
      assert.deepStrictEqual(commands, ["zephyr-ide.west-update"]);
    });

    test("does not overwrite a file that changed after it was loaded", async () => {
      await fs.writeFile(manifest, "manifest:\n  projects: [theirs]\n");
      await panel.saveWestYml("manifest:\n  projects: [mine]\n", "manifest:\n  projects: []\n", true);
      assert.strictEqual(await fs.readFile(manifest, "utf8"), "manifest:\n  projects: [theirs]\n");
      assert.deepStrictEqual(commands, []);
      assert.strictEqual(posted.at(-1)?.content, "manifest:\n  projects: [theirs]\n");
    });

    test("keeps CRLF line endings", async () => {
      await fs.writeFile(manifest, "manifest:\r\n  projects: []\r\n");
      await panel.loadWestYmlContent();
      assert.strictEqual(posted[0].content, "manifest:\n  projects: []\n");
      await panel.saveWestYml("manifest:\n  projects: [mine]\n", posted[0].content, false);
      assert.strictEqual(await fs.readFile(manifest, "utf8"), "manifest:\r\n  projects: [mine]\r\n");
      assert.deepStrictEqual(commands, [], "Save on its own does not run west update");
    });
  });
});
