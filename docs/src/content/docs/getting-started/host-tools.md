---
title: Host Tools Installation
description: Automatically install CMake, Python 3, Ninja, Devicetree Compiler, and gcc for Zephyr RTOS development on Ubuntu, Fedora, Arch Linux, Clear Linux, macOS, and Windows with IDE for Zephyr.
---

![Host Tools Installation](https://raw.githubusercontent.com/mylonics/zephyr-ide/develop/docs/media/host_tool_install.png)

Click the Host Tools card to access the Host Tools sub-page. This page helps you install and verify the build dependencies required for Zephyr development.

## Checking Installed Tools

The extension verifies that required build dependencies are available on your PATH, including:

- **CMake** - Build system
- **Python3** - Scripting and tools (only with `zephyr-ide.pythonBackend: "system"`; see below)
- **Devicetree Compiler (DTC)** - Device tree compilation
- **gcc** - Compiler

## Automated Installation

On supported platforms, the extension can automatically install missing dependencies using your system's package manager.

To install missing tools:

1. Click the **Host Tools** card in the Overview panel
2. Review the list of detected and missing tools
3. Click **Install All Missing Packages**
4. The extension will use your system's package manager to install missing tools

The **Zephyr IDE: Install Host Tools** command opens this page and installs all missing tools straight away. **Zephyr IDE: Open Host Tools** only opens the page.

## Python and Helper Tools Managed by Zephyr IDE

Zephyr IDE downloads a few helpers itself instead of installing them through your package manager. Each one is a pinned version, checked against a SHA-256 checksum, and stored under `~/.zephyr_ide`. Nothing needs admin rights or changes your PATH.

- **uv and Python 3.12.** By default (`zephyr-ide.pythonBackend: "uv"`), the workspace Python environment is created with [uv](https://docs.astral.sh/uv/) on a uv-managed Python 3.12. That Python includes the headers and tkinter, so the environment does not depend on your system Python's version or packages. uv is stored in `~/.zephyr_ide/tools/uv`, Python in `~/.zephyr_ide/python` and the download cache in `~/.zephyr_ide/uv-cache`. uv uses your operating system's certificate store and the standard `HTTP_PROXY`/`HTTPS_PROXY` variables. If uv cannot be downloaded or fails, setup falls back to the system Python. Set `zephyr-ide.pythonBackend` to `"system"` to always use the system Python with `python -m venv`. Existing environments are not changed; the setting applies when an environment is created or reinitialized.

  With the uv backend, the Host Tools page does not list the system Python packages (Python 3, its headers, venv and Tkinter), and they are not required for host tools to count as installed. Switching to `"system"` adds them back. The fallback to the system Python still uses whatever Python 3.12+ is installed.
- **Offline machines and devcontainer images.** If uv cannot be downloaded, Zephyr IDE uses a `uv` already on PATH. To avoid downloads altogether, run the extension once with network access and keep `~/.zephyr_ide/tools/uv` and `~/.zephyr_ide/python` in the image, or install `uv` in the image; uv's own variables such as `UV_PYTHON_INSTALL_MIRROR` are honoured.
- **7-Zip extractor (Windows).** The SDK is unpacked with Windows' built-in `tar.exe`. If that fails, for example on archive entries with non-ASCII names, Zephyr IDE downloads the standalone `7zr.exe` into `~/.zephyr_ide/tools/7zip` and uses it for the archive and for the SDK's own setup script. You don't need to install 7-Zip.

Moving or deleting `~/.zephyr_ide/python` breaks environments created from it. When a workspace opens with such an environment, Zephyr IDE warns and offers **Reinitialize**, which recreates it.

## Manual Installation

For unsupported platforms or if you prefer manual installation, follow the [Zephyr Getting Started Guide](https://docs.zephyrproject.org/latest/develop/getting_started/index.html#install-dependencies) to install the required dependencies.

## Supported Platforms

Automated installation is supported on:

- **Ubuntu/Debian** and derivatives - Uses `apt`
- **Fedora/RHEL/CentOS** and derivatives (Rocky Linux, AlmaLinux, etc.) - Uses `dnf`
- **Arch Linux** and derivatives (Manjaro, EndeavourOS, etc.) - Uses `pacman`
- **Clear Linux** - Uses `swupd`
- **macOS** - Uses Homebrew
- **Windows** - Uses winget

## Troubleshooting Windows Tool Detection

If winget or installed tools work in a terminal but appear unavailable in Zephyr IDE, VS Code may have inherited an incomplete or stale Windows environment.

Zephyr IDE checks the Windows environment once per session: at startup until host tools are confirmed installed, and whenever the Host Tools status check reports a missing package manager or tool. It warns about missing user variables or PATH entries and a TEMP that falls back to the system value instead of the registered user value. Repeated user PATH entries, user entries already present in the system PATH, and a very long PATH are logged to the Zephyr IDE output channel and reported when you run the check yourself. You can rerun the check using **Check Windows Environment** in Zephyr IDE Settings or the **Zephyr IDE: Check Windows Environment** command. Select **Show Details** in the warning to see the findings in the Zephyr IDE output channel.

Open **Edit environment variables for your account** in Windows and review your user **Path** and **TEMP**. Remove duplicate Path entries and entries already present in the system Path; Windows combines the two. After correcting the values, sign out and back in, then restart VS Code and refresh Host Tools status. The check does not change environment variables or reinstall tools.

To disable the automatic check, select **Don't Show Again** in the warning or turn off **Check Windows Environment on Startup** on the Settings page (`zephyr-ide.checkEnvironmentOnStartup`). The manual check remains available. Remote Linux environments such as WSL are not checked.

## Next Steps

After installing host tools:

- [Configure your Workspace](workspace-configuration.md)
- [Install the Zephyr SDK](sdk-installation.md)
