import * as vscode from "vscode";
import { plainNotice, plainText } from "./notice.js";

/**
 * Every message box MultiCode shows. Much of what they say comes from elsewhere (the relay, the host, a participant,
 * an agent, gh, the repository), sometimes inside an error that does not look like it, so the text is made safe here
 * and not where it is written; notify.test.ts fails on a call to VS Code's own functions elsewhere. The buttons are
 * MultiCode's own words.
 */
type Show = {
  <T extends string>(message: string, ...items: T[]): Thenable<T | undefined>;
  <T extends string>(message: string, options: vscode.MessageOptions, ...items: T[]): Thenable<T | undefined>;
};

function safely(show: () => (message: string, options: vscode.MessageOptions, ...items: string[]) => Thenable<string | undefined>): Show {
  return ((message: string, first?: string | vscode.MessageOptions, ...rest: string[]) => {
    // A dialog shows its text as it is and keeps its lines; a notification turns `[label](command:…)` into a link.
    if (typeof first === "object" && first.modal) return show()(plainText(message), { ...first, ...(first.detail === undefined ? {} : { detail: plainText(first.detail) }) }, ...rest);
    const [options, items] = typeof first === "object" ? [[first], rest] : [[], first === undefined ? rest : [first, ...rest]];
    return (show() as (message: string, ...others: unknown[]) => Thenable<string | undefined>)(plainNotice(message), ...options, ...items);
  }) as Show;
}

export const notify = {
  info: safely(() => vscode.window.showInformationMessage),
  warn: safely(() => vscode.window.showWarningMessage),
  error: safely(() => vscode.window.showErrorMessage),
};

export const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
