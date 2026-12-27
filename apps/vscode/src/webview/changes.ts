// The changes card: a turn's files and commits with accept, revert, undo, review and pull request.
import type { WebviewTimelineItem } from "../webview-protocol.js";
import { actionButton, chevron, glyph, icon, node, rememberOpen, toggleDetailsInPlace, togglePreviewInPlace } from "./dom.js";
import { plural } from "./format.js";
import { state } from "./state.js";
import { post } from "./vscode-api.js";
const expandedChangeCards = new Set<string>();
const collapsedChangeCards = new Set<string>();
const expandedDiffFiles = new Set<string>();

/** Whether a turn left something for the card: changed files, or commits. */
export const hasChanges = (item: WebviewTimelineItem) => Boolean(item.changes?.files?.length || item.changes?.commits);

/** "N files changed", with the verb in its own span so a narrow sidebar can drop it before the count is cut. */
function changesTitle(count: number) {
  const title = node('span', 'changes-title', plural(count, 'file', 'files'));
  title.append(node('span', 'changes-verb', ' changed'));
  return title;
}

export function renderChanges(item: WebviewTimelineItem, latest: boolean) {
  const key = item.id;
  const files = item.changes!.files;
  const commits = item.changes!.commits;
  // A div rather than <details>: the Review button cannot live inside a <summary>.
  const details = node('div', 'changes');
  const open = expandedChangeCards.has(key) || (latest && !collapsedChangeCards.has(key));
  const head = node('div', 'changes-head');
  const summary = node('button', 'changes-toggle');
  summary.setAttribute('aria-expanded', String(open));
  const totals = node('span', 'totals num');
  totals.append(node('span', 'add', '+' + item.changes!.additions), node('span', 'del', '−' + item.changes!.deletions));
  // Once everything is committed, Source Control has nothing to review.
  const review = files.length > 0 && actionButton('secondary review', 'eye', 'Review', 'Open Source Control', () => post('reviewChanges'), 'Review', 'action-label review-label');
  if (files.length) summary.append(glyph('files'), changesTitle(files.length), totals);
  else summary.append(glyph('commit'), node('span', 'changes-title', plural(commits?.count ?? 0, 'commit', 'commits')));
  summary.append(node('span', 'spacer'), chevron());
  // In a narrow sidebar the label folds away and the icon stays, so the "N files changed" title keeps its room.
  const pullRequest = latest && state.mode === 'host' && state.connection === 'connected'
    ? actionButton('secondary pull-request', 'pullRequest', 'Pull request', "Open a draft pull request with the room's changes, crediting everyone who prompted", () => post('openPullRequest'), 'Pull request')
    : undefined;
  if (files.length) summary.setAttribute('aria-label', plural(files.length, 'file', 'files') + ' changed, ' + item.changes!.additions + ' additions, ' + item.changes!.deletions + ' deletions');
  head.append(summary);
  const commitsStay = commits ? '. Its commits stay.' : '';
  const turnUndone = Boolean(item.turnId && (state.undoneTurnIds || []).includes(item.turnId));
  if (turnUndone) {
    head.append(node('span', 'undone-label', 'Undone'));
  } else if (item.turnId && item.turnId === state.undoableTurnId && state.canApprove && state.connection === 'connected') {
    head.append(actionButton('secondary undo', 'undo', 'Undo', 'Undo the files this turn changed' + commitsStay, () => post('undoTurn', { turnId: item.turnId }), 'Undo'));
  } else if (item.turnId && state.undoableTurnId && state.canRewind && state.connection === 'connected') {
    // An older turn: going back to it undoes every later turn too. Offered only while nothing runs (undoableTurnId is set).
    head.append(actionButton('secondary undo rewind', 'undo', 'Rewind', 'Restore the files to before this turn, undoing it and every later turn', () => post('rewindTurn', { turnId: item.turnId }), 'Rewind'));
  }
  if (review) head.append(review);
  if (pullRequest) head.append(pullRequest);
  // Diffs are against HEAD, so per-file accept and revert only act on the newest card.
  const fileActions = latest && !turnUndone && state.canApprove && state.connection === 'connected';
  // A running turn may be changing the files again, so what would be staged is not what this card shows.
  const canAccept = fileActions && !state.activeTurnIds?.length;
  const accepted = new Set(state.acceptedFiles || []);

  const list = node('div', 'change-files');
  const template = node('div');
  template.innerHTML = item.diffHtml || '';
  // A file that became a link, or a link a file, has two: one that goes and one that comes.
  const sections = new Map<string, HTMLElement[]>();
  for (const section of template.querySelectorAll<HTMLElement>('.diff-file-preview')) {
    const path = section.dataset.path || '';
    sections.set(path, [...(sections.get(path) ?? []), section]);
  }
  if (commits) {
    const rows = commits.subjects.map(subject => {
      const row = node('div', 'change-commit');
      const label = node('span', 'change-commit-subject', subject);
      label.title = subject;
      row.append(icon('commit'), label);
      return row;
    });
    const more = commits.count - commits.subjects.length;
    if (more > 0) rows.push(node('div', 'change-commit more', 'and ' + more + ' more'));
    list.append(...rows);
  }
  for (const file of files) {
    const entry = node('div', 'change-file-entry');
    const line = node('div', 'change-file-row');
    const row = node('button', 'change-file');
    line.append(row);
    if (fileActions) {
      const actions = node('div', 'file-actions');
      if (canAccept && !accepted.has(file.path)) actions.append(actionButton('icon file-action', 'check', 'Accept ' + file.path, 'Accept (stage) ' + file.path, () => post('acceptFile', { file: file.path, turnId: item.turnId, version: file.version })));
      actions.append(actionButton('icon file-action danger', 'discard', 'Discard changes to ' + file.path, 'Discard changes to ' + file.path, () => post('revertFile', { file: file.path })));
      line.append(actions);
    }
    const shown = sections.get(file.path);
    const separator = file.path.lastIndexOf('/');
    const path = node('span', 'change-path');
    if (separator >= 0) path.append(node('span', 'change-file-dir', file.path.slice(0, separator + 1)));
    path.append(node('span', 'change-file-name', file.path.slice(separator + 1)));
    path.title = file.path;
    row.append(shown ? chevron() : node('span'), path);
    if (accepted.has(file.path)) {
      // Its own grid column, so the counts stay aligned with the other rows.
      const badge = node('span', 'file-accepted');
      badge.append(icon('check'), node('span', '', 'Staged'));
      row.classList.add('staged');
      row.append(badge);
    }
    if (file.binary) row.append(node('span', 'change-binary', 'Binary'));
    else row.append(node('span', 'change-count add num', file.additions ? '+' + file.additions : ''), node('span', 'change-count del num', file.deletions ? '−' + file.deletions : ''));
    if (shown) {
      const previewKey = key + ':' + file.path;
      const preview = node('div', 'diff-preview');
      preview.append(...shown.map(section => section.cloneNode(true)));
      // Each hunk of the newest card can be discarded on its own; the host undoes only the hunk with this ID.
      if (fileActions && state.canRevertHunks) {
        for (const meta of preview.querySelectorAll<HTMLElement>('.diff-meta[data-hunk]')) {
          const hunk = meta.dataset.hunk || '';
          meta.append(actionButton('icon hunk-discard danger', 'discard', 'Discard this change to ' + file.path, 'Discard this change', () => post('revertHunk', { file: file.path, hunk })));
        }
      }
      const isOpen = expandedDiffFiles.has(previewKey);
      preview.hidden = !isOpen;
      row.setAttribute('aria-expanded', String(isOpen));
      row.title = 'Show changes in ' + file.path;
      row.addEventListener('click', event => {
        event.preventDefault(); event.stopPropagation();
        if (togglePreviewInPlace(preview, row)) expandedDiffFiles.add(previewKey); else expandedDiffFiles.delete(previewKey);
        row.focus({ preventScroll: true });
      });
      entry.append(line, preview);
    } else {
      row.title = 'Open ' + file.path;
      row.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); post('openChangedFile', { file: file.path }); });
      entry.append(line);
    }
    list.append(entry);
  }
  const truncated = template.querySelector('.diff-preview-truncated');
  if (truncated) list.append(truncated.cloneNode(true));
  list.hidden = !open;
  summary.addEventListener('click', () => rememberOpen(expandedChangeCards, collapsedChangeCards, key, togglePreviewInPlace(list, summary, 4000)));
  details.append(head, list);
  return details;
}

export function renderPlainDiff(item: WebviewTimelineItem) {
  const details = node('details', 'plain');
  const summary = node('summary', '', (item.title || 'Workspace changes') + (item.status && item.status !== 'completed' ? ' · ' + item.status : ''));
  summary.addEventListener('click', event => toggleDetailsInPlace(event, details, summary));
  details.append(summary, node('pre', '', item.text));
  return details;
}
