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
import * as vscode from "vscode";

import { parseWestProjects } from "../setup_utilities/modules";
import { pickWestProjects } from "../setup_utilities/west-module-picker";

suite("West projects", () => {
    test("reads the projects west lists and whether they are downloaded", () => {
        assert.deepStrictEqual(parseWestProjects([
            "WARNING: zephyr | is out of date",
            "manifest|cloned|HEAD|west-manifest",
            "zephyr|cloned|v4.5.0|external/zephyr",
            "hal_nxp|not-cloned|0f7ab2a5b1d3|external/modules/hal/nxp\r",
            "$(touch x)|cloned|main|modules/x",
            "",
        ]), [
            { name: "zephyr", path: "external/zephyr", revision: "v4.5.0", downloaded: true },
            { name: "hal_nxp", path: "external/modules/hal/nxp", revision: "0f7ab2a5b1d3", downloaded: false },
        ]);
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
                { name: "zephyr", path: "zephyr", revision: "v4.5.0", downloaded: true },
                { name: "hal_nxp", path: "modules/hal/nxp", revision: "0123456789abcdef0123456789abcdef01234567", downloaded: false },
                { name: "cmsis", path: "modules/hal/cmsis", revision: "main", downloaded: true },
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
});
