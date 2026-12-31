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
import { addToManifest, findMissingModules, hasConfiguredSince } from "../zephyr_utilities/missing-modules";
import { executeShellCommand } from "../utilities/utils";

/** Excerpts of Zephyr 4.5. */
const ZEPHYR_FILES = {
  "modules/cmsis/CMakeLists.txt": "if(CONFIG_CPU_AARCH32_CORTEX_A OR CONFIG_CPU_AARCH32_CORTEX_R)\n",
  "modules/cmsis_6/CMakeLists.txt": "# SPDX-License-Identifier: Apache-2.0\r\n\r\nif(CONFIG_CPU_CORTEX_M)\r\n",
  "modules/fatfs/CMakeLists.txt": "if(CONFIG_FAT_FILESYSTEM_ELM)\n  add_library(ELMFAT INTERFACE)\n",
  "modules/hal_ethos_u/CMakeLists.txt": "if(CONFIG_ETHOS_U AND CONFIG_MULTITHREADING)\n",
  "modules/hal_infineon/CMakeLists.txt": "if(CONFIG_HAS_XMCLIB\n   OR CONFIG_USE_INFINEON_ADC)\n",
  "modules/hal_nordic/CMakeLists.txt": "if(CONFIG_NRF_802154_RADIO_DRIVER OR CONFIG_NRF_802154_SERIALIZATION)\n",
  "modules/openthread/CMakeLists.txt": "if(NOT CONFIG_OPENTHREAD)\n  return()\n",
  "modules/Kconfig.picolibc": "config ZEPHYR_PICOLIBC_MODULE\n\tbool\n",
  "modules/Kconfig.renesas": "config HAS_RENESAS_RA_FSP\n\tbool\n",
  "soc/st/stm32/soc.yml": "family:\n  - name: st_stm32\n    series:\n      - name: stm32f4x\n        socs:\n          - name: stm32f401xe\n",
  "soc/renesas/ra/soc.yml": "family:\n- name: renesas_ra\n  series:\n  - name: ra4m1\n    socs:\n    - name: r7fa4m1ab3cfp\n",
  "drivers/sensor/st/lsm6dso/Kconfig": "menuconfig LSM6DSO\n\tbool \"LSM6DSO\"\n\tdefault y\n\tdepends on DT_HAS_ST_LSM6DSO_ENABLED || DT_HAS_ST_LSM6DSO32_ENABLED\n\tdepends on ZEPHYR_HAL_ST_MODULE\n",
  "drivers/wifi/esp32/Kconfig": "menuconfig WIFI_ESP32\n\tdepends on DT_HAS_ESPRESSIF_ESP32_WIFI_ENABLED\n\tdepends on ZEPHYR_HAL_ESPRESSIF_MODULE_BLOBS || BUILD_ONLY_NO_BLOBS\n",
};

