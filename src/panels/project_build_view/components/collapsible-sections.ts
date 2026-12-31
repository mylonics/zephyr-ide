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

import { ZephyrLitElement } from "../../webview_shared/lit-base";
import { renderCollapsible } from "../../webview_shared/page-elements";

interface PanelState {
  expandedSections?: Record<string, boolean>;
}

/** Base of the project and build cards. Remembers which of their sections are open. */
export class CollapsibleSectionsElement extends ZephyrLitElement {
  private get _panelState(): PanelState {
    return (this.vscodeApi.getState() ?? {}) as PanelState;
  }

  /** @param body Only called while the section is open. */
  protected renderSection(id: string, title: string, detail: string, body: () => unknown, openByDefault = false) {
    const expanded = this._panelState.expandedSections?.[id] ?? openByDefault;
    return renderCollapsible({
      title, detail, expanded, body,
      onToggle: () => {
        const state = this._panelState;
        this.vscodeApi.setState({ ...state, expandedSections: { ...state.expandedSections, [id]: !expanded } });
        this.requestUpdate();
      },
    });
  }
}
