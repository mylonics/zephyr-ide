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

import { panelText } from "../webview_shared/panel-text";

type Options = Record<string, unknown>;

/** The options as text for the editor. */
export function formatOptions(options: Options | undefined): string {
  return JSON.stringify(options ?? {}, null, 2);
}

/**
 * Read the text of the options editor. Fields copied from a launch.json work
 * without the braces around them. `reserved` lists the fields that Zephyr IDE
 * sets itself.
 */
export function parseOptions(text: string, reserved: readonly string[]): { options: Options } | { error: string } {
  const trimmed = text.trim();
  let options: unknown;
  try {
    options = JSON.parse(!trimmed || trimmed.startsWith("\"") ? `{${trimmed.replace(/,$/, "")}}` : trimmed);
  } catch (error) {
    return { error: panelText("This is not valid JSON: {0}", (error as SyntaxError).message.replace(/ is not valid JSON$/, "")) };
  }
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    return { error: panelText("Enter a JSON object, for example {0}.", "{ \"runToEntryPoint\": \"main\" }") };
  }
  const ignored = Object.keys(options).filter(key => reserved.includes(key));
  return ignored.length > 0
    ? { error: panelText("Zephyr IDE sets {0} itself. Remove it here.", ignored.join(", ")) }
    : { options: options as Options };
}

export interface OptionPreset {
  id: string;
  label: string;
  description: string;
  /** Missing when the value has to be picked first. */
  options?: Options;
}

/** Options to offer for a debug slot. */
export function optionPresets(slot: "buildDebug" | "debug" | "attach", runner: string | undefined): OptionPreset[] {
  const presets: OptionPreset[] = [
    {
      id: "swoConfig",
      label: panelText("SWO output"),
      description: panelText("Show what the board prints over the SWO pin."),
      options: {
        swoConfig: {
          enabled: true,
          source: "probe",
          // Zephyr's own values, so the debugger and the firmware agree.
          cpuFrequency: "${kconfig:LOG_BACKEND_SWO_REF_FREQ_HZ}",
          swoFrequency: "${kconfig:LOG_BACKEND_SWO_FREQ_HZ}",
          decoders: [{ type: "console", port: 0, label: "SWO" }],
        },
      },
    },
    {
      id: "svdFile",
      label: panelText("SVD file…"),
      description: panelText("Describes the registers shown in the Peripherals view."),
    },
  ];
  // cortex-debug ignores it when attaching.
  if (slot !== "attach") {
    presets.push({
      id: "runToEntryPoint",
      label: panelText("Run to main"),
      description: panelText("Stop when the program reaches main()."),
      options: { runToEntryPoint: "main" },
    });
  }
  if (runner === "external") {
    presets.unshift({
      id: "gdbTarget",
      label: panelText("GDB server address"),
      description: panelText("Where the GDB server that you started listens."),
      options: { gdbTarget: "localhost:3333" },
    });
  }
  if (runner === "blackmagicprobe" || runner === "bmp") {
    presets.unshift({
      id: "BMPGDBSerialPort",
      label: panelText("Serial port"),
      description: panelText("The GDB port of the Black Magic Probe."),
      options: { BMPGDBSerialPort: "/dev/ttyACM0" },
    });
  }
  return presets;
}
