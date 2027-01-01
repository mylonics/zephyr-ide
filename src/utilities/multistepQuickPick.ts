import { Disposable, InputBox, l10n, QuickInput, QuickInputButtons, QuickPick, QuickPickItem, QuickPickItemKind, window } from 'vscode';

/*
 * Every quick pick and input box of the extension is opened from this file, so
 * that they all look and behave the same:
 * - The title is the name of the action, as on its button or command.
 * - The placeholder ("Select …") or the prompt ("Enter …") says what to do.
 *   The placeholder of an input box is an example value.
 * - They stay open when they lose focus, because the user often has to look
 *   something up elsewhere.
 * - Escape cancels, so there is no "Cancel" item. Wizards have a Back button.
 */

class InputFlowAction {
  static back = new InputFlowAction();
  static cancel = new InputFlowAction();
}

interface QuickPickParameters<T extends QuickPickItem> {
  title: string;
  placeholder: string;
  items: readonly T[];
}

interface SingleQuickPickParameters<T extends QuickPickItem> extends QuickPickParameters<T> {
  /** The item to start on, such as the current value. */
  activeItem?: T;
}

interface InputBoxParameters {
  title: string;
  prompt: string;
  /** An example value. */
  placeholder?: string;
  value?: string;
  /** Returns what is wrong with the value, or undefined if it can be used. */
  validate?: (value: string) => string | undefined | Promise<string | undefined>;
}

interface StepParameters {
  title: string;
  step: number;
  totalSteps: number;
}

export type InputStep = (input: MultiStepInput) => Thenable<InputStep | void>;

/** A wizard: a series of quick picks and input boxes with a Back button. */
export class MultiStepInput {

  static async run(start: InputStep) {
    const input = new MultiStepInput();
    return input.stepThrough(start);
  }

  private current?: QuickInput;
  private steps: InputStep[] = [];

  private async stepThrough(start: InputStep) {
    let step: InputStep | void = start;
    try {
      while (step) {
        this.steps.push(step);
        try {
          step = await step(this);
        } catch (err) {
          if (err === InputFlowAction.back) {
            this.steps.pop();
            step = this.steps.pop();
          } else if (err === InputFlowAction.cancel) {
            step = undefined;
          } else {
            throw err;
          }
        }
      }
    } finally {
      this.current?.dispose();
    }
  }

  /** Shows `input` until `listen` resolves it. Rejects when the user goes back or cancels. */
  private async show<R>(
    input: QuickPick<any> | InputBox,
    { title, step, totalSteps }: StepParameters,
    listen: (resolve: (value: R) => void) => Disposable[],
  ): Promise<R> {
    input.title = title;
    input.step = step;
    input.totalSteps = totalSteps;
    input.ignoreFocusOut = true;
    input.buttons = this.steps.length > 1 ? [QuickInputButtons.Back] : [];
    let disposables: Disposable[] = [];
    try {
      const result = await new Promise<R>((resolve, reject) => {
        disposables = [
          input.onDidTriggerButton(button => {
            if (button === QuickInputButtons.Back) { reject(InputFlowAction.back); }
          }),
          input.onDidHide(() => reject(InputFlowAction.cancel)),
          ...listen(resolve),
        ];
        this.current?.dispose();
        this.current = input;
        input.show();
      });
      // It stays visible until the next step is ready, which can take a while.
      input.enabled = false;
      input.busy = true;
      return result;
    } finally {
      disposables.forEach(d => d.dispose());
    }
  }

  async showQuickPick<T extends QuickPickItem>(
    { placeholder, items, activeItem, ...step }: SingleQuickPickParameters<T> & StepParameters,
  ): Promise<T> {
    const input = window.createQuickPick<T>();
    input.placeholder = placeholder;
    input.items = items;
    if (activeItem) { input.activeItems = [activeItem]; }
    return this.show<T>(input, step, resolve => [
      input.onDidChangeSelection(([picked]) => { if (picked) { resolve(picked); } }),
    ]);
  }

  /**
   * Show a QuickPick that is usable the instant it appears (`pinnedItem`, e.g. a
   * manual-entry option, is always present and selectable) while `fetchItems` runs
   * in the background to populate the rest of the list. `loadingItem`/`failedItem`
   * are status rows, not real choices — selecting one is a no-op and leaves the
   * picker open.
   */
  async showQuickPickWithBackgroundFetch({
    placeholder, pinnedItem, loadingItem, failedItem, fetchItems, ...step
  }: StepParameters & {
    placeholder: string;
    pinnedItem: QuickPickItem;
    loadingItem: QuickPickItem;
    failedItem: QuickPickItem;
    fetchItems: () => Promise<QuickPickItem[] | undefined>;
  }): Promise<QuickPickItem> {
    const separator: QuickPickItem = { label: "", kind: QuickPickItemKind.Separator };
    const input = window.createQuickPick<QuickPickItem>();
    input.placeholder = placeholder;
    input.busy = true;
    input.items = [pinnedItem, separator, loadingItem];

    let open = true;
    void fetchItems().catch(() => undefined).then(fetched => {
      // The user may have picked the pinned item, or left, in the meantime.
      if (!open) { return; }
      input.busy = false;
      input.items = [pinnedItem, separator, ...(fetched?.length ? fetched : [failedItem])];
    });
    try {
      return await this.show<QuickPickItem>(input, step, resolve => [
        input.onDidChangeSelection(([picked]) => {
          if (picked && picked !== loadingItem && picked !== failedItem) { resolve(picked); }
        }),
      ]);
    } finally {
      open = false;
    }
  }

