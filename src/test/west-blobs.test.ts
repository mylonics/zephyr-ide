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
            "hal_nordic\tA",
            "nrf_wifi\tA",
            "nrf_wifi\tD",
            "hal_silabs\tD",
            "hal_silabs\tA",
            "hal_stm32\tM",
        ].join("\n"));

        assert.deepStrictEqual(modules, [
            { moduleName: "hal_nordic", isFetched: true, fileCount: 1, fetchedCount: 1 },
            { moduleName: "nrf_wifi", isFetched: false, fileCount: 2, fetchedCount: 1 },
            { moduleName: "hal_silabs", isFetched: false, fileCount: 2, fetchedCount: 1 },
            { moduleName: "hal_stm32", isFetched: false, fileCount: 1, fetchedCount: 0 },
        ]);
    });

    test("accepts Windows line endings and skips lines that are not blobs", () => {
        const modules = parseBlobList("WARNING: something about a fetcher\r\nhal_nxp\tA\r\n\r\n");

        assert.deepStrictEqual(modules, [{ moduleName: "hal_nxp", isFetched: true, fileCount: 1, fetchedCount: 1 }]);
    });

    test("returns nothing for empty output", () => {
        assert.deepStrictEqual(parseBlobList(""), []);
    });
});
