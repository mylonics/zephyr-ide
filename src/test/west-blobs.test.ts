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

import { parseBlobList } from "../setup_utilities/zephyr_ide_install";

suite("West blob list", () => {
    test("marks a module as fetched only when all of its blobs are present", () => {
        const modules = parseBlobList([
            "hal_nordic\tA\tsuit/bin/suit_manifest_starter.hex",
            "nrf_wifi\tA\twifi_fw_bins/default/nrf70.bin",
            "nrf_wifi\tD\twifi_fw_bins/scan_only/nrf70.bin",
            "hal_silabs\tD\tsimplicity_sdk/lib.a",
            "hal_silabs\tA\tsimplicity_sdk/lib2.a",
            "hal_stm32\tM\tstm32wb/ble.a",
        ].join("\n"));

        assert.deepStrictEqual(modules.map(m => [m.moduleName, m.isFetched]), [
            ["hal_nordic", true],
            ["nrf_wifi", false],
            ["hal_silabs", false],
            ["hal_stm32", false],
        ]);
    });

    test("accepts Windows line endings and skips lines that are not blobs", () => {
        const modules = parseBlobList("WARNING: something about a fetcher\r\nhal_nxp\tA\tlib/a.a\r\n\r\n");

        assert.deepStrictEqual(modules, [{ moduleName: "hal_nxp", isFetched: true, path: "lib/a.a" }]);
    });

    test("returns nothing for empty output", () => {
        assert.deepStrictEqual(parseBlobList(""), []);
    });
});
