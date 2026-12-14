/*
Copyright 2025-2026 mylonics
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
import * as path from "path";
import { getTestsFromProject, validateQemuPlatform, filterQemuPlatforms } from "../project_utilities/twister_selector";

suite("getTestsFromProject Test Suite", () => {

    let tmpDir: string;

    setup(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zide-twister-selector-test-"));
    });

    teardown(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test("returns empty array when no tests.yaml, testcase.yaml or sample.yaml exists", () => {
        assert.deepStrictEqual(getTestsFromProject(tmpDir), []);
    });

    test("reads test names from tests.yaml (Zephyr 4.5 and later)", () => {
        fs.writeFileSync(path.join(tmpDir, "tests.yaml"), [
            "sample:",
            "  name: Blinky Sample",
            "tests:",
            "  sample.basic.blinky:",
            "    tags: LED gpio",
        ].join("\n"));

        assert.deepStrictEqual(getTestsFromProject(tmpDir), ["sample.basic.blinky"]);
    });

    test("uses Twister's precedence: testcase.yaml, then tests.yaml, then sample.yaml", () => {
        const write = (file: string, test: string) =>
            fs.writeFileSync(path.join(tmpDir, file), ["tests:", `  ${test}:`, "    tags: a"].join("\n"));
        write("sample.yaml", "from.sample");
        write("tests.yaml", "from.tests");
        assert.deepStrictEqual(getTestsFromProject(tmpDir), ["from.tests"]);

        write("testcase.yaml", "from.testcase");
        assert.deepStrictEqual(getTestsFromProject(tmpDir), ["from.testcase"]);
    });

    test("reads test names from testcase.yaml", () => {
        fs.writeFileSync(path.join(tmpDir, "testcase.yaml"), [
            "tests:",
            "  sample.basic.helloworld:",
            "    tags: introduction",
            "  sample.basic.helloworld.shell:",
            "    tags: introduction shell",
        ].join("\n"));

        assert.deepStrictEqual(
            getTestsFromProject(tmpDir),
            ["sample.basic.helloworld", "sample.basic.helloworld.shell"]
        );
    });

    test("falls back to sample.yaml when testcase.yaml is absent", () => {
        fs.writeFileSync(path.join(tmpDir, "sample.yaml"), [
            "sample:",
            "  name: Hello World",
            "common:",
            "  tags: introduction",
            "tests:",
            "  sample.basic.helloworld:",
            "    build_only: true",
        ].join("\n"));

        assert.deepStrictEqual(getTestsFromProject(tmpDir), ["sample.basic.helloworld"]);
    });

    test("prefers testcase.yaml over sample.yaml when both are present", () => {
        fs.writeFileSync(path.join(tmpDir, "testcase.yaml"), [
            "tests:",
            "  from.testcase:",
            "    tags: a",
        ].join("\n"));
        fs.writeFileSync(path.join(tmpDir, "sample.yaml"), [
            "tests:",
            "  from.sample:",
            "    tags: b",
        ].join("\n"));

        assert.deepStrictEqual(getTestsFromProject(tmpDir), ["from.testcase"]);
    });

    test("returns empty array when the yaml file has no 'tests' key", () => {
        fs.writeFileSync(path.join(tmpDir, "testcase.yaml"), [
            "common:",
            "  tags: introduction",
        ].join("\n"));

        assert.deepStrictEqual(getTestsFromProject(tmpDir), []);
    });

    test("returns empty array when testcase.yaml is empty", () => {
        fs.writeFileSync(path.join(tmpDir, "testcase.yaml"), "");
        assert.deepStrictEqual(getTestsFromProject(tmpDir), []);
    });
});

suite("validateQemuPlatform", () => {
    test("accepts a concrete QEMU platform", async () => {
        assert.strictEqual(await validateQemuPlatform("qemu_cortex_m3"), undefined);
    });

    test("rejects the generic qemu choice and empty values", async () => {
        assert.ok(await validateQemuPlatform("qemu"));
        assert.ok(await validateQemuPlatform("  "));
    });

    test("rejects values that are not safe platform identifiers", async () => {
        assert.ok(await validateQemuPlatform("qemu_cortex_m3; rm -rf"));
    });

    test("accepts a qualified platform name (board/qualifier form)", async () => {
        assert.strictEqual(await validateQemuPlatform("qemu_x86/atom"), undefined);
        assert.strictEqual(await validateQemuPlatform("qemu_x86/atom/smp"), undefined);
    });
});

suite("filterQemuPlatforms", () => {
    test("keeps only board names starting with qemu, case-insensitively", () => {
        const boardList = [
            { name: "qemu_cortex_m3", subdir: "boards/qemu/cortex_m3" },
            { name: "nucleo_f401re", subdir: "boards/st/nucleo_f401re" },
            { name: "QEMU_x86", subdir: "boards/qemu/x86" },
            { name: "qemu_x86/atom", subdir: "boards/qemu/x86" },
        ];
        assert.deepStrictEqual(
            filterQemuPlatforms(boardList),
            ["QEMU_x86", "qemu_cortex_m3", "qemu_x86/atom"]
        );
    });

    test("returns an empty array when no qemu boards are present", () => {
        const boardList = [{ name: "nucleo_f401re", subdir: "boards/st/nucleo_f401re" }];
        assert.deepStrictEqual(filterQemuPlatforms(boardList), []);
    });
});
