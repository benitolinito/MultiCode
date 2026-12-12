// The webview's one handle on VS Code: posting to the extension and the saved composer choice.
import type { WebviewMessage } from "../webview-protocol.js";
interface ComposerState { model?: unknown; effort?: unknown }
declare function acquireVsCodeApi(): { postMessage(message: WebviewMessage): void; getState(): ComposerState | undefined; setState(state: ComposerState): void };
const vscode = acquireVsCodeApi();
export function post<T extends WebviewMessage['type']>(type: T, extra?: Omit<Extract<WebviewMessage, { type: T }>, 'type'>): void {
  vscode.postMessage({ type, ...extra } as WebviewMessage);
}
/** The model and effort saved before a reload; the keys stay exactly {model, effort}. */
export const loadComposer = () => {
  const saved = vscode.getState() || {};
  return { model: typeof saved.model === 'string' ? saved.model : '', effort: typeof saved.effort === 'string' ? saved.effort : '' };
};
export const saveComposer = (model: string, effort: string) => vscode.setState({ model, effort });
