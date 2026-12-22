// The sidebar popovers close each other by name so no feature imports another to close it.
export type Popover = 'room' | 'people' | 'usage' | 'commands' | 'mentions';
const closers = new Map<Popover, () => void>();
export const registerPopover = (name: Popover, close: () => void) => { closers.set(name, close); };
/** Closes exactly the named popovers; each call site names the set it closed before the split. */
export const closePopover = (...names: Popover[]) => { for (const name of names) closers.get(name)?.(); };

// The Room actions, People and Usage panels: a button toggles each, and a mousedown outside or Escape closes it.
export const showPanel = (panel: HTMLElement, button: HTMLElement) => { panel.hidden = false; button.setAttribute('aria-expanded', 'true'); };
export const hidePanel = (panel: HTMLElement, button: HTMLElement) => {
  if (panel.hidden) return;
  panel.hidden = true;
  button.setAttribute('aria-expanded', 'false');
};
const panels = new Set<HTMLElement>();
/** Whether any panel is open: Escape then closes it, and must not also reach the composer (where it stops the turn). */
export const panelOpen = () => [...panels].some((panel) => !panel.hidden);
export function installPanelListeners(panel: HTMLElement, button: HTMLElement, open: () => void, close: () => void, focusOnEscape: HTMLElement | (() => HTMLElement)) {
  panels.add(panel);
  button.addEventListener('click', () => { if (panel.hidden) open(); else close(); });
  document.addEventListener('mousedown', event => {
    if (!panel.hidden && !panel.contains(event.target as Node) && !button.contains(event.target as Node)) close();
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || panel.hidden) return;
    close();
    (typeof focusOnEscape === 'function' ? focusOnEscape() : focusOnEscape).focus();
  });
}
