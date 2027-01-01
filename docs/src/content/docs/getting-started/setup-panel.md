---
title: Overview Panel
description: Configure host tools, install the Zephyr SDK, and initialize a west workspace from the IDE for Zephyr Overview panel. Automated one-click setup for Zephyr RTOS embedded development in VS Code on Linux, macOS, and Windows.
---

When you first open a workspace in VS Code with IDE for Zephyr installed, you can open the Overview panel through:

- The IDE for Zephyr sidebar activity bar icon
- Command Palette: `Zephyr IDE: Open Overview`
- **Overview** in the Extension Setup view, or in the Setup view of the [`build-files` sidebar layout](../reference/configuration.md#sidebar-layout)

The Overview panel provides a card-based interface with three configuration areas:

![Overview](https://raw.githubusercontent.com/mylonics/zephyr-ide/develop/docs/media/overview.png)

1. **Host Tools** - Install and verify build tools required for Zephyr development
2. **Zephyr SDK** - Install and manage Zephyr SDK for different architectures
3. **Workspace Setup** - Configure west workspace and Zephyr project dependencies

Click any card to access detailed configuration for that component.

## Next Steps

- [Install Host Tools](host-tools.md)
- [Configure Workspace](workspace-configuration.md)
- [Install Zephyr SDK](sdk-installation.md)
