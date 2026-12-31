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
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

import { parseWestProjects, readRemoteRevision, readWestCheckouts } from "../setup_utilities/modules";
import { pickWestProjects } from "../setup_utilities/west-module-picker";
import { startWestUpdate } from "../setup_utilities/west-operations";

suite("West projects", () => {
    test("reads the projects west lists and whether they are downloaded", () => {
        assert.deepStrictEqual(parseWestProjects([
            "WARNING: zephyr | is out of date",
            "manifest|cloned|HEAD|west-manifest",
            "zephyr|cloned|v4.5.0|https://example.com/zephyr|external/zephyr",
            "hal_nxp|not-cloned|0f7ab2a5b1d3|https://example.com/hal_nxp|external/modules/hal/nxp\r",
            "$(touch x)|cloned|main|https://example.com/x|modules/x",
            "",
        ]), [
            { name: "zephyr", path: "external/zephyr", url: "https://example.com/zephyr", revision: "v4.5.0", downloaded: true },
            { name: "hal_nxp", path: "external/modules/hal/nxp", url: "https://example.com/hal_nxp", revision: "0f7ab2a5b1d3", downloaded: false },
        ]);
    });

    test("refuses a second update in the same workspace until the first has ended", () => {
        const original = vscode.window.showWarningMessage;
        const warnings: string[] = [];
        (vscode.window as any).showWarningMessage = async (message: string) => { warnings.push(message); };
        try {
            const ended = startWestUpdate("/tmp/ws");
            assert.ok(ended);
            assert.strictEqual(startWestUpdate("/tmp/ws/"), undefined);
            assert.strictEqual(warnings.length, 1);
            startWestUpdate("/tmp/other")?.();

            ended();
            const next = startWestUpdate("/tmp/ws");
            assert.ok(next);
            ended();
            assert.strictEqual(startWestUpdate("/tmp/ws"), undefined, "ending the first one twice doesn't end the next one");
            next();
        } finally {
            (vscode.window as any).showWarningMessage = original;
        }
    });

    test("offers missing modules first and returns the picked names", async () => {
        const original = vscode.window.showQuickPick;
        let shown: vscode.QuickPickItem[] = [];
        (vscode.window as any).showQuickPick = async (items: vscode.QuickPickItem[]) => {
            shown = items;
            return items.filter(item => item.label === "hal_nxp");
        };
        try {
            const picked = await pickWestProjects([
                { name: "zephyr", path: "zephyr", url: "", revision: "v4.5.0", downloaded: true },
                { name: "hal_nxp", path: "modules/hal/nxp", url: "", revision: "0123456789abcdef0123456789abcdef01234567", downloaded: false },
                { name: "cmsis", path: "modules/hal/cmsis", url: "", revision: "main", downloaded: true },
            ]);

            assert.deepStrictEqual(picked, ["hal_nxp"]);
            assert.deepStrictEqual(shown.filter(item => item.kind !== vscode.QuickPickItemKind.Separator).map(item => [item.label, item.description]), [
                ["hal_nxp", "0123456789 · modules/hal/nxp"],
                ["cmsis", "main · modules/hal/cmsis"],
                ["zephyr", "v4.5.0 · zephyr"],
            ]);
        } finally {
            (vscode.window as any).showQuickPick = original;
        }
    });

    test("compares the checked out commit with the manifest and the server", async function () {
        this.timeout(20000);
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "zide-west-modules-"));
        const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgSign=false", "-c", "tag.gpgSign=false", ...args], { cwd: path.join(root, "mod"), encoding: "utf8" }).trim();
        try {
            fs.mkdirSync(path.join(root, "mod"));
            git("init", "-q");
            git("commit", "-q", "--allow-empty", "-m", "first");
            git("tag", "-a", "v1", "-m", "v1");
            const first = git("rev-parse", "HEAD");
            git("commit", "-q", "--allow-empty", "-m", "second");
            const second = git("rev-parse", "HEAD");
            const read = async (revision: string, downloaded = true) => {
                const [{ head, matches }] = await readWestCheckouts(root, [{ name: "mod", path: "mod", url: "", revision, downloaded }]);
                return { head, matches };
            };

            // On a branch, as after `git checkout -b`.
            assert.deepStrictEqual(await read(second), { head: second, matches: true });
            // West leaves a detached HEAD.
            git("checkout", "-q", "--detach", first);
            assert.deepStrictEqual(await read(first.toUpperCase()), { head: first, matches: true });
            assert.deepStrictEqual(await read(second), { head: first, matches: false });
            assert.deepStrictEqual(await read("v1"), { head: first, matches: true });
            assert.deepStrictEqual(await read(first.slice(0, 8)), { head: first, matches: true });
            // Only the server knows where these point to.
            assert.deepStrictEqual(await read("main"), { head: first, matches: undefined });
            assert.deepStrictEqual(await read(second, false), { head: undefined, matches: undefined });

            const server = path.join(root, "mod");
            git("tag", "light", second);
            git("branch", "both", first);
            git("tag", "both", second);
            assert.deepStrictEqual(await readRemoteRevision(server, "v1"), { commit: first }, "the commit of an annotated tag");
            assert.deepStrictEqual(await readRemoteRevision(server, "light"), { commit: second });
            assert.deepStrictEqual(await readRemoteRevision(server, "both"), { commit: second }, "a tag wins from a branch, as in git fetch");
            assert.deepStrictEqual(await readRemoteRevision(server, "HEAD"), { commit: first });
            assert.deepStrictEqual(await readRemoteRevision(server, "refs/heads/both"), { commit: first });
            assert.deepStrictEqual(await readRemoteRevision(server, "gone"), { missing: true });
            assert.deepStrictEqual(await readRemoteRevision(path.join(root, "nowhere"), "main"), {});
        } finally {
            // Not rmSync: on Windows, it can't delete the read-only files that git makes.
            await fs.promises.rm(root, { recursive: true, force: true });
        }
    });
});
