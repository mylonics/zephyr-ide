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

import * as vscode from "vscode";
import { WorkspaceConfig } from "../setup_utilities/types";

export interface SidebarItemOptions<D> {
  /** Identifies the row when the view is rebuilt. Needed for rows that can be closed. */
  id?: string;
  description?: string;
  tooltip?: string | vscode.MarkdownString;
  /** What the menu conditions in package.json compare `viewItem` with. */
  context?: string;
  /** Whether this is the project, build, test or workspace in use, which is highlighted. */
  active?: boolean;
  /** Command to run on click. */
  command?: string;
  /** Command to run on click that needs to know the row. */
  rowCommand?: string;
  children?: SidebarItem<D>[];
  /** Whether the row is closed until the user opens it. */
  startsClosed?: boolean;
  /** The file that the row stands for. With the icon "file", it gets the icon of its type. */
  file?: string;
}

/** A row of a sidebar view. `data` says what it stands for. */
export class SidebarItem<D = undefined> extends vscode.TreeItem {
  readonly children: SidebarItem<D>[];
  readonly startsClosed: boolean;

  constructor(label: string, icon: string, readonly data: D, options: SidebarItemOptions<D> = {}) {
    super(label);
    this.id = options.id;
    this.iconPath = new vscode.ThemeIcon(icon, options.active ? new vscode.ThemeColor("textLink.foreground") : undefined);
    this.description = options.description;
    this.tooltip = options.tooltip;
    this.contextValue = options.context;
    this.children = options.children ?? [];
    this.startsClosed = options.startsClosed ?? false;
    if (options.file) { this.resourceUri = vscode.Uri.file(options.file); }
    if (options.command) {
      this.command = { command: options.command, title: label };
    } else if (options.rowCommand) {
      this.command = { command: options.rowCommand, title: label, arguments: [this] };
    }
  }
}

/**
 * A view of the Zephyr IDE sidebar. The rows are made anew from the workspace
 * config after each `refresh`, when VS Code asks for them.
 */
export abstract class SidebarView<D = undefined> implements vscode.TreeDataProvider<SidebarItem<D>> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;

  private treeView: vscode.TreeView<SidebarItem<D>> | undefined;
  private readonly toggledRowsKey: string;
  /** The rows that the user closed, or opened when they start closed. */
  private readonly toggledRows: Set<string>;

  constructor(private readonly viewId: string, protected readonly context: vscode.ExtensionContext, protected readonly wsConfig: WorkspaceConfig) {
    this.toggledRowsKey = `zephyr-ide.closed-rows.${viewId}`;
    this.toggledRows = new Set(context.workspaceState.get<string[]>(this.toggledRowsKey));
  }

  /** Shows the rows in the view that package.json declares. */
  register(): void {
    this.treeView = vscode.window.createTreeView(this.viewId, { treeDataProvider: this });
    this.updateHeader();
    this.context.subscriptions.push(this.changed, this.treeView,
      this.treeView.onDidCollapseElement(({ element }) => this.setClosed(element, true)),
      this.treeView.onDidExpandElement(({ element }) => this.setClosed(element, false)));
  }

  protected abstract createItems(): SidebarItem<D>[];

  /** Replaces the title in package.json. */
  protected getTitle(): string | undefined {
    return undefined;
  }

  /** Text next to the title of the view. VS Code hides it while the view is closed. */
  protected getDescription(): string | undefined {
    return undefined;
  }

  private updateHeader(): void {
    if (!this.treeView) { return; }
    this.treeView.title = this.getTitle() ?? this.treeView.title;
    this.treeView.description = this.getDescription();
  }

  refresh(): void {
    this.updateHeader();
    this.changed.fire();
  }

  getChildren(parent?: SidebarItem<D>): SidebarItem<D>[] {
    const items = parent ? parent.children : this.createItems();
    for (const item of items) {
      if (item.children.length > 0) {
        const toggled = !!item.id && this.toggledRows.has(item.id);
        item.collapsibleState = toggled !== item.startsClosed
          ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded;
      }
    }
    return items;
  }

  getTreeItem(item: SidebarItem<D>): vscode.TreeItem {
    return item;
  }

  /** Remembers which rows are open and closed, also for the next time the folder is opened. */
  private setClosed({ id, startsClosed }: SidebarItem<D>, closed: boolean): void {
    if (!id) { return; }
    if (closed !== startsClosed) {
      this.toggledRows.add(id);
    } else {
      this.toggledRows.delete(id);
    }
    void this.context.workspaceState.update(this.toggledRowsKey, [...this.toggledRows]);
  }
}
