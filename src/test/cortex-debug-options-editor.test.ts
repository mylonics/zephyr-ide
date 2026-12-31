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
import { formatOptions, optionPresets, parseOptions } from "../panels/runner_profile_view/cortex-debug-options";
import { RESERVED_OPTIONS } from "../project_utilities/runner_profiles";

suite("Options editor in the Runner Profiles panel", () => {
    const parse = (text: string) => parseOptions(text, [...RESERVED_OPTIONS]);

    test("reads what it shows", () => {
        for (const options of [{}, { svdFile: "a.svd", swoConfig: { enabled: true } }]) {
            assert.deepStrictEqual(parse(formatOptions(options)), { options });
        }
        assert.strictEqual(formatOptions(undefined), "{}");
    });

    test("accepts fields copied from launch.json, and an empty text", () => {
        assert.deepStrictEqual(parse('"runToEntryPoint": "main",\n"serverArgs": ["-ir"],\n'), { options: { runToEntryPoint: "main", serverArgs: ["-ir"] } });
        assert.deepStrictEqual(parse("  "), { options: {} });
    });

    test("says what is wrong", () => {
        const errorOf = (text: string) => { const result = parse(text); assert.ok("error" in result, text); return result.error; };
        assert.match(errorOf('{ "a": }'), /not valid JSON/);
        assert.match(errorOf("[1]"), /JSON object/);
        assert.match(errorOf("null"), /JSON object/);
        assert.match(errorOf('{ "servertype": "jlink", "svdFile": "a.svd", "rtos": "x" }'), /sets servertype, rtos itself/);
    });

    test("offers options that fit the slot and the runner", () => {
        const ids = (...args: Parameters<typeof optionPresets>) => optionPresets(...args).map(preset => preset.id);
        assert.deepStrictEqual(ids("debug", "jlink"), ["swoConfig", "svdFile", "runToEntryPoint"]);
        assert.deepStrictEqual(ids("attach", undefined), ["swoConfig", "svdFile"]);
        assert.strictEqual(ids("debug", "external")[0], "gdbTarget");
        assert.strictEqual(ids("debug", "blackmagicprobe")[0], "BMPGDBSerialPort");
        for (const { id, options } of [...optionPresets("debug", "external"), ...optionPresets("debug", "bmp")]) {
            if (options) { assert.deepStrictEqual(Object.keys(options), [id], "the id tells whether the option is already set"); }
        }
    });
});