suite("Missing modules", () => {
  let root: string;

  setup(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "missing-modules-"));
    for (const [file, text] of Object.entries(ZEPHYR_FILES)) { await fs.outputFile(path.join(root, file), text); }
  });

  teardown(() => fs.remove(root));

  const find = async (output: string, config?: string, modules = "") =>
    [...await findMissingModules(root, { output, configs: config === undefined ? [] : [config], modules: [modules] })];

  test("options that can't be enabled", async () => {
    assert.deepStrictEqual(await find(`Parsing /ws/zephyr/Kconfig
warning: HAS_NRFX (defined at modules/hal_nordic/nrfx/Kconfig:4) has direct dependencies 0 with value n, but is currently being y-selected by the following symbols:
 - SOC_SERIES_NRF52 (defined at soc/nordic/nrf52/Kconfig.soc:6), with value y, direct dependencies y (value: y)

error: Aborting due to Kconfig warnings`), ["HAL_NORDIC"]);

    assert.deepStrictEqual(await find(`warning: FILE_SYSTEM_LITTLEFS (defined at subsys/fs/Kconfig.littlefs:6) was assigned the value 'y'\r
but got the value 'n'. Check these unsatisfied dependencies: ZEPHYR_LITTLEFS_MODULE (=n). See\r
http://docs.zephyrproject.org/latest/kconfig.html#CONFIG_FILE_SYSTEM_LITTLEFS and/or look up\r
`, ""), ["LITTLEFS"]);

    assert.deepStrictEqual(await find("warning: CMSIS_DSP_FASTMATH (defined at modules/cmsis-\ndsp/Kconfig:7) was assigned the value 'y' but got\nthe value 'n'. Check these unsatisfied dependencies: 0 (=n)."), ["CMSIS_DSP"], "wrapped after a hyphen");

    assert.deepStrictEqual(await find("warning: deprecated symbol LV_CONF (defined at modules/lvgl/Kconfig:7) is enabled.\n"), [], "other warnings");
  });

  test("the module that suits, if several provide an option", async () => {
    assert.deepStrictEqual(await find(`warning: HAS_CMSIS_CORE (defined at modules/cmsis/Kconfig:7, modules/cmsis_6/Kconfig:8) has direct dependencies 0 || 0 with value n, but is currently being y-selected by the following symbols:
 - CPU_CORTEX_M (defined at arch/arm/core/Kconfig:15), with value y, direct dependencies ARM (value: y)
`), ["CMSIS_6"]);
  });

  test("options that are enabled, but do nothing without the module", async () => {
    assert.deepStrictEqual(await find("", "CONFIG_FAT_FILESYSTEM_ELM=y\nCONFIG_CPU_CORTEX_M=y\n", '"cmsis_6":"/ws/modules/hal/cmsis_6":"${ZEPHYR_CMSIS_6_CMAKE_DIR}"\n'), ["FATFS"], "without modules that were found");
    assert.deepStrictEqual(await find("", "# CONFIG_FAT_FILESYSTEM_ELM is not set\nCONFIG_MULTITHREADING=y\n"), []);
    assert.deepStrictEqual(await find("", "CONFIG_ETHOS_U=y\nCONFIG_MULTITHREADING=y\nCONFIG_USE_INFINEON_ADC=y\nCONFIG_OPENTHREAD=y\n"), ["HAL_ETHOS_U", "HAL_INFINEON", "OPENTHREAD"]);
    assert.deepStrictEqual(await find("", "SB_CONFIG_BOOTLOADER_MCUBOOT=y\n"), ["MCUBOOT"]);
  });

  test("drivers for chips in the devicetree", async () => {
    assert.deepStrictEqual(await find("", "CONFIG_DT_HAS_ST_LSM6DSO_ENABLED=y\n"), ["HAL_ST"]);
    assert.deepStrictEqual(await find("", "CONFIG_DT_HAS_ESPRESSIF_ESP32_WIFI_ENABLED=y\n"), [], "blobs are not a module");
  });

  test("the HAL of the SoC", async () => {
    const stm32 = "-- Board: nucleo_f401re, qualifiers: stm32f401xe\n";
    assert.deepStrictEqual(await find(`${stm32}nucleo_f401re.dts:10:10: fatal error: st/f4/stm32f401r(d-e)tx-pinctrl.dtsi: No such file or directory\n`), ["HAL_STM32"]);
    assert.deepStrictEqual(await find(`${stm32}CMake Error: something else\n`), []);
    const renesas = "-- Board: ek_ra4m1, Revision: 1, qualifiers: r7fa4m1ab3cfp\n";
    assert.deepStrictEqual(await find(renesas, "CONFIG_HAS_RENESAS_RA_FSP=y\n"), ["HAL_RENESAS"]);
    assert.deepStrictEqual(await find(renesas, "CONFIG_ZEPHYR_PICOLIBC_MODULE=y\n"), []);
  });

  test("only looks at builds that ran CMake", async () => {
    const start = Date.now();
    assert.strictEqual(await hasConfiguredSince(path.join(root, "nothing"), start), false);
    const file = path.join(root, "build", "app", "CMakeFiles", "cmake.check_cache");
    await fs.outputFile(file, "");
    assert.strictEqual(await hasConfiguredSince(path.join(root, "build"), start), true, "an image of a sysbuild");
    await fs.utimes(file, new Date(start - 60000), new Date(start - 60000));
    assert.strictEqual(await hasConfiguredSince(path.join(root, "build"), start), false);
  });

  test("adds modules to the name-allowlist that leaves them out", async () => {
    const file = path.join(root, "west.yml");
    const manifest = "manifest:\r\n  projects:\r\n    - name: zephyr\r\n      import:\r\n        name-allowlist:\r\n          - hal_nordic # DK\r\n";
    await fs.writeFile(file, manifest);
    const leftOut = { name: "fatfs", importer: "zephyr", leftOut: true };
    assert.deepStrictEqual(await addToManifest(file, [leftOut, { name: "hal_nordic" }]), { text: `${manifest.trimEnd()}\r\n          - fatfs\r\n`, changed: true });
    assert.deepStrictEqual(await addToManifest(file, [{ name: "hal_nordic" }]), { text: manifest, changed: false });
    assert.strictEqual(await addToManifest(file, [{ name: "fatfs", leftOut: true }]), undefined, "left out for another reason");
  });

  test("keeps the output of a failed command", async () => {
    const { stdout, failedStdout } = await executeShellCommand("echo before; exit 3", root, false);
    assert.strictEqual(stdout, undefined);
    assert.strictEqual(failedStdout?.trim(), "before");
  });
});
