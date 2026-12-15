/** Styles for the MultiCode chat webview. Every color comes from the active VS Code theme. */
export const chatViewStyles = `
    :root {
      color-scheme: light dark;
      --fg: var(--vscode-foreground);
      --muted: var(--vscode-descriptionForeground);
      --bg: var(--vscode-sideBar-background, var(--vscode-editor-background));
      --line: var(--vscode-widget-border, var(--vscode-panel-border));
      --hc: var(--vscode-contrastBorder, transparent);
      --hover: var(--vscode-toolbar-hoverBackground, var(--vscode-list-hoverBackground));
      --surface: color-mix(in srgb, var(--fg) 5%, var(--bg));
      --bubble: var(--vscode-chat-requestBackground, color-mix(in srgb, var(--fg) 9%, var(--bg)));
      --focus: var(--vscode-focusBorder);
      --add: var(--vscode-gitDecoration-addedResourceForeground, var(--vscode-charts-green));
      --del: var(--vscode-gitDecoration-deletedResourceForeground, var(--vscode-charts-red));
      --mono: var(--vscode-editor-font-family, ui-monospace, Menlo, monospace);
      --ease: cubic-bezier(.2, .8, .2, 1);
      --ease-out: cubic-bezier(.16, 1, .3, 1);
      --fast: 120ms;
      --medium: 200ms;
      --gutter: 14px;
    }
    /* Native controls (checkboxes, radios, scrollbars, selects) follow VS Code's theme, not the OS appearance. */
    body.vscode-light, body.vscode-high-contrast-light { color-scheme: light; }
    body.vscode-dark, body.vscode-high-contrast:not(.vscode-high-contrast-light) { color-scheme: dark; }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    html, body { height: 100%; }
    body { margin: 0; color: var(--fg); background: var(--bg); font: 13px/1.5 var(--vscode-font-family); overflow: hidden; -webkit-font-smoothing: antialiased; }
    ::selection { background: var(--vscode-editor-selectionBackground); }
    ::-webkit-scrollbar { width: 10px; height: 10px; }
    ::-webkit-scrollbar-track, ::-webkit-scrollbar-corner { background: transparent; }
    ::-webkit-scrollbar-thumb { background: var(--vscode-scrollbarSlider-background); border: 3px solid transparent; border-radius: 999px; background-clip: padding-box; }
    ::-webkit-scrollbar-thumb:hover { background: var(--vscode-scrollbarSlider-hoverBackground); background-clip: padding-box; }
    ::-webkit-scrollbar-thumb:active { background: var(--vscode-scrollbarSlider-activeBackground); background-clip: padding-box; }
    :focus { outline: none; }
    :focus-visible { outline: 1px solid var(--focus); outline-offset: 1px; }
    input:focus-visible, textarea:focus-visible { outline: none; }
    .num, time { font-variant-numeric: tabular-nums; }
    svg.i { width: 16px; height: 16px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.4; stroke-linecap: round; stroke-linejoin: round; }
    button, textarea, input, select { font: inherit; color: inherit; }
    button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 26px; padding: 4px 11px; color: var(--vscode-button-foreground); background: var(--vscode-button-background); border: 1px solid var(--vscode-button-border, transparent); border-radius: 4px; cursor: pointer; white-space: nowrap; transition: background-color var(--fast) ease, color var(--fast) ease, opacity var(--fast) ease; }
    button:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
    button.secondary { color: var(--vscode-button-secondaryForeground, var(--fg)); background: var(--vscode-button-secondaryBackground, transparent); }
    button.secondary:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground, var(--hover)); }
    button.ghost { color: var(--muted); background: transparent; border-color: transparent; }
    button.ghost:hover:not(:disabled) { color: var(--fg); background: var(--hover); }
    button.icon { width: 26px; min-height: 26px; padding: 0; color: var(--fg); background: transparent; border-color: transparent; border-radius: 5px; }
    button.icon:hover:not(:disabled) { background: var(--hover); }
    button:disabled { opacity: .45; cursor: default; }
    input, textarea { color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, var(--line)); border-radius: 4px; padding: 5px 8px; }
    input:focus, textarea:focus { border-color: var(--focus); }
    input::placeholder, textarea::placeholder { color: var(--vscode-input-placeholderForeground, var(--muted)); }

    #app { height: 100vh; display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: auto 0 minmax(0, 1fr) auto; container-type: inline-size; }
    .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
    .progress { position: relative; z-index: 2; height: 2px; overflow: hidden; pointer-events: none; }
    .progress.active::before { content: ''; position: absolute; inset: 0 auto 0 0; width: 30%; background: var(--vscode-progressBar-background); animation: progress 1.6s var(--ease) infinite; }
    @keyframes progress { from { transform: translateX(-100%); } to { transform: translateX(340%); } }

    /* Header: room, agent, people, actions on one line */
    header { position: relative; display: flex; align-items: center; gap: 8px; min-height: 38px; padding: 5px 8px 5px var(--gutter); border-bottom: 1px solid var(--line); }
    .status { width: 7px; height: 7px; flex: none; border-radius: 50%; background: var(--vscode-disabledForeground, var(--muted)); transition: background-color var(--medium) ease; }
    .status.connected { background: var(--vscode-testing-iconPassed, var(--vscode-charts-green)); }
    .status.starting, .status.stopping { background: var(--vscode-charts-yellow); animation: breathe 1.4s ease-in-out infinite; }
    .status.error { background: var(--vscode-testing-iconFailed, var(--vscode-errorForeground)); }
    .title { display: flex; align-items: baseline; gap: 6px; min-width: 0; flex: 1; }
    .room { overflow: hidden; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
    .agent-name { flex: none; color: var(--muted); font-size: 12px; }
    #people { display: flex; align-items: center; min-height: 0; padding: 2px 3px 2px 4px; background: transparent; border: 0; border-radius: 14px; }
    #people:empty { display: none; }
    #people:hover, #people[aria-expanded="true"] { background: var(--hover); }
    .people-panel { position: absolute; top: calc(100% + 4px); right: 8px; z-index: 6; width: min(300px, calc(100vw - 16px)); max-height: 60vh; overflow-y: auto; padding: 8px 10px; color: var(--vscode-quickInput-foreground, var(--fg)); background: var(--vscode-quickInput-background, var(--vscode-editorWidget-background, var(--bg))); border: 1px solid var(--vscode-widget-border, var(--line)); border-radius: 8px; font-size: 12.5px; }
    .people-panel[hidden] { display: none; }
    .people-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 4px; }
    .people-head span { color: var(--muted); font-size: 11.5px; }
    .person { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; column-gap: 8px; padding: 6px 0; border-top: 1px solid var(--line); }
    .person:first-of-type { border-top: 0; }
    .person-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
    .person-name span { color: var(--muted); font-weight: 400; }
    .person-detail { grid-column: 2; color: var(--muted); font-size: 11.5px; }
    .person-roles { grid-column: 2; display: flex; flex-wrap: wrap; gap: 4px 12px; margin-top: 4px; }
    .person-roles label { display: inline-flex; align-items: center; gap: 5px; color: var(--fg); font-size: 12px; cursor: pointer; }
    .person-roles input { margin: 0; accent-color: var(--focus); }
    .people-foot { margin-top: 6px; color: var(--muted); font-size: 11px; }
    .tools { display: flex; align-items: center; gap: 1px; }

    /* Participant identity: an initials disc in a theme chart color */
    .who { --who: var(--vscode-charts-blue); display: inline-grid; place-items: center; width: 20px; height: 20px; flex: none; border-radius: 50%; color: var(--who); background: color-mix(in srgb, var(--who) 22%, var(--bg)); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--who) 45%, transparent); font-size: 9.5px; font-weight: 700; line-height: 1; letter-spacing: .02em; user-select: none; }
    #people .who { width: 22px; height: 22px; margin-left: -5px; border: 2px solid var(--bg); box-shadow: none; box-sizing: content-box; }
    #people .who:first-child { margin-left: 0; }
    #people .who.entering { animation: pop var(--medium) var(--ease-out) both; }
    #people .more { color: var(--muted); background: var(--surface); }

    /* Conversation */
    #conversation { overflow-y: auto; overflow-anchor: none; padding: 16px var(--gutter) 24px; -webkit-mask-image: linear-gradient(#000 calc(100% - 18px), transparent); mask-image: linear-gradient(#000 calc(100% - 18px), transparent); }
    .item { margin: 0 0 18px; }
    .item.entering { animation: rise var(--medium) var(--ease-out) both; }
    .item.user + .item.activity, .item.user + .item.assistant { margin-top: -4px; }

    .item.user { display: flex; flex-direction: column; align-items: flex-end; margin-top: 26px; }
    .item.user:first-child { margin-top: 0; }
    .byline { display: flex; align-items: center; gap: 6px; margin: 0 2px 5px; color: var(--muted); font-size: 11.5px; }
    .byline .who { width: 16px; height: 16px; font-size: 8px; }
    .byline strong { color: var(--fg); font-weight: 600; }
    .byline time { opacity: .8; }
    .bubble { max-width: min(92%, 560px); padding: 8px 12px; overflow-wrap: anywhere; color: var(--fg); background: var(--bubble); border: 1px solid var(--vscode-chat-requestBorder, var(--hc)); border-radius: 12px 12px 4px 12px; }

    .item.assistant .markdown { color: var(--fg); }
    /* Claude Code's extension marks each agent message with a dot in the left gutter, in line with the step icons. */
    .item.assistant { position: relative; padding-left: 23px; }
    .item.assistant::before { content: ''; position: absolute; top: 8px; left: 5px; width: 6px; height: 6px; border-radius: 50%; background: var(--muted); opacity: .7; }
    details.thought > summary, div.thought { display: flex; align-items: center; gap: 7px; width: fit-content; max-width: 100%; min-height: 24px; margin-left: -4px; padding: 2px 6px 2px 4px; color: var(--muted); border-radius: 5px; font-size: 12.5px; user-select: none; }
    details.thought > summary { cursor: pointer; list-style: none; }
    details.thought > summary::-webkit-details-marker { display: none; }
    details.thought > summary:hover { color: var(--fg); background: var(--hover); }
    .thought .dot { display: inline-grid; place-items: center; width: 16px; height: 16px; flex: none; }
    .thought .dot::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: currentColor; opacity: .7; }
    .thought.running .dot::before { animation: breathe 1.4s ease-in-out infinite; }
    .thought-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    details.thought > summary .chev { opacity: 0; }
    details.thought > summary:hover .chev, details.thought > summary:focus-visible .chev, details.thought[open] > summary .chev { opacity: 1; }
    details.thought[open] > summary .chev { transform: rotate(90deg); }
    .thought-body { max-height: 320px; overflow-y: auto; margin: 2px 0 4px 23px; color: var(--muted); font-size: 12.5px; }
    /* A thought joins the reply it led to with a thin line, as in Claude Code. */
    .item.thought-item:not(:has(details[open])) + .item.assistant::after { content: ''; position: absolute; top: -26px; left: 7.5px; width: 1px; height: 31px; background: var(--line); }

    .item.system { display: flex; align-items: center; gap: 10px; margin: 14px 0; color: var(--muted); font-size: 11.5px; }
    .item.system::before, .item.system::after { content: ''; flex: 1; height: 1px; background: color-mix(in srgb, var(--line) 70%, transparent); }
    .item.system span { max-width: 80%; overflow: hidden; text-align: center; text-overflow: ellipsis; white-space: nowrap; }
    .item.system.warning, .activity.warning .activity-label { color: color-mix(in srgb, var(--vscode-charts-orange) 62%, var(--fg)); }
    .item.error { display: flex; align-items: flex-start; gap: 8px; padding: 8px 10px; color: var(--vscode-errorForeground); background: var(--vscode-inputValidation-errorBackground, color-mix(in srgb, var(--vscode-errorForeground) 9%, var(--bg))); border: 1px solid var(--vscode-inputValidation-errorBorder, color-mix(in srgb, var(--vscode-errorForeground) 40%, transparent)); border-radius: 6px; font-size: 12px; overflow-wrap: anywhere; }
    .item.error svg.i { margin-top: 1px; }
    .item.error .error-text { color: var(--fg); }

    /* Markdown */
    .markdown { white-space: normal; overflow-wrap: anywhere; }
    .markdown > :first-child { margin-top: 0; }
    .markdown > :last-child { margin-bottom: 0; }
    .markdown p { margin: 0 0 9px; }
    .markdown h1, .markdown h2, .markdown h3, .markdown h4, .markdown h5, .markdown h6 { margin: 14px 0 6px; line-height: 1.3; font-weight: 600; }
    .markdown h1 { font-size: 16px; } .markdown h2 { font-size: 14.5px; } .markdown h3, .markdown h4, .markdown h5, .markdown h6 { font-size: 13px; }
    .markdown ul, .markdown ol { margin: 4px 0 9px; padding-left: 20px; }
    .markdown li { margin: 3px 0; }
    .markdown li::marker { color: var(--muted); }
    .markdown blockquote { margin: 8px 0; padding: 0 0 0 10px; border-left: 2px solid var(--vscode-textBlockQuote-border, var(--line)); color: var(--muted); }
    .markdown code { padding: 1px 4px; border-radius: 4px; color: var(--vscode-textPreformat-foreground); background: var(--vscode-textCodeBlock-background, var(--surface)); font: 12px/1.4 var(--mono); }
    .markdown pre { margin: 8px 0 10px; padding: 9px 11px; max-height: 320px; overflow: auto; border: 1px solid var(--line); border-radius: 6px; background: var(--vscode-textCodeBlock-background, var(--surface)); }
    .markdown pre code { padding: 0; background: transparent; white-space: pre; color: var(--vscode-editor-foreground, var(--fg)); }
    .markdown a { color: var(--vscode-textLink-foreground); text-decoration: none; }
    .markdown a:hover { color: var(--vscode-textLink-activeForeground); text-decoration: underline; }
    .markdown hr { border: 0; border-top: 1px solid var(--line); margin: 12px 0; }
    .markdown table { display: block; max-width: 100%; overflow-x: auto; border-collapse: collapse; margin: 8px 0; font-size: 12px; }
    .markdown th, .markdown td { padding: 4px 8px; border: 1px solid var(--line); text-align: left; }
    .markdown th { font-weight: 600; background: var(--surface); }
    .tok-keyword { color: var(--vscode-symbolIcon-keywordForeground, #c586c0); }
    .tok-string { color: var(--vscode-symbolIcon-stringForeground, #ce9178); }
    .tok-number { color: var(--vscode-symbolIcon-numberForeground, #b5cea8); }
    .tok-comment { color: var(--muted); font-style: italic; }
    .tok-function { color: var(--vscode-symbolIcon-functionForeground, #dcdcaa); }
    .tok-type { color: var(--vscode-symbolIcon-classForeground, #4ec9b0); }
    .tok-property { color: var(--vscode-symbolIcon-propertyForeground, #9cdcfe); }
    .tok-constant { color: var(--vscode-symbolIcon-constantForeground, #569cd6); }
    .tok-operator { color: var(--vscode-symbolIcon-operatorForeground, var(--fg)); }

    /* Activity: one quiet line per burst of agent work, steps underneath */
    details > summary { list-style: none; }
    details > summary::-webkit-details-marker { display: none; }
    .chev { width: 12px; height: 12px; color: var(--muted); opacity: .55; transition: opacity var(--fast) ease, transform var(--fast) var(--ease); }
    summary:hover .chev, summary:focus-visible .chev, details[open] > summary .chev, .changes-toggle:hover .chev, .changes-toggle:focus-visible .chev, .changes-toggle[aria-expanded="true"] .chev { opacity: 1; }
    .changes-toggle[aria-expanded="true"] .chev { transform: rotate(90deg); }
    .activity.running[open] > summary .when-closed, .activity.running:not([open]) > summary .when-open { display: none; }
    details[open] > summary .chev { transform: rotate(90deg); }
    details.activity > summary { display: flex; align-items: center; gap: 7px; width: fit-content; max-width: 100%; min-height: 24px; margin-left: -4px; padding: 2px 6px 2px 4px; color: var(--muted); border-radius: 5px; cursor: pointer; user-select: none; font-size: 12.5px; }
    details.activity > summary:hover { color: var(--fg); background: var(--hover); }
    .activity-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .activity-time { flex: none; opacity: .8; }
    .activity.running > summary { color: var(--fg); }
    .activity.failed > summary .glyph { color: var(--vscode-errorForeground); }
    .glyph { display: inline-grid; place-items: center; width: 16px; height: 16px; flex: none; color: var(--muted); }
    .glyph svg { width: 15px; height: 15px; }
    .spinner { animation: spin .9s linear infinite; transform-origin: 50% 50%; }
    .spinner .track { opacity: .25; }
    .steps { position: relative; max-height: min(46vh, 380px); margin: 3px 0 2px 3px; padding: 2px 0 2px 11px; overflow-y: auto; overscroll-behavior: contain; border-left: 1px solid var(--line); }
    details.step > summary { display: grid; grid-template-columns: 16px minmax(0, 1fr) auto 12px; align-items: center; gap: 7px; min-height: 24px; padding: 1px 4px; color: var(--muted); border-radius: 4px; cursor: pointer; user-select: none; font-size: 12px; }
    details.step > summary:hover { color: var(--fg); background: var(--hover); }
    details.step.entering { animation: rise var(--medium) var(--ease-out) both; }
    .step-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .step-label code { font: 11.5px/1 var(--mono); }
    .step-time { opacity: .75; font-size: 11px; }
    .step.running .step-label { color: var(--fg); }
    .step.failed .step-label, .step.failed .glyph, .step.failed .step-time { color: var(--vscode-errorForeground); }
    .step-output { margin: 2px 0 6px 23px; padding: 7px 9px; max-height: 240px; overflow: auto; color: var(--muted); background: var(--vscode-textCodeBlock-background, var(--surface)); border: 1px solid var(--hc); border-radius: 5px; white-space: pre-wrap; overflow-wrap: anywhere; font: 11.5px/1.5 var(--mono); }
    .step-markdown { margin: 2px 0 6px 23px; color: var(--muted); font-size: 12px; }

    /* Changes: a slim summary row that opens into per-file diffs */
    .changes { margin-top: 8px; overflow: hidden; border: 1px solid var(--line); border-radius: 8px; }
    .changes-head { display: flex; align-items: center; gap: 4px; padding-right: 6px; }
    .changes-head:hover { background: var(--hover); }
    button.changes-toggle { flex: 1; min-width: 0; justify-content: flex-start; gap: 8px; min-height: 34px; padding: 4px 4px 4px 10px; color: var(--fg); background: transparent; border: 0; border-radius: 0; font-size: 12.5px; }
    button.changes-toggle:hover:not(:disabled) { background: transparent; }
    button.changes-toggle:focus-visible { outline-offset: -2px; }
    .changes-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
    .add { color: var(--add); }
    .del { color: var(--del); }
    .totals { display: flex; gap: 6px; flex: none; font: 12px/1 var(--mono); }
    .changes .spacer { flex: 1; }
    .changes button.review, .changes button.pull-request { min-height: 22px; padding: 2px 8px; font-size: 11.5px; }
    .change-files { border-top: 1px solid var(--line); }
    .change-file-entry + .change-file-entry { border-top: 1px solid color-mix(in srgb, var(--line) 55%, transparent); }
    .changes button.undo { gap: 4px; min-height: 22px; padding: 2px 8px 2px 6px; font-size: 11.5px; }
    .changes button.undo svg.i, .changes button.pull-request svg.i { width: 13px; height: 13px; }
    .changes button.pull-request, .changes button.review { gap: 4px; padding-left: 6px; }
    .changes button.review svg.i { width: 13px; height: 13px; }
    .undone-label { padding: 0 6px; color: var(--muted); font-size: 11.5px; }
    .change-file-row { position: relative; display: flex; align-items: center; }
    .change-file-row:hover { background: var(--vscode-list-hoverBackground); }
    .change-file-row button.change-file:hover { background: transparent; }
    button.change-file.staged { grid-template-columns: 12px minmax(0, 1fr) auto auto auto; }
    .file-accepted { display: inline-flex; align-items: center; gap: 3px; color: var(--add); font-size: 11px; }
    .file-accepted svg.i { width: 12px; height: 12px; }
    /* Hover-revealed, as in Source Control; always shown to keyboard focus. */
    .file-actions { position: absolute; top: 50%; right: 6px; display: flex; gap: 1px; padding-left: 6px; transform: translateY(-50%); background: var(--vscode-list-hoverBackground, var(--surface)); border-radius: 5px; opacity: 0; pointer-events: none; transition: opacity var(--fast) ease; }
    .change-file-row:hover .file-actions, .file-actions:focus-within { opacity: 1; pointer-events: auto; }
    .file-actions button.file-action { width: 22px; min-height: 22px; color: var(--muted); }
    .file-actions button.file-action:hover:not(:disabled) { color: var(--fg); }
    .file-actions button.file-action.danger:hover:not(:disabled) { color: var(--del); }
    .file-actions svg.i { width: 13px; height: 13px; }
    button.change-file { display: grid; grid-template-columns: 12px minmax(0, 1fr) auto auto; align-items: center; gap: 7px; width: 100%; min-height: 28px; padding: 3px 10px 3px 8px; color: var(--muted); background: transparent; border: 0; border-radius: 0; text-align: left; font-size: 12px; }
    button.change-file:hover { background: var(--vscode-list-hoverBackground); }
    button.change-file .chev { opacity: .7; }
    button.change-file[aria-expanded="true"] .chev { transform: rotate(90deg); }
    .change-path { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; direction: ltr; }
    .change-file-name { color: var(--fg); }
    .change-count { min-width: 26px; text-align: right; font: 11.5px/1 var(--mono); }
    .change-binary { grid-column: auto / span 2; color: var(--muted); font-size: 11px; }
    .diff-preview { max-height: 380px; overflow: auto; border-top: 1px solid color-mix(in srgb, var(--line) 55%, transparent); background: var(--vscode-editor-background); }
    .diff-preview .diff-file-heading { display: none; }
    .diff-file-preview + .diff-file-preview { border-top: 1px solid var(--line); }
    .diff-file-heading { position: sticky; top: 0; z-index: 1; padding: 5px 10px; overflow: hidden; color: var(--muted); background: var(--vscode-editor-background); font: 11px/1.4 var(--mono); text-overflow: ellipsis; white-space: nowrap; }
    .diff-lines { min-width: max-content; width: 100%; padding: 3px 0; }
    .diff-line { display: grid; grid-template-columns: 12px 34px 34px minmax(max-content, 1fr); min-height: 19px; border-left: 2px solid transparent; font: 11.5px/19px var(--mono); }
    .diff-line code { display: block; padding: 0 10px 0 7px; color: var(--vscode-editor-foreground); white-space: pre; }
    .diff-marker { color: var(--vscode-editorLineNumber-foreground); text-align: center; user-select: none; }
    .diff-gutter { padding-right: 6px; color: var(--vscode-editorLineNumber-foreground); text-align: right; user-select: none; }
    .diff-add { border-left-color: var(--add); background: var(--vscode-diffEditor-insertedLineBackground, color-mix(in srgb, var(--add) 14%, transparent)); }
    .diff-delete { border-left-color: var(--del); background: var(--vscode-diffEditor-removedLineBackground, color-mix(in srgb, var(--del) 14%, transparent)); }
    .diff-add .diff-marker, .diff-add .diff-gutter { color: var(--add); }
    .diff-delete .diff-marker, .diff-delete .diff-gutter { color: var(--del); }
    .diff-meta { grid-template-columns: 46px 34px minmax(max-content, 1fr); color: var(--muted); background: color-mix(in srgb, var(--vscode-textLink-foreground) 7%, transparent); }
    .diff-meta code { color: var(--muted); font-style: italic; }
    .diff-preview-truncated { padding: 7px 10px; color: var(--muted); border-top: 1px solid var(--line); font-size: 11px; }
    details.plain { border: 1px solid var(--line); border-radius: 8px; }
    details.plain > summary { padding: 6px 10px; color: var(--muted); cursor: pointer; font-size: 12px; }
    details.plain pre { margin: 0; padding: 8px 10px; max-height: 280px; overflow: auto; border-top: 1px solid var(--line); white-space: pre-wrap; overflow-wrap: anywhere; font: 11.5px/1.5 var(--mono); }

    /* Decisions: approvals and agent questions */
    .decision { overflow: hidden; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); font-size: 12.5px; transition: border-color var(--medium) ease, box-shadow var(--medium) ease; }
    .decision.pending { border-color: var(--focus); box-shadow: 0 0 0 1px var(--focus); }
    .decision.pending.flash { animation: flash 900ms var(--ease) 1; }
    .decision.pending.observing { border-color: var(--line); box-shadow: none; }
    .decision.pending.observing .decision-head svg.i { color: var(--muted); }
    .decision.pending.observing.flash { animation: none; }
    .decision-body { display: grid; gap: 8px; padding: 11px 12px 10px; }
    .decision-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .decision-head svg.i { color: var(--muted); }
    .decision.pending .decision-head svg.i { color: var(--focus); }
    .decision-title { min-width: 0; flex: 1; font-size: 13px; font-weight: 600; line-height: 1.35; }
    .decision-state { flex: none; color: var(--muted); font-size: 11.5px; }
    .decision-state.approved, .decision-state.answered { color: var(--vscode-testing-iconPassed, var(--muted)); }
    .decision-state.declined, .decision-state.cancelled, .decision-state.expired { color: var(--muted); }
    .decision.settled { background: transparent; }
    .decision.settled .decision-body { padding-block: 8px; }
    .decision.settled .decision-title { font-weight: 500; color: var(--muted); font-size: 12.5px; }
    .decision-command { margin: 0; padding: 7px 9px; max-height: 180px; overflow: auto; color: var(--vscode-textPreformat-foreground); background: var(--vscode-textCodeBlock-background, var(--bg)); border: 1px solid var(--hc); border-radius: 5px; white-space: pre-wrap; overflow-wrap: anywhere; font: 12px/1.5 var(--mono); }
    /* A command, cwd and file paths in logical order, so right-to-left letters can't swap the words or path segments between
       them. The cost: Hebrew, Arabic or Persian words in them (a commit message, a folder name) draw letter-reversed. */
    .decision-logical { direction: ltr; unicode-bidi: bidi-override; }
    .decision-meta { overflow: hidden; color: var(--muted); font: 11px/1.4 var(--mono); text-overflow: ellipsis; white-space: nowrap; }
    .decision-permissions { display: grid; gap: 2px; min-width: 0; margin: 0; padding: 0; list-style: none; font: 11.5px/1.45 var(--mono); }
    .decision-permissions li { white-space: pre-wrap; overflow-wrap: anywhere; }
    .decision .markdown { max-height: 320px; overflow: auto; padding: 8px 10px; background: var(--bg); border: 1px solid var(--line); border-radius: 6px; }
    .decision-reason { color: var(--muted); line-height: 1.45; overflow-wrap: anywhere; }
    .decision-files { display: grid; gap: 8px; min-width: 0; }
    .decision-file { display: grid; gap: 4px; min-width: 0; }
    .decision-file-content { max-height: 320px; white-space: pre; overflow-wrap: normal; }
    .decision-diff { max-height: 320px; overflow: auto; border: 1px solid var(--line); border-radius: 5px; background: var(--vscode-editor-background); }
    .decision-show-all { justify-self: start; }
    .decision-truncated { color: var(--vscode-editorWarning-foreground, var(--muted)); line-height: 1.45; overflow-wrap: anywhere; }
    .decision-danger { padding: 6px 9px; color: var(--vscode-errorForeground); background: var(--vscode-inputValidation-errorBackground, color-mix(in srgb, var(--vscode-errorForeground) 9%, var(--bg))); border: 1px solid var(--vscode-inputValidation-errorBorder, color-mix(in srgb, var(--vscode-errorForeground) 40%, transparent)); border-radius: 5px; font-weight: 600; line-height: 1.45; overflow-wrap: anywhere; }
    .decision-actions button.confirming { background: var(--vscode-inputValidation-warningBackground, var(--vscode-button-background)); outline: 1px solid var(--vscode-editorWarning-foreground, var(--focus)); }
    .decision-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 0 12px 11px; }
    .decision-actions .spacer { flex: 1; }
    .decision-waiting { padding: 0 12px 11px; color: var(--muted); font-size: 12px; }
    .question { display: grid; gap: 5px; }
    .question strong { font-weight: 600; }
    .option { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 8px; align-items: start; padding: 6px 8px; border: 1px solid var(--line); border-radius: 6px; cursor: pointer; }
    .option:hover { background: var(--hover); }
    .option:has(input:checked) { border-color: var(--focus); }
    .option input { margin: 2px 0 0; accent-color: var(--focus); }
    .option small { display: block; color: var(--muted); font-size: 11.5px; }
    .freeform { width: 100%; min-height: 54px; resize: vertical; }

    /* Empty state */
    .empty { min-height: 100%; display: grid; align-content: center; justify-items: center; gap: 4px; padding: 24px 8px 48px; text-align: center; animation: rise 260ms var(--ease-out) both; }
    .empty img { width: 40px; height: 40px; margin-bottom: 10px; }
    .empty h2 { margin: 0; font-size: 15px; font-weight: 600; }
    .empty p { max-width: 260px; margin: 0 0 14px; color: var(--muted); }
    .empty .actions { display: flex; gap: 8px; }
    .join-form { display: none; width: 100%; max-width: 300px; margin-top: 12px; gap: 6px; }
    .join-form.visible { display: flex; animation: rise var(--medium) var(--ease-out) both; }
    .join-form input { min-width: 0; flex: 1; font-family: var(--mono); font-size: 12px; }

    /* Footer: decisions pill, up-next queue, composer */
    footer { padding: 0 10px 10px; }
    .pending-pill { display: none; width: 100%; justify-content: flex-start; margin: 0 0 8px; padding: 5px 10px; color: var(--fg); background: var(--surface); border: 1px solid var(--focus); border-radius: 6px; font-size: 12px; }
    .pending-pill.visible { display: flex; }
    .pending-pill:hover { background: var(--hover); }
    .pending-pill svg.i { color: var(--focus); }
    .pending-pill.observing { color: var(--muted); border-color: var(--line); }
    .pending-pill.observing svg.i { color: var(--muted); }
    /* The agent's checklist (Claude's todos, Codex's plan) */
    .plan-tray { display: none; margin-bottom: 8px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); }
    .plan-tray.visible { display: block; animation: rise var(--medium) var(--ease-out) both; }
    .plan-toggle { display: flex; width: 100%; align-items: center; justify-content: flex-start; gap: 6px; min-height: 28px; padding: 3px 8px; color: var(--muted); background: transparent; border: 0; border-radius: 8px; font-size: 11.5px; text-align: left; }
    .plan-toggle:hover { background: var(--hover); }
    .plan-toggle strong { color: var(--fg); font-weight: 600; }
    .plan-toggle .plan-current { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .plan-toggle .chev { transition: transform var(--fast) ease; }
    .plan-tray.open .plan-toggle .chev { transform: rotate(90deg); }
    .plan-list { display: none; margin: 0; padding: 2px 8px 7px; list-style: none; max-height: 132px; overflow-y: auto; overscroll-behavior: contain; }
    .plan-tray.open .plan-list { display: block; }
    .plan-step { display: flex; align-items: flex-start; gap: 7px; padding: 2px 0; font-size: 12.5px; line-height: 1.4; }
    .plan-mark { display: inline-flex; flex: none; align-items: center; justify-content: center; width: 14px; height: 14px; margin-top: 2px; border: 1px solid var(--muted); border-radius: 4px; }
    .plan-mark svg.i { width: 11px; height: 11px; }
    .plan-step.completed { color: var(--muted); }
    .plan-step.completed .plan-text { text-decoration: line-through; }
    .plan-step.completed .plan-mark { color: var(--add); border-color: var(--add); }
    .plan-step.in_progress .plan-text { font-weight: 600; }
    .plan-step.in_progress .plan-mark { border-color: var(--focus); }
    .plan-step.in_progress .plan-mark::after { content: ""; width: 6px; height: 6px; border-radius: 2px; background: var(--focus); }
    .plan-explanation { margin: 0 0 4px; color: var(--muted); font-size: 12px; }
    #queue { display: none; margin-bottom: 8px; }
    #queue.visible { display: block; }
    .queue-head { display: flex; align-items: baseline; gap: 6px; padding: 0 4px 4px; color: var(--muted); font-size: 11.5px; }
    .queue-head strong { color: var(--fg); font-weight: 600; }
    .queue-head .spacer { flex: 1; }
    .queue-list { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1px; max-height: 172px; overflow-y: auto; border: 1px solid var(--line); border-radius: 8px; background: var(--line); }
    .queue-item { background: var(--bg); }
    .queue-item.entering { animation: rise var(--medium) var(--ease-out) both; }
    .queue-row { position: relative; display: flex; align-items: center; gap: 8px; min-height: 34px; padding: 4px 8px; }
    .queue-row .who { width: 18px; height: 18px; font-size: 8.5px; }
    .queue-editing { color: var(--muted); font-size: 12px; }
    .queue-text { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; }
    /* Like the changed-file actions: they cover the end of the line on hover instead of always reserving its width. */
    .queue-actions { position: absolute; top: 50%; right: 4px; display: flex; align-items: center; gap: 1px; padding-left: 10px; transform: translateY(-50%); background: linear-gradient(to right, transparent, var(--bg) 10px); opacity: 0; pointer-events: none; transition: opacity var(--fast) ease; }
    .queue-row:hover .queue-actions, .queue-row:focus-within .queue-actions { opacity: 1; pointer-events: auto; }
    .queue-actions button.icon { width: 24px; min-height: 24px; color: var(--muted); }
    .queue-actions button.icon:hover { color: var(--fg); }
    .queue-actions button.steer { min-height: 22px; padding: 1px 7px; color: var(--vscode-textLink-foreground); background: transparent; border-color: transparent; font-size: 11.5px; }
    .queue-actions button.steer:hover:not(:disabled) { background: var(--hover); }
    .queue-editor { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; padding: 0 8px 8px 34px; }
    .queue-editor textarea { width: 100%; min-width: 0; min-height: 54px; resize: vertical; }
    .queue-editor-actions { display: flex; justify-content: flex-end; gap: 6px; }
    .queue-editor-actions button { min-height: 22px; padding: 2px 9px; font-size: 11.5px; }

    .composer { position: relative; border: 1px solid var(--vscode-input-border, var(--line)); border-radius: 10px; background: var(--vscode-input-background); transition: border-color var(--fast) ease; }
    .composer:focus-within { border-color: var(--focus); }
    .composer.disabled { opacity: .6; }
    .composer.watching textarea { cursor: default; }
    .composer.watching textarea::placeholder { color: var(--muted); }
    .composer textarea { display: block; width: 100%; min-height: 44px; max-height: 200px; margin: 0; padding: 9px 11px 2px; resize: none; color: var(--vscode-input-foreground); background: transparent; border: 0; border-radius: 10px 10px 0 0; line-height: 1.45; }
    .composer textarea:focus-visible { outline: none; }
    .composerbar { display: flex; align-items: center; gap: 2px; min-width: 0; padding: 4px 5px 5px 6px; }
    /* Like Claude Code: model and effort share one pill on the left, the approval mode sits by Send. The controls stay visible, like Codex's, because they apply to the whole room. */
    .model-group { display: inline-flex; flex: 0 1 auto; align-items: center; min-width: 0; height: 24px; margin-left: 2px; border-radius: 12px; background: color-mix(in srgb, var(--fg) 7%, transparent); }
    .model-group.hidden { display: none; }
    .picker { --tint: var(--muted); position: relative; display: inline-flex; flex: 0 1 auto; align-items: center; min-width: 0; height: 24px; border-radius: 12px; color: var(--muted); transition: background-color var(--fast) ease, color var(--fast) ease; }
    .picker:hover { color: var(--fg); background: var(--hover); }
    .picker select { field-sizing: content; min-width: 0; max-width: 150px; height: 24px; padding: 0 9px; color: inherit; background: transparent; border: 0; border-radius: 12px; outline: none; cursor: pointer; font-size: 11.5px; text-overflow: ellipsis; appearance: none; -webkit-appearance: none; }
    .picker select:focus-visible { outline: 1px solid var(--focus); outline-offset: -1px; }
    .picker select:disabled { cursor: default; }
    .picker:has(select:disabled) { opacity: .55; }
    .picker:has(select:disabled):hover { background: transparent; color: var(--muted); }
    .model-group .picker:first-child { color: var(--fg); }
    .model-group .picker:first-child select { padding-right: 3px; }
    .model-group .picker.effort select { padding-left: 3px; }
    .model-group .picker:hover { background: color-mix(in srgb, var(--fg) 8%, transparent); }
    .model-group .picker.hidden + .picker.effort select, .model-group .picker:first-child:has(+ .picker.hidden) select { padding: 0 9px; }
    .picker-icon { display: inline-flex; flex: none; margin-left: 8px; pointer-events: none; }
    .picker-icon + select { padding-left: 5px; }
    .picker-icon svg.i { width: 12px; height: 12px; }
    .picker.mode { margin-right: 4px; }
    .picker.mode[data-mode="auto-edit"] { --tint: var(--vscode-charts-orange); }
    .picker.mode[data-mode="plan"] { --tint: var(--vscode-charts-blue); }
    .picker.mode:is([data-mode="auto-edit"], [data-mode="plan"]) { color: color-mix(in srgb, var(--tint) 62%, var(--fg)); background: color-mix(in srgb, var(--tint) 14%, transparent); }
    .picker.mode:is([data-mode="auto-edit"], [data-mode="plan"]):hover { background: color-mix(in srgb, var(--tint) 22%, transparent); }
    .picker.readonly, .picker.readonly:has(select:disabled) { opacity: 1; }
    .picker.readonly:hover { color: var(--muted); background: transparent; }
    .picker.mode.readonly:is([data-mode="auto-edit"], [data-mode="plan"]):hover { color: color-mix(in srgb, var(--tint) 62%, var(--fg)); background: color-mix(in srgb, var(--tint) 14%, transparent); }
    .picker.hidden { display: none; }
    button.usage-chip { flex: none; gap: 4px; min-height: 24px; height: 24px; margin-left: 2px; padding: 0 8px 0 6px; color: var(--muted); background: transparent; border-color: transparent; border-radius: 12px; font-size: 11.5px; font-variant-numeric: tabular-nums; }
    button.usage-chip:hover:not(:disabled), button.usage-chip[aria-expanded="true"] { color: var(--fg); background: var(--hover); }
    button.usage-chip svg.i { width: 13px; height: 13px; }
    button.usage-chip.warn { color: color-mix(in srgb, var(--vscode-charts-orange) 62%, var(--fg)); }
    button.usage-chip[hidden] { display: none; }
    .context-chip { display: inline-flex; flex: none; align-items: center; gap: 3px; padding: 0 3px; color: var(--muted); font-size: 11px; white-space: nowrap; }
    .context-ring { width: 13px; height: 13px; fill: none; stroke-width: 2; }
    .context-ring .track { stroke: color-mix(in srgb, currentColor 30%, transparent); }
    .context-ring .fill { stroke: currentColor; stroke-linecap: round; }
    /* A 380px sidebar is common: give the model and mode pickers their words back before anything else.
       Typing @ still mentions a file, and the / menu offers it too. */
    @container (max-width: 420px) {
      .composerbar button.mention-button#mention { display: none; }
      button.usage-chip svg.i { display: none; }
      button.usage-chip { padding: 0 6px; }
      .changes .action-label:not(.review-label) { display: none; }
      /* The default mode folds to its icon; Auto-edit and Plan keep their tinted words until 360px, because those need noticing. */
      .picker.mode[data-mode="ask"] { justify-content: center; width: 26px; }
      .picker.mode[data-mode="ask"] .picker-icon { margin: 0; }
      .picker.mode[data-mode="ask"] select { position: absolute; inset: 0; width: 100%; max-width: none; padding: 0; opacity: 0; }
      .changes button.undo, .changes button.pull-request { width: 26px; padding: 0; }
    }
    .context-chip[hidden] { display: none; }
    .context-chip.warn { color: color-mix(in srgb, var(--vscode-charts-orange) 62%, var(--fg)); }
    .command-option .mention-name { max-width: none; }
    .command-option .mention-dir { margin-left: auto; padding-left: 8px; text-align: right; }
    .usage-panel { padding: 10px 12px; font-size: 12.5px; }
    .usage-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 6px; }
    .usage-limit { color: var(--muted); font-size: 11.5px; }
    .usage-rows { display: grid; gap: 1px; }
    .usage-row { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; min-height: 24px; }
    .usage-row.total { margin-top: 4px; padding-top: 5px; border-top: 1px solid var(--line); font-weight: 600; }
    .usage-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .usage-value { flex: none; color: var(--muted); font-size: 11.5px; }
    .usage-row.total .usage-value { color: var(--fg); }
    .usage-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; color: var(--muted); font-size: 11px; }
    .usage-foot button { flex: none; min-height: 22px; padding: 1px 8px; font-size: 11.5px; }
    .picker select option { color: var(--vscode-dropdown-foreground); background: var(--vscode-dropdown-background); }
    .composerbar .spacer { flex: 1; }
    .composerbar button.mention-button { width: 24px; min-height: 24px; color: var(--muted); }
    .composerbar button.mention-button:hover:not(:disabled) { color: var(--fg); }
    .composerbar button.mention-button svg.i { width: 14px; height: 14px; }
    .mentions { position: absolute; left: 0; right: 0; bottom: calc(100% + 4px); z-index: 5; max-height: 232px; overflow-y: auto; padding: 4px; color: var(--vscode-quickInput-foreground, var(--fg)); background: var(--vscode-quickInput-background, var(--vscode-editorWidget-background, var(--bg))); border: 1px solid var(--vscode-widget-border, var(--line)); border-radius: 8px; }
    .mention-option { display: flex; align-items: center; gap: 7px; min-height: 26px; padding: 3px 8px; border-radius: 5px; cursor: pointer; font-size: 12.5px; }
    .mention-option svg.i { flex: none; width: 13px; height: 13px; color: var(--muted); }
    .mention-option[aria-selected="true"] { color: var(--vscode-list-activeSelectionForeground, var(--fg)); background: var(--vscode-list-activeSelectionBackground, var(--hover)); }
    .mention-option[aria-selected="true"] svg.i, .mention-option[aria-selected="true"] .mention-dir { color: inherit; opacity: .8; }
    .mention-name { flex: none; max-width: 60%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .mention-dir { min-width: 0; overflow: hidden; color: var(--muted); font-size: 11.5px; text-overflow: ellipsis; white-space: nowrap; }
    .mention-empty { padding: 6px 8px; color: var(--muted); font-size: 12px; }
    button.send { flex: none; width: 26px; min-height: 26px; padding: 0; border-color: transparent; border-radius: 50%; }
    button.send svg.i { width: 15px; height: 15px; stroke-width: 1.8; }
    button.send.stopping { color: var(--bg); background: var(--fg); }
    button.send.stopping:hover:not(:disabled) { background: color-mix(in srgb, var(--fg) 82%, var(--bg)); }
    button.send.stopping svg.i { fill: currentColor; stroke: none; }
    button.send:disabled { color: var(--muted); background: color-mix(in srgb, var(--fg) 10%, transparent); opacity: 1; }

    @keyframes rise { from { opacity: 0; transform: translateY(5px); } to { opacity: 1; transform: none; } }
    @keyframes pop { from { opacity: 0; transform: scale(.8); } to { opacity: 1; transform: none; } }
    @keyframes spin { to { transform: rotate(360deg); } }
    @keyframes breathe { 50% { opacity: .4; } }
    @keyframes flash { 0%, 100% { box-shadow: 0 0 0 1px var(--focus); } 40% { box-shadow: 0 0 0 4px color-mix(in srgb, var(--focus) 35%, transparent); } }
    /* In a narrow sidebar the mode shows only its icon (still tinted); the menu still opens from it. */
    @container (max-width: 360px) {
      .picker.mode { justify-content: center; width: 26px; }
      .picker.mode .picker-icon { margin: 0; }
      .picker.mode select { position: absolute; inset: 0; width: 100%; max-width: none; padding: 0; opacity: 0; }
      .context-chip span { display: none; }
      .model-group .picker:first-child select { padding-left: 8px; }
      .model-group .picker.effort select { padding-right: 8px; }
    }
    @container (max-width: 340px) {
      .changes .review-label { display: none; }
      .changes button.review { width: 26px; padding: 0; }
      .agent-name { display: none; }
      .room { min-width: 10ch; }
      header { gap: 6px; padding-left: 10px; }
    }
    @media (prefers-reduced-motion: reduce) {
      .progress.active::before { width: 100%; opacity: .5; }
      *, *::before, *::after { scroll-behavior: auto !important; animation: none !important; transition: none !important; }
    }
    body.vscode-high-contrast .bubble, body.vscode-high-contrast .decision, body.vscode-high-contrast .changes, body.vscode-high-contrast .queue-list, body.vscode-high-contrast .plan-tray { border-color: var(--vscode-contrastBorder); }
`;