  /** Items with `picked` set are checked at the start. */
  async showQuickPickMany<T extends QuickPickItem>(
    { placeholder, items, ...step }: QuickPickParameters<T> & StepParameters,
  ): Promise<readonly T[]> {
    const input = window.createQuickPick<T>();
    input.placeholder = placeholder;
    input.canSelectMany = true;
    input.items = items;
    // VS Code reads `picked` for window.showQuickPick only.
    input.selectedItems = items.filter(item => item.picked);
    return this.show<readonly T[]>(input, step, resolve => [
      input.onDidAccept(() => resolve(input.selectedItems)),
    ]);
  }

  async showInputBox(
    { prompt, placeholder, value, validate, ...step }: InputBoxParameters & StepParameters,
  ): Promise<string> {
    const input = window.createInputBox();
    input.prompt = prompt;
    input.placeholder = placeholder;
    input.value = value ?? "";
    return this.show<string>(input, step, resolve => [
      input.onDidAccept(async () => {
        const accepted = input.value;
        input.enabled = false;
        input.busy = true;
        const problem = await validate?.(accepted);
        if (!problem) {
          resolve(accepted);
          return;
        }
        input.validationMessage = problem;
        input.enabled = true;
        input.busy = false;
      }),
      input.onDidChangeValue(async text => {
        const problem = await validate?.(text);
        if (text === input.value) { input.validationMessage = problem; }
      }),
    ]);
  }
}

/** Lets the user pick one item. Returns undefined when the user cancels. */
export async function showQuickPick<T extends QuickPickItem>(
  { title, placeholder, items, activeItem, matchOnDescription }: SingleQuickPickParameters<T> & { matchOnDescription?: boolean },
): Promise<T | undefined> {
  if (!activeItem) {
    return window.showQuickPick(items, { title, placeHolder: placeholder, ignoreFocusOut: true, matchOnDescription });
  }
  // window.showQuickPick can't start on an item.
  const input = window.createQuickPick<T>();
  input.title = title;
  input.placeholder = placeholder;
  input.ignoreFocusOut = true;
  input.matchOnDescription = !!matchOnDescription;
  input.items = items;
  input.activeItems = [activeItem];
  return new Promise<T | undefined>(resolve => {
    input.onDidAccept(() => {
      resolve(input.selectedItems[0]);
      input.hide();
    });
    input.onDidHide(() => {
      resolve(undefined);
      input.dispose();
    });
    input.show();
  });
}

/** Lets the user check any number of items. Items with `picked` set are checked at the start. */
export async function showQuickPickMany<T extends QuickPickItem>(
  { title, placeholder, items }: QuickPickParameters<T>,
): Promise<T[] | undefined> {
  return window.showQuickPick(items, {
    title, placeHolder: placeholder, ignoreFocusOut: true, canPickMany: true, matchOnDescription: true,
  });
}

/** Lets the user enter a text. Returns undefined when the user cancels. */
export async function showInputBox(
  { title, prompt, placeholder, value, validate, password }: InputBoxParameters & { password?: boolean },
): Promise<string | undefined> {
  return window.showInputBox({
    title, prompt, placeHolder: placeholder, value, validateInput: validate, password, ignoreFocusOut: true,
  });
}

/** Shows an empty quick pick with a progress bar while `work` prepares the real one. */
export async function showBusyQuickPick<T>(title: string, placeholder: string, work: () => Promise<T>): Promise<T> {
  const input = window.createQuickPick();
  input.title = title;
  input.placeholder = placeholder;
  input.ignoreFocusOut = true;
  input.busy = true;
  input.enabled = false;
  input.show();
  try {
    return await work();
  } finally {
    input.dispose();
  }
}

/** Validation for a value that can't be left out. */
export function requireValue(value: string): string | undefined {
  return value.trim() ? undefined : l10n.t("Enter a value.");
}

/** Map an array of strings to an array of QuickPickItems. */
export function mapToQuickPickItems(labels: string[]): QuickPickItem[] {
  return labels.map(label => ({ label }));
}
