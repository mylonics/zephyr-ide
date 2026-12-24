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
import * as yaml from "js-yaml";

import {
    analyzeWestManifest,
    addAllowlistEntries,
    removeAllowlistEntry,
    setProjectRevision,
} from "../setup_utilities/west-manifest";

const MINIMAL = [
    "# Example manifest — keep this comment",
    "manifest:",
    "  remotes:",
    "    - name: zephyrproject-rtos",
    "      url-base: https://github.com/zephyrproject-rtos",
    "  projects:",
    "    - name: zephyr",
    "      remote: zephyrproject-rtos",
    "      revision: v4.3.0 # pinned",
    "      import:",
    "        # only the HALs we need",
    "        name-allowlist:",
    "          - cmsis_6",
    "          - hal_stm32",
    "    - name: my-lib",
    "      url: https://example.com/my-lib",
    "      path: modules/lib/my-lib",
    "  self:",
    "    path: app",
    "",
].join("\n");

function textOf(r: { text: string } | { error: string }): string {
    assert.ok("text" in r, "error" in r ? r.error : "");
    return (r as { text: string }).text;
}

suite("west.yml editor helpers (issue #543)", () => {
    test("analyze summarizes projects, revisions and allowlists", () => {
        const a = analyzeWestManifest(MINIMAL);
        assert.deepStrictEqual(a.errors, []);
        assert.strictEqual(a.projects.length, 2);
        assert.deepStrictEqual(a.projects[0], {
            name: "zephyr", revision: "v4.3.0", source: "zephyrproject-rtos",
            allowlist: ["cmsis_6", "hal_stm32"],
        });
        assert.strictEqual(a.projects[1].path, "modules/lib/my-lib");
    });

    test("analyze reports YAML syntax errors with a line number", () => {
        const a = analyzeWestManifest("manifest:\n  projects:\n    - name: zephyr\n     bad: [\n");
        assert.strictEqual(a.errors.length, 1);
        assert.ok(typeof a.errors[0].line === "number");
    });

    test("analyze reports structural problems", () => {
        assert.match(analyzeWestManifest("foo: 1\n").errors[0].message, /manifest/);
        const dup = analyzeWestManifest([
            "manifest:",
            "  remotes:",
            "    - name: up",
            "      url-base: https://x",
            "  projects:",
            "    - name: a",
            "      remote: up",
            "    - name: a",
            "      remote: missing",
        ].join("\n"));
        const messages = dup.errors.map(e => e.message).join("\n");
        assert.match(messages, /listed more than once/);
        assert.match(messages, /remote 'missing'/);
    });

    test("set revision replaces the value and keeps the trailing comment", () => {
        const out = textOf(setProjectRevision(MINIMAL, "zephyr", "v4.4.0"));
        assert.ok(out.includes("      revision: v4.4.0 # pinned"));
        assert.ok(out.startsWith("# Example manifest — keep this comment"));
        assert.strictEqual(analyzeWestManifest(out).projects[0].revision, "v4.4.0");
    });

    test("set revision adds the key when it is missing", () => {
        const out = textOf(setProjectRevision(MINIMAL, "my-lib", "main"));
        assert.strictEqual(analyzeWestManifest(out).projects[1].revision, "main");
        assert.strictEqual((yaml.load(out) as any).manifest.projects[1].path, "modules/lib/my-lib");
    });

    test("allowlist add/remove edits only the list and keeps comments", () => {
        const added = textOf(addAllowlistEntries(MINIMAL, "zephyr", ["hal_nordic", "hal_stm32"]));
        assert.deepStrictEqual(analyzeWestManifest(added).projects[0].allowlist, ["cmsis_6", "hal_stm32", "hal_nordic"]);
        assert.ok(added.includes("        # only the HALs we need"));
        const removed = textOf(removeAllowlistEntry(added, "zephyr", "hal_stm32"));
        assert.deepStrictEqual(analyzeWestManifest(removed).projects[0].allowlist, ["cmsis_6", "hal_nordic"]);
    });

    test("flow-style allowlists stay on one line", () => {
        const flow = "manifest:\n  projects:\n    - name: zephyr\n      url: https://x\n      import:\n        name-allowlist: [cmsis_6]\n";
        const out = textOf(addAllowlistEntries(flow, "zephyr", ["hal_rpi_pico"]));
        assert.ok(out.includes("name-allowlist: [cmsis_6, hal_rpi_pico]"));
        assert.deepStrictEqual(analyzeWestManifest(out).projects[0].allowlist, ["cmsis_6", "hal_rpi_pico"]);
    });

    test("editing the allowlist of a project that imports everything explains why it can't", () => {
        const all = "manifest:\n  projects:\n    - name: zephyr\n      url: https://x\n      import: true\n";
        const r = addAllowlistEntries(all, "zephyr", ["hal_nordic"]);
        assert.ok("error" in r && /imports every module/.test(r.error));
        assert.strictEqual(analyzeWestManifest(all).projects[0].importsAll, true);
    });

    test("projects listed at the same indent as 'projects:' are found", () => {
        const flat = "manifest:\n  projects:\n  - name: zephyr\n    url: https://x\n    revision: main\n  self:\n    path: app\n";
        const out = textOf(setProjectRevision(flat, "zephyr", "v4.3.0"));
        assert.strictEqual(analyzeWestManifest(out).projects[0].revision, "v4.3.0");
        assert.ok(out.includes("  self:\n    path: app"));
    });
});
