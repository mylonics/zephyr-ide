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
import * as path from "path";

import { collectSamples } from "../setup_utilities/modules";

function writeDefinition(dir: string, file: string, lines: string[]): void {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, file), lines.join("\n"));
}

/** Sample names found under `samplesDir`, sorted. */
function sampleNames(samplesDir: string): string[] {
    return collectSamples([["zephyr", samplesDir]]).map(sample => sample[1]).sort();
}

suite("Sample Discovery Test Suite", () => {
    let samplesDir: string;

    setup(() => {
        samplesDir = fs.mkdtempSync(path.join(os.tmpdir(), "zide-sample-discovery-"));
    });

    teardown(() => {
        fs.rmSync(samplesDir, { recursive: true, force: true });
    });

    test("finds samples declared in tests.yaml (Zephyr 4.5 and later)", () => {
        writeDefinition(path.join(samplesDir, "basic", "blinky"), "tests.yaml", [
            "sample:",
            "  name: Blinky Sample",
            "  description: Blink an LED",
            "tests:",
            "  sample.basic.blinky:",
            "    tags: LED gpio",
        ]);

        const samples = collectSamples([["zephyr", samplesDir]]);

        assert.strictEqual(samples.length, 1);
        const [moduleName, name, description, samplePath] = samples[0];
        assert.strictEqual(moduleName, "zephyr");
        assert.strictEqual(name, "Blinky Sample");
        assert.strictEqual(description, "Blink an LED");
        assert.strictEqual(fs.realpathSync(samplePath), fs.realpathSync(path.join(samplesDir, "basic", "blinky")));
    });

    test("still finds samples declared in sample.yaml (Zephyr 4.4 and earlier, modules)", () => {
        writeDefinition(path.join(samplesDir, "basic", "blinky"), "sample.yaml", [
            "sample:",
            "  name: Blinky Sample",
        ]);
        writeDefinition(path.join(samplesDir, "hello_world"), "tests.yaml", [
            "sample:",
            "  name: Hello World",
        ]);

        assert.deepStrictEqual(sampleNames(samplesDir), ["Blinky Sample", "Hello World"]);
    });

    test("skips a tests.yaml without a sample section and does not descend below it", () => {
        const suiteDir = path.join(samplesDir, "subsys", "testsuite", "integration");
        writeDefinition(suiteDir, "tests.yaml", [
            "tests:",
            "  testing.ztest.integration:",
            "    tags: test_framework",
        ]);
        writeDefinition(path.join(suiteDir, "nested"), "tests.yaml", [
            "sample:",
            "  name: Nested Sample",
        ]);

        assert.deepStrictEqual(sampleNames(samplesDir), []);
    });
});
