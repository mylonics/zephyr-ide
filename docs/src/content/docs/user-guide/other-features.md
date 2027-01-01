---
title: Build Dashboard, Memory Analysis & Advanced Tools
description: Explore ROM and RAM usage, browse Kconfig symbols, and inspect the compiled devicetree in the IDE for Zephyr Build Dashboard. Also covers custom west and CMake build arguments, the DTSh devicetree shell, and the integrated west terminal.
---

## Build Dashboard

The Build Dashboard (`Zephyr IDE: Open Build Dashboard`) is the central analysis panel for a build. It provides:

- **Memory analysis** — ROM and RAM usage with section-level breakdown and symbol tables
- **Kconfig editor** — browse, search, and inspect all Kconfig symbols and their current values
- **Devicetree viewer** — explore the compiled devicetree nodes and properties
- **ELF stats** — binary size information from the linked ELF

After each build, run `Zephyr IDE: Zephyr Dashboard Report` to refresh the dashboard data for the active build. The Kconfig button in the Active Project view opens the dashboard directly by default (`zephyr-ide.activeViewKconfigButton`).

**Build Summary** — key build attributes (Zephyr version, board, toolchain, `west build` command), a Memory Summary table, and a colour-coded Memory Breakdown bar chart:

![Build Dashboard — Build Summary](https://raw.githubusercontent.com/mylonics/zephyr-ide/develop/docs/media/build_summary.png)

**Memory Report** — interactive sunburst chart that drills down into RAM and ROM usage by source-tree path. Switch between Total, RAM, ROM, and region-specific tabs; hover or click any segment to inspect the symbol hierarchy and exact byte counts:

![Build Dashboard — Memory Report](https://raw.githubusercontent.com/mylonics/zephyr-ide/develop/docs/media/memory_report.png)

**Kconfig** — interactive browser for the build's resolved Kconfig tree. Filter by symbol name, toggle between Tree and Changes modes, and click any symbol to see its type, value, help text, and defining file. Use **Save fragment** to export a `.conf` snippet of your changes:

![Build Dashboard — Kconfig](https://raw.githubusercontent.com/mylonics/zephyr-ide/develop/docs/media/kconfig_editor.png)

## Build Files (Preview)

Set `zephyr-ide.sidebarLayout` to `build-files` to see every file that went into the active build in the sidebar, and what came out of it. A click opens a file. `classic` brings the previous views back.

**Build Files** takes the place of Project Details:

- **Application**, **Zephyr**, **Modules** and **Generated** — the compiled source files, by where they come from
- **Kconfig** and **Devicetree** — the files in the order they are applied, and the merged result (`.config` and `zephyr.dts`). Files that you added are marked with **This Build** or **Whole Project**. Use **+** to add a file, and the trash icon to remove one
- **Outputs** — the firmware files. `.elf`, `.bin` and `.uf2` files are shown in the file manager
- One group for each other image of a sysbuild project, such as MCUboot
- **Build Arguments** — a click changes the west and CMake arguments

The list follows every build, also builds in a terminal. Before the first build, it only shows the files that are already known. Header files are not listed.

To find a file by name or folder, use the search button of the view or run `Zephyr IDE: Open Build File`. The command works in both layouts.

**Setup** takes the place of Extension Setup and West Workspaces. It stays closed while everything is ready, and shows first what is left to do otherwise.

The runners are not in Build Files: the Projects view shows the runner profile of each build, and the Active Project view the runner of each action.

## Kconfig Language Support

Zephyr IDE includes a Kconfig language server for `Kconfig` / `Kconfig.*` files and for configuration fragments such as `prj.conf`, `boards/*.conf`, `*_defconfig` and the build's `zephyr/.config`. It runs in the workspace's Python virtual environment and reads the same Kconfig tree as the Build Dashboard, so it knows about the active build's board, SoC, modules and devicetree.

- **Completion** — `CONFIG_` symbol names (with type, prompt and help) and their values (`y`/`n` for bools, the current value for ints, hex values and strings). In `Kconfig` files: keywords and symbol names.
- **Hover** — type, prompt, help text, value in the active build, `depends on`, `select`/`imply` sources, ranges and the defining files.
- **Go to Definition** — jumps from a `CONFIG_` assignment or a symbol reference to its `config` entry, and from `source`/`rsource` statements to the sourced file.
- **Find All References** — every use of a symbol across the build's Kconfig files and open documents.
- **Workspace symbols** — `Ctrl+T` / `Cmd+T` searches every Kconfig symbol.
- **Diagnostics** in configuration fragments:
  - malformed lines and values that do not match the symbol's type (for example an unquoted string);
  - undefined symbols;
  - assignments that will not take effect in the active build, with the reason: unsatisfied dependencies, a symbol with no prompt, a symbol forced by `select`, or a value outside its `range`.

The checks against the active build apply to the fragments that build merges (`CONF_FILE`, `EXTRA_CONF_FILE`, `boards/<board>.conf` and the board defconfig). Other fragments — for example `boards/<other_board>.conf` — are checked for syntax only, and undefined symbols there are reported as warnings.

**Before the first build.** Zephyr's Kconfig tree sources files that CMake generates for the board, SoC, modules and devicetree. Until the active build has been configured, the server generates those inputs itself for *every* board, SoC, architecture and module of the west workspace — the same way Zephyr's CI compliance check parses the tree — so completion, hover, go to definition, references and undefined-symbol warnings work in a brand-new project. Values are not shown in this mode (every board is loaded at once, so they would not match any real build), and the "will not take effect" checks are off. The status item reads **Kconfig: all boards (not built yet)**. The generated inputs are cached in the extension's storage until Zephyr's commit or the west manifest changes; `Zephyr IDE: Reload Kconfig Tree` regenerates them. Zephyr versions without hardware model v2 get the syntax checks only until the first build.

**After a build**, the server switches to that build's tree and reloads automatically whenever `zephyr/.config` changes.

The server starts the first time a `Kconfig` file or a fragment containing `CONFIG_` lines is opened, or when a Build Dashboard's Kconfig page loads. The **Kconfig** item in the status bar's language area shows which tree is loaded.

**Shared with the Build Dashboard.** The server keeps one parsed tree per build, and the Build Dashboard's Kconfig page uses the same server: when the dashboard and the editor show the same build, they share one tree (the dashboard then opens instantly), and the editor's hovers and diagnostics reflect the dashboard's unsaved edits. Reloading after a build keeps those edits; the dashboard's **Reload** discards them, as before. A dashboard for a different build gets its own tree, freed when the dashboard closes. When the language server is disabled, the dashboard uses its own Python process as before.

For a complete Zephyr tree (about 33,000 symbols) the server uses roughly 120 MiB of memory and takes about one second to load (about two seconds the first time before a build, while the inputs are generated).

Settings and commands:

- `zephyr-ide.kconfig.languageServer` — `auto` (default) enables the server unless Nordic's nRF Kconfig extension is installed, to avoid duplicate results; `enabled` or `disabled` override this.
- `Zephyr IDE: Restart Kconfig Language Server`
- `Zephyr IDE: Reload Kconfig Tree`

### ROM / RAM Reports

Stand-alone text reports generated in the terminal:

- `Zephyr IDE: Zephyr ROM Report`
- `Zephyr IDE: Zephyr RAM Report`

### DTSh Shell

- `Zephyr IDE: Start DTSh Shell` — interactive devicetree shell for querying nodes, bindings, and properties

## Build Customization

The IDE allows modifying the west and cmake arguments per build. It allows the user to provide runner arguments, and specify DTS overlay and KConfig files per project or build.

![Demonstrating KConfig](https://raw.githubusercontent.com/mylonics/zephyr-ide/develop/docs/media/kConfig_dtc.gif)

### Menu Config and GUI Config

The Zephyr Menu Config or GUI Config may be run from the active project panel. By default the Kconfig button opens the build dashboard; it can be set to launch Menu Config or GUI Config instead via the `zephyr-ide.activeViewKconfigButton` setting (and `zephyr-ide.projectViewKconfigButton` for the Projects view). See [Configuration Reference](/reference/configuration/) for details.

![Demonstrating MenuConfig](https://raw.githubusercontent.com/mylonics/zephyr-ide/develop/docs/media/demonstrating_menu_config_debug_binding.gif)

## Automatic Project Targeting

When you open a file, the extension can automatically switch the active project to the one that owns the file. This is enabled by default and controlled with the `zephyr-ide.automaticProjectSelection` setting, the lock button in the Active Project view header (an open lock means the project follows the editor, a closed lock means it stays put), or the commands:

- `Zephyr IDE: Enable Automatic Active Project Targeting`
- `Zephyr IDE: Disable Automatic Active Project Targeting`

## West Terminal

Custom west commands may be run using the inbuilt Zephyr IDE Terminal.

![West Terminal](https://raw.githubusercontent.com/mylonics/zephyr-ide/develop/docs/media/west_terminal.gif)

## Next Steps

- [Learn about the Extension Pack](../reference/extension-pack.md)
- [See all available commands](../reference/commands.md)
- [Configure extension settings](../reference/configuration.md)
