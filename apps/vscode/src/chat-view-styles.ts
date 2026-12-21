/** Styles for the MultiCode chat webview. Every color comes from the active VS Code theme. */
export const chatViewStyles = `
    :root {
      color-scheme: light dark;
      --fg: var(--vscode-foreground);
      --muted: color-mix(in srgb, var(--vscode-descriptionForeground) 82%, var(--fg));
      --bg: var(--vscode-sideBar-background, var(--vscode-editor-background));
      --line: var(--vscode-widget-border, var(--vscode-panel-border));
      --hc: var(--vscode-contrastBorder, transparent);
      --hover: var(--vscode-toolbar-hoverBackground, var(--vscode-list-hoverBackground));
      --surface: color-mix(in srgb, var(--fg) 5%, var(--bg));
      --accent: var(--vscode-textLink-foreground);
      --focus: var(--vscode-focusBorder);
      --add: var(--vscode-gitDecoration-addedResourceForeground, var(--vscode-charts-green));
      --del: var(--vscode-gitDecoration-deletedResourceForeground, var(--vscode-charts-red));
      --mono: var(--vscode-editor-font-family, ui-monospace, Menlo, monospace);
      --ease: cubic-bezier(.2, .8, .2, 1);
      --ease-out: cubic-bezier(.16, 1, .3, 1);
      --fast: 120ms;
      --medium: 200ms;
      --gutter: 14px;
      /* One type scale (DESIGN.md): body, small and label for the UI; heading and headline for the few headings. Code is 12px, or 11px in meta lines. */
      --text-headline: 16px;
      --text-heading: 14px;
      --text-body: 13px;
      --text-small: 12px;
      --text-label: 11px;
      /* Neutrals as foreground mixed into transparency, so they sit right on any theme ground. */
      --rail: color-mix(in srgb, var(--fg) 12%, transparent);
      --hairline-strong: color-mix(in srgb, var(--fg) 19%, transparent);
      --fill-control: color-mix(in srgb, var(--fg) 10%, transparent);
      --fill-hover: color-mix(in srgb, var(--fg) 14%, transparent);
      --raised: color-mix(in srgb, var(--fg) 6%, var(--bg));
      --prompt-fill: color-mix(in srgb, var(--fg) 9%, var(--bg));
      /* A recessed well for commands and output: the theme's own shadow colour, thinned. */
      --well: color-mix(in srgb, var(--vscode-widget-shadow, var(--vscode-textCodeBlock-background)) 70%, transparent);
      --dot-rest: color-mix(in srgb, var(--muted) 64%, var(--bg));
      --success: var(--vscode-testing-iconPassed, var(--vscode-charts-green));
    }
    /* A light theme's shadow colour makes a heavy grey slab; a faint foreground tint reads as the same recess. */
    body.vscode-light, body.vscode-high-contrast-light { --well: color-mix(in srgb, var(--fg) 6%, transparent); }
    /* Native controls (checkboxes, radios, scrollbars, selects) follow VS Code's theme, not the OS appearance. */
    body.vscode-light, body.vscode-high-contrast-light { color-scheme: light; }
    body.vscode-dark, body.vscode-high-contrast:not(.vscode-high-contrast-light) { color-scheme: dark; }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    html, body { height: 100%; }
    body { margin: 0; color: var(--fg); background: var(--bg); font: var(--text-body)/1.5 var(--vscode-font-family); overflow: hidden; -webkit-font-smoothing: antialiased; }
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
    button:where(:hover:not(:disabled)) { background: var(--vscode-button-hoverBackground); }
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

    #app { height: 100vh; display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: auto auto auto minmax(0, 1fr) auto; container-type: inline-size; }
    .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }

    /* The agent and room code share a column so Invite can keep its label. */
    header { position: relative; display: flex; align-items: center; gap: 9px; min-height: 50px; padding: 8px 8px 8px var(--gutter); border-bottom: 1px solid var(--line); }
    .room-mark { position: relative; display: flex; width: 26px; flex: none; }
    .room-mark svg { width: 100%; }
    .room-mark:has(.status.idle) { display: none; }
    .status { position: absolute; bottom: 0; right: 0; width: 8px; height: 8px; border-radius: 50%; box-shadow: 0 0 0 2px var(--bg); background: var(--vscode-disabledForeground, var(--muted)); transition: background-color var(--medium) ease; }
    .status.connected { background: var(--vscode-testing-iconPassed, var(--vscode-charts-green)); }
    #reconnecting { grid-row: 3; padding: 6px var(--gutter); font-size: var(--text-small); background: var(--surface); }
    #conversation { grid-row: 4; }
    footer { grid-row: 5; }
    /* Images attached to the prompt being written, above the text; a prompt that carried some says how many. */
    .attachments { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 8px 8px 0; }
    .attachments[hidden] { display: none; }
    .attachment { position: relative; display: flex; width: 48px; height: 48px; border: 1px solid var(--hairline-strong); border-radius: 6px; overflow: hidden; background: var(--well); }
    .attachment img { width: 100%; height: 100%; object-fit: cover; }
    .attachment-placeholder { margin: auto; color: var(--muted); }
    .attachment-remove { position: absolute; top: 2px; right: 2px; width: 18px; min-height: 18px; border-radius: 50%; color: var(--fg); background: var(--raised); box-shadow: 0 0 0 1px var(--hairline-strong); opacity: 0; }
    .attachment:hover .attachment-remove, .attachment-remove:focus-visible { opacity: 1; }
    .attachment-remove svg { width: 10px; height: 10px; }
    .attachment-note { font-size: var(--text-label); color: var(--muted); }
    .composer.dropping { outline: 1px dashed var(--focus); outline-offset: -1px; }
    .prompt-attachments { display: flex; align-items: center; gap: 5px; margin-top: 6px; font-size: var(--text-label); color: var(--muted); }
    .prompt-attachments svg { width: 13px; height: 13px; }
    @media (hover: none) { .attachment-remove { opacity: 1; } }
    /* Find in the conversation: a field under the header, like the editor's find widget, with its theme colours. */
    .findbar { grid-row: 2; display: flex; align-items: center; gap: 2px; padding: 4px 6px 4px var(--gutter); border-bottom: 1px solid var(--line); }
    .findbar[hidden] { display: none; }
    .findbar-icon { display: flex; color: var(--muted); margin-right: 4px; }
    .findbar input { flex: 1; min-width: 0; height: 24px; padding: 0 6px; font: inherit; font-size: var(--text-small); color: var(--vscode-input-foreground, var(--fg)); background: var(--vscode-input-background, transparent); border: 1px solid var(--vscode-input-border, var(--hairline-strong)); border-radius: 4px; }
    .findbar input:focus { outline: 1px solid var(--focus); outline-offset: -1px; border-color: var(--focus); }
    .findbar.empty input { border-color: var(--vscode-inputValidation-errorBorder, var(--vscode-errorForeground)); }
    .find-count { min-width: 64px; padding: 0 6px; font-size: var(--text-label); color: var(--muted); text-align: right; white-space: nowrap; }
    .findbar.empty .find-count { color: var(--vscode-errorForeground); }
    .findbar button.icon { width: 24px; min-height: 24px; color: var(--muted); }
    .findbar button.icon:hover:not(:disabled) { color: var(--fg); background: var(--fill-hover); }
    .findbar button.icon:disabled { opacity: .4; }
    ::highlight(multicode-find) { background-color: var(--vscode-editor-findMatchHighlightBackground); }
    ::highlight(multicode-find-current) { background-color: var(--vscode-editor-findMatchBackground); color: var(--vscode-editor-foreground); }
    .status.reconnecting, .status.starting, .status.stopping { background: var(--vscode-charts-yellow); animation: breathe 1.4s ease-in-out infinite; }
    .status.error { background: var(--vscode-testing-iconFailed, var(--vscode-errorForeground)); }
    .title { display: grid; gap: 1px; min-width: 0; flex: 1; line-height: 1.35; font-weight: 600; }
    .room { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .agent-name { min-width: 0; overflow-wrap: anywhere; }
    .agent-name:empty { display: none; }
    .agent-name:not(:empty) + .room { color: var(--muted); font: var(--text-label)/1.35 var(--mono); }
    .agent-name span { display: flex; align-items: center; gap: 3px; font-size: var(--text-label); font-weight: 500; }
    .agent-name span svg.i { width: 13px; height: 13px; }
    #people { display: flex; align-items: center; gap: 0; min-height: 0; padding: 2px 3px 2px 4px; background: transparent; border: 0; border-radius: 999px; }
    #people:empty { display: none; }
    #people:hover, #people[aria-expanded="true"] { background: var(--hover); }
    /* Sized by the header they hang from, not the viewport: the webview's body padding makes the header narrower. */
    .people-panel, #roomActions { position: absolute; top: calc(100% + 4px); right: 8px; z-index: 6; width: min(300px, calc(100% - 16px)); max-height: 60vh; overflow-y: auto; padding: 8px 10px; color: var(--vscode-quickInput-foreground, var(--fg)); background: var(--vscode-quickInput-background, var(--vscode-editorWidget-background, var(--bg))); border: 1px solid var(--vscode-contrastBorder, color-mix(in srgb, var(--fg) 12%, var(--line))); border-radius: 8px; font-size: var(--text-small); }
    .people-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 4px; }
    .people-head span { color: var(--muted); font-size: var(--text-label); }
    .person { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; column-gap: 8px; padding: 6px 0; border-top: 1px solid var(--line); }
    .person:first-of-type { border-top: 0; }
    .person-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
    .person-name span { color: var(--muted); font-weight: 400; }
    .person-detail { grid-column: 2; color: var(--muted); font-size: var(--text-label); }
    .person-roles { grid-column: 2; display: flex; flex-wrap: wrap; gap: 4px 12px; margin-top: 4px; }
    .person-roles label { display: inline-flex; align-items: center; gap: 5px; color: var(--fg); font-size: var(--text-small); cursor: pointer; }
    .person-roles input { margin: 0; accent-color: var(--focus); }
    .person-roles button.person-handoff { min-height: 20px; margin-left: auto; padding: 0 6px; font-size: var(--text-small); }
    .people-foot { margin-top: 6px; color: var(--muted); font-size: var(--text-label); }
    .tools { display: flex; align-items: center; gap: 4px; }
    #copy { width: auto; min-height: 26px; padding: 2px 9px; gap: 5px; color: var(--fg); background: var(--fill-control); border: 1px solid var(--hc); border-radius: 6px; font-size: var(--text-small); font-weight: 500; }
    #copy:hover { background: var(--fill-hover); }
    #copy svg.i { width: 15px; height: 15px; }
    #more[aria-expanded="true"] { background: var(--hover); }
    /* As wide as its longest label ("Find in conversation" outgrew a fixed width and scrolled sideways), within the header. */
    #roomActions { display: grid; gap: 2px; width: max-content; min-width: min(170px, calc(100% - 16px)); max-width: calc(100% - 16px); padding: 4px; }
    #roomActions button { justify-content: flex-start; gap: 9px; padding: 5px 8px; color: var(--fg); }
    /* Stop room ends it for everyone: a hairline keeps it apart from Find and Open logs. */
    #roomActions #stop { position: relative; margin-top: 5px; }
    #roomActions #stop::before { content: ''; position: absolute; left: 4px; right: 4px; top: -4px; height: 1px; background: var(--line); }
    #roomActions #stop:hover { color: var(--vscode-errorForeground); }

    /* Theme chart colors with the sidebar background as the ink. */
    .who { --who: var(--vscode-charts-blue); display: inline-grid; place-items: center; width: 24px; height: 24px; flex: none; border-radius: 50%; color: var(--bg); background: color-mix(in srgb, var(--who) 76%, var(--fg)); font-size: 10px; font-weight: 600; line-height: 1; user-select: none; }
    :is(.vscode-light, .vscode-high-contrast-light) .who { background: color-mix(in srgb, var(--who) 48%, var(--fg)); }
    #people .who { margin-left: -7px; border: 2px solid var(--bg); box-sizing: content-box; }
    #people .who:first-child { margin-left: 0; }
    #people .who.entering { animation: pop var(--medium) var(--ease-out) both; }
    #people .more { color: var(--muted); background: var(--surface); }

    /* Conversation */
    #conversation { overflow-y: auto; overflow-anchor: none; padding: 16px var(--gutter) 24px; -webkit-mask-image: linear-gradient(#000 calc(100% - 18px), transparent); mask-image: linear-gradient(#000 calc(100% - 18px), transparent); }
    /* Everything shares one left edge. A prompt sits in a tinted box with its author; the agent's reply, its work and
       its decisions follow unboxed, so a turn reads as "asked" then "answered" without a name on every reply. */
    .item { margin: 0 0 17px; min-width: 0; }
    .item:last-child { margin-bottom: 0; }
    .item.entering { animation: rise var(--medium) var(--ease-out) both; }
    .item.user { margin-bottom: 10px; padding: 7px 11px 9px; background: var(--prompt-fill); border: 1px solid var(--hc); border-radius: 12px; }
    .item.user:not(:first-child) { margin-top: 22px; }
    .item.user + .item.user { margin-top: 0; }

    /* The timeline: each row of a turn (reply, steps, decisions, changes) hangs from a 1px rail with a 7px status dot,
       like Claude Code's new look. Rows touch, so the rail runs unbroken between them, with a gap around each dot. */
    #conversation > .item:is(.assistant, .activity, .approval, .input, .diff) { --dot-middle: 15px; --dot: var(--dot-rest); position: relative; margin: 0; padding: 5px 0 5px 20px; }
    #conversation > .item:is(.assistant, .activity, .approval, .input, .diff)::before { content: ''; position: absolute; z-index: 1; left: 3px; top: calc(var(--dot-middle) - 3.5px); width: 7px; height: 7px; border-radius: 50%; background: var(--dot); box-shadow: var(--dot-halo, none); transition: background-color var(--medium) ease, box-shadow var(--medium) ease; }
    #conversation > .item:is(.assistant, .activity, .approval, .input, .diff)::after { content: ''; position: absolute; left: 6px; top: 0; bottom: 0; width: 1px; background: linear-gradient(var(--rail-above, transparent) calc(var(--dot-middle) - 7px), transparent 0 calc(var(--dot-middle) + 7px), var(--rail-below, transparent) 0); }
    #conversation > .item:is(.assistant, .activity, .approval, .input, .diff) + .item:is(.assistant, .activity, .approval, .input, .diff) { --rail-above: var(--rail); }
    #conversation > .item:is(.assistant, .activity, .approval, .input, .diff):has(+ .item:is(.assistant, .activity, .approval, .input, .diff)) { --rail-below: var(--rail); }
    /* Where the dot sits: on the first line of prose, or the middle of a 24px step row, a card head or a changes head. */
    #conversation > .item:is(.activity, .approval:has(> .receipt)) { --dot-middle: 17px; }
    #conversation > .item:is(.approval, .input):has(> .decision) { --dot-middle: 25px; }
    #conversation > .item.diff { --dot-middle: 22px; }
    /* What the dot says: done, failed, running, or waiting on someone here. */
    #conversation > .item.activity, #conversation > .item.approval:has(> .receipt) { --dot: var(--success); }
    #conversation > .item.activity.thought-item { --dot: var(--dot-rest); }
    #conversation > .item.activity:has(> .failed) { --dot: var(--vscode-errorForeground); }
    #conversation > .item.activity:has(> .running) { --dot: var(--accent); --dot-halo: 0 0 0 2.5px color-mix(in srgb, var(--accent) 35%, transparent); }
    #conversation > .item:is(.approval, .input):has(> .decision.pending:not(.observing)) { --dot: var(--focus); --dot-halo: 0 0 0 1.5px var(--bg), 0 0 0 2.5px var(--focus); }
    /* The dot carries the status, so the rows drop their own status marks. */
    #conversation > .item.activity > :is(details.activity, details.step.activity) > summary > .glyph, #conversation > .item.activity > .thought .dot { display: none; }
    .byline { display: flex; align-items: center; gap: 6px; min-height: 20px; margin: 0 0 3px; color: var(--muted); font-size: var(--text-small); }
    .byline .who { width: 18px; height: 18px; font-size: 9px; }
    .byline .role { font-size: var(--text-label); }
    .byline strong { color: var(--fg); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    /* The time stays in the page for screen readers and shows on hover, like Claude Code's message actions. */
    .byline time { flex: none; font-size: var(--text-label); margin-left: auto; opacity: 0; transition: opacity var(--fast) ease; }
    .item.user:hover .byline time, .item.user:focus-within .byline time { opacity: 1; }
    /* Rewind to here: one quiet icon beside the time, shown with it on hover or focus. */
    .byline .rewind-prompt { display: inline-grid; place-items: center; flex: none; width: 20px; height: 20px; padding: 0; color: var(--muted); background: transparent; border: 0; border-radius: 4px; cursor: pointer; opacity: 0; transition: opacity var(--fast) ease; }
    .byline .rewind-prompt svg.i { width: 13px; height: 13px; }
    .byline .rewind-prompt:hover { color: var(--fg); background: var(--vscode-toolbar-hoverBackground); }
    .byline .rewind-prompt:focus-visible { opacity: 1; outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
    .item.user:hover .byline .rewind-prompt, .item.user:focus-within .byline .rewind-prompt { opacity: 1; }
    .byline .forgotten-label { flex: none; font-size: var(--text-label); }
    /* A rewound turn stays readable for the room's record, but steps back: the agent no longer remembers it. */
    .item.forgotten { opacity: .55; }
    .steered { display: inline-flex; align-items: center; gap: 4px; flex: none; font-size: var(--text-label); color: var(--accent); }
    .steered svg.i { width: 13px; height: 13px; }
    .label-verb { color: var(--muted); }
    .label-target { color: var(--fg); }
    .label-target.code { font: var(--text-small)/1.4 var(--mono); }
    /* Row chevrons wait for a pointer or focus; an open row keeps its turned chevron. */
    #conversation :is(details.activity, .receipt) > summary .chev { opacity: 0; }
    #conversation :is(details.activity, .receipt) > summary:is(:hover, :focus-visible) .chev, #conversation :is(details.activity, .receipt)[open] > summary .chev { opacity: 1; }
    .activity:not(.running, .failed) > summary .glyph { color: var(--add); }
    details.thought > summary, div.thought { display: flex; align-items: center; gap: 7px; width: fit-content; max-width: 100%; min-height: 24px; margin-left: -4px; padding: 2px 6px 2px 4px; color: var(--muted); border-radius: 5px; font-size: var(--text-small); user-select: none; }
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
    .thought-body { max-height: 320px; overflow-y: auto; margin: 2px 0 4px 23px; color: var(--muted); font-size: var(--text-small); }
    .item.system { display: flex; align-items: center; gap: 10px; margin: 14px 0; color: var(--muted); font-size: var(--text-label); }
    .item.system::before, .item.system::after { content: ''; flex: 1; height: 1px; background: color-mix(in srgb, var(--line) 70%, transparent); }
    .item.system span { max-width: 80%; overflow: hidden; text-align: center; text-overflow: ellipsis; white-space: nowrap; }
    .item.system.warning, .activity.warning .activity-label { color: color-mix(in srgb, var(--vscode-charts-orange) 62%, var(--fg)); }
    .item.system.warning span { white-space: normal; overflow-wrap: anywhere; }
    .item.error { display: flex; align-items: flex-start; gap: 8px; padding: 8px 10px; color: var(--vscode-errorForeground); background: var(--vscode-inputValidation-errorBackground, color-mix(in srgb, var(--vscode-errorForeground) 9%, var(--bg))); border: 1px solid var(--vscode-inputValidation-errorBorder, color-mix(in srgb, var(--vscode-errorForeground) 40%, transparent)); border-radius: 6px; font-size: var(--text-small); overflow-wrap: anywhere; }
    .item.error svg.i { margin-top: 1px; }
    .item.error .error-text { color: var(--fg); }

    /* Markdown */
    .markdown { white-space: normal; overflow-wrap: anywhere; }
    .markdown > :first-child { margin-top: 0; }
    .markdown > :last-child { margin-bottom: 0; }
    .markdown p { margin: 0 0 9px; }
    .markdown h1, .markdown h2, .markdown h3, .markdown h4, .markdown h5, .markdown h6 { margin: 14px 0 6px; line-height: 1.3; font-weight: 600; }
    .markdown h1 { font-size: var(--text-headline); } .markdown h2 { font-size: var(--text-heading); } .markdown h3, .markdown h4, .markdown h5, .markdown h6 { font-size: var(--text-body); }
    .markdown ul, .markdown ol { margin: 4px 0 9px; padding-left: 20px; }
    .markdown li { margin: 3px 0; }
    .markdown li::marker { color: var(--muted); }
    .markdown blockquote { margin: 8px 0; padding: 0 0 0 10px; border-left: 2px solid var(--vscode-textBlockQuote-border, var(--line)); color: var(--muted); }
    .markdown code { padding: 1px 4px; border-radius: 4px; color: var(--vscode-textPreformat-foreground); background: var(--fill-control); font: var(--text-small)/1.4 var(--mono); }
    .markdown pre { margin: 8px 0 10px; padding: 9px 11px; max-height: 320px; overflow: auto; border: 1px solid var(--hc); border-radius: 8px; background: var(--well); }
    .markdown pre code { padding: 0; background: transparent; white-space: pre; color: var(--vscode-editor-foreground, var(--fg)); }
    .markdown a { color: var(--vscode-textLink-foreground); text-decoration: none; }
    .markdown a:hover { color: var(--vscode-textLink-activeForeground); text-decoration: underline; }
    .markdown hr { border: 0; border-top: 1px solid var(--line); margin: 12px 0; }
    .markdown table { display: block; max-width: 100%; overflow-x: auto; border-collapse: collapse; margin: 8px 0; font-size: var(--text-small); }
    .markdown th, .markdown td { padding: 4px 8px; border: 1px solid var(--line); text-align: left; }
    .markdown th { font-weight: 600; background: var(--surface); }
    /* Editor symbol colors can be too pale for text, especially on added lines. */
    body { --syntax-weight: 76%; }
    body.vscode-light { --syntax-weight: 34%; }
    body.vscode-high-contrast, body.vscode-high-contrast-light { --syntax-weight: 20%; }
    .tok-keyword { color: color-mix(in srgb, var(--vscode-symbolIcon-keywordForeground, var(--vscode-charts-purple, var(--fg))) var(--syntax-weight), var(--vscode-editor-foreground, var(--fg))); }
    .tok-string { color: color-mix(in srgb, var(--vscode-symbolIcon-stringForeground, var(--vscode-textPreformat-foreground, var(--fg))) var(--syntax-weight), var(--vscode-editor-foreground, var(--fg))); }
    .tok-number { color: color-mix(in srgb, var(--vscode-symbolIcon-numberForeground, var(--vscode-charts-green, var(--fg))) var(--syntax-weight), var(--vscode-editor-foreground, var(--fg))); }
    .tok-comment { color: var(--muted); font-style: italic; }
    .tok-function { color: color-mix(in srgb, var(--vscode-symbolIcon-functionForeground, var(--vscode-charts-yellow, var(--fg))) var(--syntax-weight), var(--vscode-editor-foreground, var(--fg))); }
    .tok-type { color: color-mix(in srgb, var(--vscode-symbolIcon-classForeground, var(--vscode-charts-green, var(--fg))) var(--syntax-weight), var(--vscode-editor-foreground, var(--fg))); }
    .tok-property { color: color-mix(in srgb, var(--vscode-symbolIcon-propertyForeground, var(--vscode-textLink-foreground, var(--fg))) var(--syntax-weight), var(--vscode-editor-foreground, var(--fg))); }
    .tok-constant { color: color-mix(in srgb, var(--vscode-symbolIcon-constantForeground, var(--vscode-charts-blue, var(--fg))) var(--syntax-weight), var(--vscode-editor-foreground, var(--fg))); }
    .tok-operator { color: var(--vscode-symbolIcon-operatorForeground, var(--fg)); }

    /* Activity: one quiet line per burst of agent work, steps underneath */
    details > summary { list-style: none; }
    details > summary::-webkit-details-marker { display: none; }
    .chev { width: 12px; height: 12px; color: var(--muted); opacity: .55; transition: opacity var(--fast) ease, transform var(--fast) var(--ease); }
    summary:hover .chev, summary:focus-visible .chev, details[open] > summary .chev, .changes-toggle:hover .chev, .changes-toggle:focus-visible .chev, .changes-toggle[aria-expanded="true"] .chev { opacity: 1; }
    .changes-toggle[aria-expanded="true"] .chev { transform: rotate(90deg); }
    .activity.running[open] > summary .when-closed, .activity.running:not([open]) > summary .when-open { display: none; }
    details[open] > summary .chev { transform: rotate(90deg); }
    details.activity > summary, .receipt > summary { display: flex; align-items: center; gap: 7px; width: fit-content; max-width: 100%; min-height: 24px; margin-left: -4px; padding: 2px 6px 2px 4px; color: var(--muted); border-radius: 5px; cursor: pointer; user-select: none; font-size: var(--text-small); }
    details.activity > summary:hover, .receipt > summary:hover { color: var(--fg); background: var(--hover); }
    .activity-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .activity-time, .step-time { flex: none; color: var(--muted); font-size: var(--text-label); }
    .activity-time:empty, .step.activity .step-time:empty { display: none; }
    .activity.running > summary { color: var(--fg); }
    .activity.failed > summary .glyph { color: var(--vscode-errorForeground); }
    .glyph { display: inline-grid; place-items: center; width: 16px; height: 16px; flex: none; color: var(--muted); }
    .glyph svg { width: 15px; height: 15px; }
    .spinner { animation: spin .9s linear infinite; transform-origin: 50% 50%; }
    .spinner .track { opacity: .25; }
    .steps { position: relative; max-height: min(46vh, 380px); margin: 3px 0 2px; padding: 2px 0; overflow-y: auto; overscroll-behavior: contain; }
    details.step:not(.activity) > summary { display: grid; grid-template-columns: 16px minmax(0, 1fr) auto 12px; align-items: center; gap: 7px; min-height: 24px; padding: 1px 4px; color: var(--muted); border-radius: 4px; cursor: pointer; user-select: none; font-size: var(--text-small); }
    details.step > summary:hover { color: var(--fg); background: var(--hover); }
    details.step.entering:not(.activity) { animation: rise var(--medium) var(--ease-out) both; }
    .step-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .step-label code { font: var(--text-label)/1 var(--mono); }
    .steps .step-time { font-size: var(--text-label); }
    .step.running .step-label { color: var(--fg); }
    .step.failed .step-label, .step.failed .glyph, .step.failed .step-time { color: var(--vscode-errorForeground); }
    .step-output { margin: 4px 0 6px; padding: 6px 9px; max-height: 240px; overflow: auto; color: color-mix(in srgb, var(--fg) 82%, var(--bg)); background: var(--well); border: 1px solid var(--hc); border-radius: 8px; white-space: pre-wrap; overflow-wrap: anywhere; font: var(--text-small)/1.5 var(--mono); }
    .step-markdown { margin: 2px 0 6px 23px; color: var(--muted); font-size: var(--text-small); }

    /* Changes: a slim summary row that opens into per-file diffs */
    .changes { margin-top: 8px; overflow: hidden; border: 1px solid var(--line); border-radius: 8px; }
    .changes-head { background: var(--surface); display: flex; align-items: center; gap: 4px; padding-right: 6px; }
    .changes-head:hover { background: var(--hover); }
    button.changes-toggle { flex: 1; min-width: 0; justify-content: flex-start; gap: 8px; min-height: 34px; padding: 4px 4px 4px 10px; color: var(--fg); background: transparent; border: 0; border-radius: 0; font-size: var(--text-small); }
    button.changes-toggle:hover:not(:disabled) { background: transparent; }
    button.changes-toggle:focus-visible { outline-offset: -2px; }
    .changes-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
    .add { color: color-mix(in srgb, var(--add) 80%, var(--fg)); }
    .del { color: color-mix(in srgb, var(--del) 70%, var(--fg)); }
    .totals { display: flex; gap: 6px; flex: none; font: var(--text-small)/1 var(--mono); }
    .changes .spacer { flex: 1; }
    .changes-toggle .glyph, .changes .action-label:not(.review-label) { display: none; }
    .changes button.review, .changes button.pull-request { min-height: 22px; padding: 2px 8px; font-size: var(--text-label); }
    .change-files { border-top: 1px solid var(--line); }
    .change-file-entry + .change-file-entry { border-top: 1px solid color-mix(in srgb, var(--line) 55%, transparent); }
    .changes button.undo { gap: 4px; min-height: 22px; padding: 2px 8px 2px 6px; font-size: var(--text-label); }
    .changes button.undo svg.i, .changes button.pull-request svg.i { width: 13px; height: 13px; }
    .changes button.pull-request, .changes button.review { gap: 4px; padding-left: 6px; }
    .changes button.pull-request { width: 24px; padding: 0; }
    .changes button.review svg.i { width: 13px; height: 13px; }
    .undone-label { padding: 0 6px; color: var(--muted); font-size: var(--text-label); }
    .change-file-row { position: relative; display: flex; align-items: center; }
    .change-file-row:hover { background: var(--vscode-list-hoverBackground); }
    .change-file-row button.change-file:hover { background: transparent; }
    button.change-file.staged { grid-template-columns: 12px minmax(0, 1fr) auto auto auto; }
    .file-accepted { display: inline-flex; align-items: center; gap: 3px; color: var(--add); font-size: var(--text-label); }
    .file-accepted svg.i { width: 12px; height: 12px; }
    /* Hover-revealed, as in Source Control; always shown to keyboard focus. */
    .file-actions { position: absolute; top: 50%; right: 6px; display: flex; gap: 1px; padding-left: 6px; transform: translateY(-50%); background: var(--vscode-list-hoverBackground, var(--surface)); border-radius: 5px; opacity: 0; pointer-events: none; transition: opacity var(--fast) ease; }
    .change-file-row:hover .file-actions, .file-actions:focus-within { opacity: 1; pointer-events: auto; }
    .file-actions button.file-action { width: 22px; min-height: 22px; color: var(--muted); }
    .file-actions button.file-action:hover:not(:disabled) { color: var(--fg); }
    .file-actions button.file-action.danger:hover:not(:disabled) { color: var(--del); }
    .file-actions svg.i { width: 13px; height: 13px; }
    button.change-file { display: grid; grid-template-columns: 12px minmax(0, 1fr) auto auto; align-items: center; gap: 7px; width: 100%; min-height: 28px; padding: 3px 10px 3px 8px; color: var(--muted); background: transparent; border: 0; border-radius: 0; text-align: left; font-size: var(--text-small); }
    button.change-file:hover { background: var(--vscode-list-hoverBackground); }
    button.change-file .chev { opacity: .7; }
    button.change-file[aria-expanded="true"] .chev { transform: rotate(90deg); }
    /* A narrow row gives up the folder before the file name: session.ts and session.test.ts must stay apart. */
    .change-path { display: flex; min-width: 0; overflow: hidden; white-space: nowrap; direction: ltr; }
    .change-file-dir { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .change-file-name { flex: 0 0 auto; max-width: 100%; overflow: hidden; text-overflow: ellipsis; color: var(--fg); }
    .change-count { min-width: 26px; text-align: right; font: var(--text-label)/1 var(--mono); }
    .change-binary { grid-column: auto / span 2; color: var(--muted); font-size: var(--text-label); }
    .diff-preview { max-height: 380px; overflow: auto; border-top: 1px solid color-mix(in srgb, var(--line) 55%, transparent); background: var(--vscode-editor-background); }
    .diff-preview .diff-file-heading { display: none; }
    .diff-file-preview + .diff-file-preview { border-top: 1px solid var(--line); }
    .diff-file-heading { position: sticky; top: 0; z-index: 1; padding: 5px 10px; overflow: hidden; color: var(--muted); background: var(--vscode-editor-background); font: var(--text-label)/1.4 var(--mono); text-overflow: ellipsis; white-space: nowrap; }
    .diff-lines { min-width: max-content; width: 100%; padding: 3px 0; }
    .diff-line { display: grid; grid-template-columns: 16px 30px 30px minmax(max-content, 1fr); min-height: 21px; border-left: 2px solid transparent; font: var(--text-small)/21px var(--mono); font-variant-numeric: tabular-nums; }
    .diff-line code { display: block; padding: 0 10px 0 7px; color: var(--vscode-editor-foreground); white-space: pre; }
    .diff-marker { color: color-mix(in srgb, var(--vscode-editorLineNumber-foreground, var(--muted)) 65%, var(--fg)); text-align: center; user-select: none; }
    .diff-gutter { font-size: var(--text-label); padding-right: 4px; color: color-mix(in srgb, var(--vscode-editorLineNumber-foreground, var(--muted)) 65%, var(--fg)); text-align: right; user-select: none; }
    .diff-add { border-left-color: var(--add); background: var(--vscode-diffEditor-insertedLineBackground, color-mix(in srgb, var(--add) 14%, transparent)); }
    .diff-delete { border-left-color: var(--del); background: var(--vscode-diffEditor-removedLineBackground, color-mix(in srgb, var(--del) 14%, transparent)); }
    .diff-add .diff-marker, .diff-add .diff-gutter { color: color-mix(in srgb, var(--add) 70%, var(--fg)); }
    .diff-delete .diff-marker, .diff-delete .diff-gutter { color: color-mix(in srgb, var(--del) 70%, var(--fg)); }
    .diff-meta { grid-template-columns: 46px 30px minmax(max-content, 1fr); color: var(--muted); background: color-mix(in srgb, var(--vscode-textLink-foreground) 7%, transparent); }
    .diff-meta code { color: var(--muted); font-style: italic; }
    .diff-meta:has(.hunk-discard) { grid-template-columns: 46px 30px minmax(max-content, 1fr) auto; }
    .diff-meta button.hunk-discard { position: sticky; right: 4px; align-self: center; width: 20px; min-height: 20px; color: var(--muted); background: var(--vscode-editor-background); border-radius: 4px; opacity: 0; pointer-events: none; transition: opacity var(--fast) ease; }
    .diff-meta:hover button.hunk-discard, .diff-meta button.hunk-discard:focus-visible { opacity: 1; pointer-events: auto; }
    .diff-meta button.hunk-discard:hover { color: var(--del); }
    .diff-meta button.hunk-discard svg.i { width: 12px; height: 12px; }
    .diff-preview-truncated { padding: 7px 10px; color: var(--muted); border-top: 1px solid var(--line); font-size: var(--text-label); }
    details.plain { border: 1px solid var(--line); border-radius: 8px; }
    details.plain > summary { padding: 6px 10px; color: var(--muted); cursor: pointer; font-size: var(--text-small); }
    details.plain pre { margin: 0; padding: 8px 10px; max-height: 280px; overflow: auto; border-top: 1px solid var(--line); white-space: pre-wrap; overflow-wrap: anywhere; font: var(--text-small)/1.5 var(--mono); }

    /* Decisions: approvals and agent questions */
    .decision { overflow: hidden; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); font-size: var(--text-small); transition: border-color var(--medium) ease, box-shadow var(--medium) ease; }
    .decision.pending { border-color: color-mix(in srgb, var(--focus) 75%, var(--line)); border-radius: 12px; background: var(--raised); box-shadow: 0 1px 2px var(--vscode-widget-shadow, transparent), 0 6px 20px color-mix(in srgb, var(--vscode-widget-shadow, transparent) 55%, transparent); }
    .decision.pending .decision-title { font-size: var(--text-heading); }
    .decision.pending .decision-body { gap: 10px; }
    .decision.pending:not(.observing) .decision-command { padding: 7px 10px; color: var(--fg); background: var(--well); border-radius: 8px; }
    .decision.pending .decision-actions { padding-top: 2px; }
    .decision.pending .decision-actions button { min-height: 28px; }
    .decision.pending.flash { animation: flash 900ms var(--ease) 1; }
    .decision-actions[inert] { opacity: .6; }
    .decision.pending.observing { border-color: var(--hairline-strong); box-shadow: none; }
    .decision.pending.observing .decision-head svg.i { color: var(--muted); }
    .decision.pending.observing.flash { animation: none; }
    .decision-body { display: grid; gap: 8px; padding: 11px 12px 10px; }
    .decision-head { overflow-wrap: anywhere; display: flex; align-items: center; gap: 8px; min-width: 0; }
    .decision-head svg.i { color: var(--muted); }
    .decision.pending .decision-head svg.i { color: var(--focus); }
    .decision-title { min-width: 0; flex: 1; font-size: var(--text-body); font-weight: 600; line-height: 1.35; }
    .decision-state { max-width: 52%; overflow-wrap: anywhere; color: var(--muted); font-size: var(--text-label); }
    .decision-state.approved, .decision-state.answered { color: var(--vscode-testing-iconPassed, var(--muted)); }
    .decision-state.declined, .decision-state.cancelled, .decision-state.expired { color: var(--muted); }
    .decision.settled { background: transparent; }
    .decision.settled .decision-body { padding-block: 8px; }
    .decision.settled .decision-title { font-weight: 500; color: var(--muted); font-size: var(--text-small); }
    .receipt .decision-state { color: inherit; max-width: none; font-size: var(--text-small); }
    .receipt[open] :is(.decision-command, .decision-permissions) { margin: 3px 0 0 23px; }
    .decision-command { margin: 0; padding: 7px 9px; max-height: 180px; overflow: auto; color: var(--vscode-textPreformat-foreground); background: var(--vscode-textCodeBlock-background, var(--bg)); border: 1px solid var(--hc); border-radius: 5px; white-space: pre-wrap; overflow-wrap: anywhere; font: var(--text-small)/1.5 var(--mono); }
    /* A command, cwd and file paths in logical order, so right-to-left letters can't swap the words or path segments between
       them. The cost: Hebrew, Arabic or Persian words in them (a commit message, a folder name) draw letter-reversed. */
    .decision-logical { direction: ltr; unicode-bidi: bidi-override; }
    .decision-meta { overflow: hidden; color: var(--muted); font: var(--text-label)/1.4 var(--mono); text-overflow: ellipsis; white-space: nowrap; }
    .decision-permissions { display: grid; gap: 2px; min-width: 0; margin: 0; padding: 0; list-style: none; font: var(--text-label)/1.45 var(--mono); }
    .decision-permissions li { white-space: pre-wrap; overflow-wrap: anywhere; }
    /* The plan sits on the card itself (a box in a box is one too many); a long one scrolls. */
    .decision .markdown { max-height: 320px; overflow: auto; }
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
    /* Numbered choices stack as full-width rows; the number key picks one (answerByKey). Focus fills the row with the
       theme's button colour; at rest every choice weighs the same, so none is nudged. */
    .decision-actions.numbered { display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; padding: 0 8px 8px; }
    .decision.pending .decision-actions.numbered button[data-key] { justify-content: flex-start; gap: 9px; width: 100%; min-height: 30px; padding: 5px 8px; color: var(--fg); background: var(--fill-control); border: 1px solid var(--hc); border-radius: 6px; font-weight: 500; }
    .decision.pending .decision-actions.numbered button[data-key]:hover:not(:disabled) { background: var(--fill-hover); }
    .decision.pending .decision-actions.numbered button[data-key]:focus-visible { color: var(--vscode-button-foreground); background: var(--vscode-button-background); outline: 1px solid var(--vscode-contrastActiveBorder, transparent); }
    .decision-actions button[data-key]::before { content: attr(data-key); display: inline-grid; place-items: center; min-width: 16px; color: var(--muted); font-size: var(--text-small); font-weight: 500; line-height: 1; font-variant-numeric: tabular-nums; }
    .decision-actions button[data-key]:focus-visible::before { color: inherit; }
    .decision.pending .decision-actions.numbered button[data-key].confirming { color: var(--fg); background: var(--vscode-inputValidation-warningBackground, var(--fill-hover)); outline: 1px solid var(--vscode-editorWarning-foreground, var(--focus)); }
    .decision-hints { display: flex; justify-content: flex-end; }
    .decision-hints button.ghost { min-height: 22px; padding: 1px 6px; font-size: var(--text-label); }
    .decision-waiting { padding: 0 12px 11px; color: var(--muted); font-size: var(--text-small); }
    /* "Request changes": the box that sends a plan back, in place of the choices; then what was asked, on the settled card. */
    .decision-changes { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; padding: 0 8px 8px; }
    .decision-changes textarea { width: 100%; min-width: 0; min-height: 60px; resize: vertical; line-height: 1.45; }
    .decision-changes-actions { display: flex; justify-content: flex-end; gap: 6px; }
    .decision-changes-actions button { min-height: 24px; padding: 2px 10px; }
    .decision-feedback { padding-left: 9px; border-left: 2px solid var(--vscode-textBlockQuote-border, var(--line)); color: var(--fg); line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere; }
    .question { display: grid; gap: 5px; }
    .question strong { font-weight: 600; }
    /* A form's options wear the numbered rows' fill, so every way to answer looks alike; a checked one takes the focus edge. */
    .option { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 8px; align-items: start; min-height: 30px; padding: 6px 8px; background: var(--fill-control); border: 1px solid var(--hc); border-radius: 6px; cursor: pointer; }
    .option:hover { background: var(--fill-hover); }
    .option:has(input:checked) { border-color: var(--focus); }
    .option input { margin: 2px 0 0; accent-color: var(--focus); }
    .option small, .choice-copy small { display: block; color: var(--muted); font-size: var(--text-label); font-weight: 400; }
    .freeform { width: 100%; min-height: 54px; resize: vertical; }
    /* A pick-one question's options are the numbered rows; one with a description wraps under its label. */
    .decision.pending .decision-actions.numbered button.choice { align-items: flex-start; white-space: normal; text-align: left; }
    .decision-actions button.choice::before { line-height: inherit; }
    .choice-copy { display: grid; gap: 1px; min-width: 0; overflow-wrap: anywhere; }
    /* Under a pick-one question's rows: a box for a different answer, then Skip, each 4px below what's above, as rows are. */
    .decision-own { display: flex; align-items: flex-end; gap: 6px; margin: -4px 8px 8px; }
    .decision > .decision-actions.decision-hints { margin-top: -4px; padding: 0 8px 8px; }
    .decision-own .freeform { flex: 1; min-width: 0; min-height: 30px; }
    .decision-own button { flex: none; min-height: 30px; }

    /* Room setup */
    .empty, .room-guide { width: min(100%, 316px); margin-inline: auto; display: grid; align-content: center; justify-items: start; gap: 6px; }
    .empty { min-height: 100%; padding: 12px 4px 36px; animation: rise 260ms var(--ease-out) both; }
    .empty img { width: 42px; height: 42px; margin-bottom: 8px; }
    .empty h2, .room-guide h2 { margin: 0; font-size: var(--text-headline); font-weight: 600; line-height: 1.3; text-wrap: balance; letter-spacing: -.018em; }
    .empty h2 { max-width: 23ch; }
    .empty p, .room-guide p { margin: 0; color: var(--muted); font-size: var(--text-small); }
    .empty .actions { display: grid; width: 100%; gap: 6px; margin-top: 14px; }
    .empty .actions button { min-height: 34px; font-weight: 500; border-radius: 6px; }
    .empty .actions .secondary { margin-top: 10px; }
    .join-form { display: none; width: 100%; margin-top: 4px; gap: 6px; }
    .join-form.visible { display: flex; animation: rise var(--medium) var(--ease-out) both; }
    .join-form input { min-width: 0; flex: 1; font-size: var(--text-small); }
    .room-guide { margin-top: clamp(24px, 10vh, 120px); text-align: center; justify-items: center; max-width: 255px; }
    .room-guide > svg.i { width: 28px; height: 28px; color: var(--accent); margin-bottom: 5px; }
    .room-guide h2 { font-size: var(--text-heading); }
    /* An ended room says what comes next under its last line, not only in the header's back arrow. */
    .room-end { display: flex; justify-content: center; margin-top: 14px; }

    /* Footer: status row, decisions pill, up-next queue, composer */
    footer { padding: 0 10px 10px; }
    /* What the agent is doing right now, pinned above the composer so it never scrolls away. */
    .agent-status { display: flex; align-items: center; gap: 5.5px; min-width: 0; min-height: 26px; margin: 0 0 4px; padding: 0 0 0 2.5px; color: var(--muted); font-size: var(--text-small); animation: rise var(--medium) var(--ease-out) both; }
    .agent-status-spark { flex: none; width: 16px; height: 6px; background: radial-gradient(circle, var(--accent) 1.6px, transparent 2px) 0 50% / 5.5px 6px repeat-x; animation: breathe 1.2s ease-in-out infinite; }
    .agent-status-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--fg); font-weight: 500; }
    .agent-status.warning .agent-status-label { color: color-mix(in srgb, var(--vscode-charts-orange) 62%, var(--fg)); }

    .pending-pill { display: none; width: 100%; justify-content: flex-start; min-height: 26px; margin: 0 0 6px; padding: 3px 10px; color: var(--fg); background: var(--surface); border: 1px solid var(--focus); border-radius: 6px; font-size: var(--text-small); }
    .pending-pill.visible { display: flex; }
    .pending-pill:hover { background: var(--hover); }
    .pending-pill svg.i { color: var(--focus); }
    .pending-pill.observing { color: var(--muted); border-color: var(--line); }
    .pending-pill.observing svg.i { color: var(--muted); }
    /* The agent's checklist (Claude's todos, Codex's plan) */
    /* Unboxed, like the queue under it: the footer reads as one surface above the composer. */
    .plan-tray { display: none; margin-bottom: 4px; }
    .plan-tray.visible { display: block; animation: rise var(--medium) var(--ease-out) both; }
    .plan-toggle { display: flex; width: 100%; align-items: center; justify-content: flex-start; gap: 6px; min-height: 26px; padding: 3px 6px 3px 2px; color: var(--muted); background: transparent; border: 0; border-radius: 6px; font-size: var(--text-label); text-align: left; }
    .plan-toggle:hover { background: var(--hover); }
    .plan-toggle strong { color: var(--fg); font-weight: 600; }
    .plan-toggle .plan-current { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .plan-toggle .chev { transition: transform var(--fast) ease; }
    .plan-tray.open .plan-toggle .chev { transform: rotate(90deg); }
    .plan-list { display: none; margin: 0; padding: 2px 6px 6px 22px; list-style: none; max-height: 132px; overflow-y: auto; overscroll-behavior: contain; }
    .plan-tray.open .plan-list { display: block; }
    .plan-step { display: flex; align-items: flex-start; gap: 7px; padding: 2px 0; font-size: var(--text-small); line-height: 1.4; }
    .plan-mark { display: inline-flex; flex: none; align-items: center; justify-content: center; width: 14px; height: 14px; margin-top: 2px; border: 1px solid var(--muted); border-radius: 4px; }
    .plan-mark svg.i { width: 11px; height: 11px; }
    .plan-step.completed { color: var(--muted); }
    .plan-step.completed .plan-text { text-decoration: line-through; }
    .plan-step.completed .plan-mark { color: var(--add); border-color: var(--add); }
    .plan-step.in_progress .plan-text { font-weight: 600; }
    .plan-step.in_progress .plan-mark { border-color: var(--focus); }
    .plan-step.in_progress .plan-mark::after { content: ""; width: 6px; height: 6px; border-radius: 50%; background: var(--focus); }
    .plan-explanation { margin: 0 0 4px; color: var(--muted); font-size: var(--text-small); }
    #queue { display: none; margin-bottom: 8px; }
    #queue.visible { display: block; }
    /* "Up next" starts where the rows' avatars and the Tasks chevron do: one left edge down the footer. */
    .queue-head { display: flex; align-items: baseline; gap: 5px; padding: 0 0 2px 3px; color: var(--muted); font-size: var(--text-label); }
    /* Queued prompts are one line each, unboxed; their actions appear on hover or keyboard focus, as in Source Control. */
    .queue-list { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0; max-height: min(150px, 24vh); overflow-y: auto; }
    .queue-item { border-radius: 6px; }
    .queue-item:hover, .queue-item:focus-within { background: var(--fill-control); }
    .queue-item.entering { animation: rise var(--medium) var(--ease-out) both; }
    .queue-row { position: relative; display: grid; grid-template-columns: 16px auto minmax(0, 1fr) auto; gap: 5.5px; align-items: center; min-height: 28px; padding: 3px 6px 3px 2.5px; }
    .queue-row .who { width: 16px; height: 16px; font-size: 9px; }
    .queue-author { color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--text-small); font-weight: 500; }
    .queue-author::after { content: ' ·'; }
    .queue-editing { color: var(--muted); }
    .queue-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--text-small); }
    .queue-actions { position: absolute; top: 50%; right: 4px; display: flex; align-items: center; gap: 1px; padding-left: 8px; transform: translateY(-50%); }
    .queue-item:hover .queue-actions, .queue-actions:focus-within { background: linear-gradient(var(--fill-control) 0 0), var(--bg); }
    /* Steer (while a turn runs), Edit and Remove wait for hover or keyboard focus, as in Source Control; a touch screen shows them. */
    .queue-actions button:is(.icon, .steer) { width: 0; min-height: 22px; overflow: hidden; padding: 0; color: var(--muted); background: transparent; border-color: transparent; border-radius: 5px; opacity: 0; transition: opacity var(--fast) ease; }
    .queue-item:hover .queue-actions button.icon, .queue-actions:focus-within button.icon { width: 22px; opacity: 1; }
    .queue-item:hover .queue-actions button.steer, .queue-actions:focus-within button.steer { width: auto; padding: 1px 6px; opacity: 1; }
    .queue-actions button:is(.icon, .steer):hover { color: var(--fg); background: var(--hover); }
    .queue-actions button.steer { gap: 4px; font-size: var(--text-small); }
    .queue-actions button:is(.icon, .steer) svg.i { width: 13px; height: 13px; }
    /* Where actions stay in view (the next prompt's Steer while a turn runs; every action on a touch screen) they take
       their own column, so the prompt's text ends before them instead of running under them. */
    .queue-item.leads .queue-actions { position: static; padding-left: 0; transform: none; background: none; }
    .queue-item.leads .queue-actions button.steer { width: auto; padding: 1px 6px; opacity: 1; }
    @media (hover: none) {
      .queue-actions { position: static; padding-left: 0; transform: none; }
      .queue-item:hover .queue-actions, .queue-actions:focus-within { background: none; }
      .queue-actions button.icon { width: 22px; opacity: 1; }
      .queue-actions button.steer { width: auto; padding: 1px 6px; opacity: 1; }
    }
    .queue-editor { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; padding: 0 6px 8px 24px; }
    .queue-editor textarea { width: 100%; min-width: 0; min-height: 54px; resize: vertical; }
    .queue-editor-actions { display: flex; justify-content: flex-end; gap: 6px; }
    .queue-editor-actions button { min-height: 22px; padding: 2px 9px; font-size: var(--text-label); }

    .composer { --mode-color: var(--focus); position: relative; border: 1px solid var(--hairline-strong); border-radius: 12px; background: var(--raised); transition: border-color var(--fast) ease; }
    /* Focus lights the edge in the approval mode's colour, so the mode is visible where you type. */
    .composer:has(.picker.mode[data-mode="auto-edit"]) { --mode-color: color-mix(in srgb, var(--vscode-charts-orange) 75%, var(--fg)); }
    .composer:has(.picker.mode[data-mode="plan"]) { --mode-color: color-mix(in srgb, var(--vscode-charts-blue) 75%, var(--fg)); }
    .composer:focus-within { border-color: var(--mode-color); }
    .composer.disabled { opacity: .6; }
    /* Watching: no box and no controls they can't use, only the / menu and a line that says who decides. */
    .composer.watching { border-color: transparent; background: transparent; }
    .composer.watching :is(textarea, .attachments, .model-group, #mention, .picker.mode, .send, .composerbar > .spacer) { display: none; }
    .composer.watching .composerbar { padding: 2px 0 0; }
    .watching-note { flex: 1; min-width: 0; padding: 0 4px; color: var(--muted); font-size: var(--text-small); line-height: 1.4; }
    .composer textarea { display: block; width: 100%; min-height: 48px; max-height: 200px; margin: 0; padding: 11px 12px 4px; resize: none; color: var(--vscode-input-foreground); background: transparent; border: 0; border-radius: 0; line-height: 1.45; }
    .composer textarea:focus-visible { outline: none; }
    /* The theme's placeholder grey falls under 4.5:1 on the raised composer in light themes; lean it toward the text colour. */
    .composer textarea::placeholder { color: color-mix(in srgb, var(--vscode-input-placeholderForeground, var(--muted)) 78%, var(--fg)); }
    .composerbar { display: flex; align-items: center; gap: 2px; min-width: 0; padding: 4px 7px 7px; }
    /* Model and effort apply to everyone in this room. */
    .model-group { display: inline-flex; flex: 0 1 auto; align-items: center; min-width: 0; height: 24px; margin-left: 2px; border-radius: 5px; }
    .model-group.hidden { display: none; }
    .picker { --tint: var(--muted); position: relative; display: inline-flex; flex: 0 1 auto; align-items: center; min-width: 0; height: 24px; border-radius: 999px; color: var(--muted); transition: background-color var(--fast) ease, color var(--fast) ease; }
    .picker:hover { color: var(--fg); background: var(--hover); }
    .picker select { field-sizing: content; min-width: 0; max-width: 150px; height: 24px; padding: 0 9px; color: inherit; background: transparent; border: 0; border-radius: 999px; outline: none; cursor: pointer; font-size: var(--text-label); text-overflow: ellipsis; appearance: none; -webkit-appearance: none; }
    .picker select:focus-visible { outline: 1px solid var(--focus); outline-offset: -1px; }
    .picker select:disabled { cursor: default; }
    .picker:has(select:disabled) { opacity: .55; }
    .picker:has(select:disabled):hover { background: transparent; color: var(--muted); }
    .model-group .picker, .model-group select { border-radius: 5px; }
    .model-group .picker:first-child { color: var(--fg); font-weight: 500; }
    .model-group select { padding: 0 20px 0 7px; font-size: var(--text-small); }
    .model-group .picker > svg.i { position: absolute; right: 5px; width: 12px; height: 12px; pointer-events: none; color: var(--muted); }
    .model-group .picker:has(select:disabled) > svg.i { display: none; }
    .model-group select:disabled { padding-right: 7px; }
    .model-group .picker:hover { background: color-mix(in srgb, var(--fg) 8%, transparent); }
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
    button.usage-chip { flex: none; gap: 4px; min-height: 24px; height: 24px; margin-left: 2px; padding: 0 8px 0 6px; color: var(--muted); background: transparent; border-color: transparent; border-radius: 999px; font-size: var(--text-label); font-variant-numeric: tabular-nums; }
    button.usage-chip:hover:not(:disabled), button.usage-chip[aria-expanded="true"] { color: var(--fg); background: var(--hover); }
    button.usage-chip svg.i { width: 13px; height: 13px; }
    /* Per token: an orange tint, as money leaves with every prompt. A limit or cap nearly used up warns over it: warning
       tone (the view's one warning colour) and a 1px ring, so the chip reads differently from the moment it matters (the text also says how close). */
    button.usage-chip.metered { color: color-mix(in srgb, var(--vscode-charts-orange) 70%, var(--fg)); background: color-mix(in srgb, var(--vscode-charts-orange) 14%, transparent); }
    button.usage-chip.metered:hover:not(:disabled), button.usage-chip.metered[aria-expanded="true"] { background: color-mix(in srgb, var(--vscode-charts-orange) 22%, transparent); }
    button.usage-chip.warn { color: color-mix(in srgb, var(--vscode-charts-orange) 62%, var(--fg)); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--vscode-charts-orange) 60%, transparent); font-weight: 600; }
    button.usage-chip[hidden] { display: none; }
    .context-chip { display: inline-flex; flex: none; align-items: center; gap: 3px; padding: 0 3px; color: var(--muted); font-size: var(--text-label); white-space: nowrap; }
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
      .changes button.undo, .changes button.pull-request { width: 26px; padding: 0; }
    }
    .context-chip[hidden] { display: none; }
    .context-chip.warn { color: color-mix(in srgb, var(--vscode-charts-orange) 62%, var(--fg)); }
    .command-option .mention-name { max-width: none; }
    .command-option .mention-dir { margin-left: auto; padding-left: 8px; text-align: right; }
    .usage-panel { padding: 10px 12px; font-size: var(--text-small); }
    .usage-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 6px; }
    .usage-limit { color: var(--muted); font-size: var(--text-label); }
    .usage-rows { display: grid; gap: 1px; }
    /* A narrow panel moves a row's numbers under its name rather than cutting the name to "Ad…". */
    .usage-row { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 0 12px; min-height: 24px; }
    .usage-row.total { margin-top: 4px; padding-top: 5px; border-top: 1px solid var(--line); font-weight: 600; }
    .usage-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .usage-value { flex: 0 1 auto; margin-left: auto; color: var(--muted); font-size: var(--text-label); text-align: right; }
    .usage-row.total .usage-value { color: var(--fg); }
    .usage-foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 8px; margin-top: 8px; color: var(--muted); font-size: var(--text-label); }
    .usage-foot > span:first-child { flex: 1 1 180px; }
    .usage-actions { display: flex; gap: 4px; margin-left: auto; }
    .usage-foot button { flex: none; min-height: 22px; padding: 1px 8px; font-size: var(--text-label); }
    .picker select option { color: var(--vscode-dropdown-foreground); background: var(--vscode-dropdown-background); }
    .composerbar .spacer { flex: 1; }
    .composerbar button.mention-button { flex: none; width: 24px; min-height: 24px; color: var(--muted); }
    .composerbar button.mention-button:hover:not(:disabled) { color: var(--fg); }
    .composerbar button.mention-button svg.i { width: 14px; height: 14px; }
    .mentions { position: absolute; left: 0; right: 0; bottom: calc(100% + 4px); z-index: 5; max-height: 232px; overflow-y: auto; padding: 4px; color: var(--vscode-quickInput-foreground, var(--fg)); background: var(--vscode-quickInput-background, var(--vscode-editorWidget-background, var(--bg))); border: 1px solid var(--vscode-widget-border, var(--line)); border-radius: 8px; }
    .mention-option { display: flex; align-items: center; gap: 7px; min-height: 26px; padding: 3px 8px; border-radius: 5px; cursor: pointer; font-size: var(--text-small); }
    .mention-option svg.i { flex: none; width: 13px; height: 13px; color: var(--muted); }
    .mention-option[aria-selected="true"] { color: var(--vscode-list-activeSelectionForeground, var(--fg)); background: var(--vscode-list-activeSelectionBackground, var(--hover)); }
    .mention-option[aria-selected="true"] svg.i, .mention-option[aria-selected="true"] .mention-dir { color: inherit; opacity: .8; }
    .mention-name { flex: none; max-width: 60%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .mention-dir { min-width: 0; overflow: hidden; color: var(--muted); font-size: var(--text-label); text-overflow: ellipsis; white-space: nowrap; }
    .mention-empty { padding: 6px 8px; color: var(--muted); font-size: var(--text-small); }
    button.send { flex: none; width: 26px; min-height: 26px; padding: 0; border-color: transparent; border-radius: 6px; }
    button.send.queueing { width: auto; gap: 4px; padding: 0 7px; border-radius: 6px; font-size: var(--text-small); font-weight: 500; }
    button.send svg.i { width: 15px; height: 15px; stroke-width: 1.8; }
    button.send.stopping { color: var(--bg); background: var(--fg); }
    button.send.stopping:hover:not(:disabled) { background: color-mix(in srgb, var(--fg) 82%, var(--bg)); }
    button.send.stopping svg.i { fill: currentColor; stroke: none; }
    button.send:disabled { color: var(--muted); background: color-mix(in srgb, var(--fg) 10%, transparent); opacity: 1; }

    @keyframes rise { from { opacity: .4; transform: translateY(5px); } to { opacity: 1; transform: none; } }
    @keyframes pop { from { opacity: 0; transform: scale(.8); } to { opacity: 1; transform: none; } }
    @keyframes spin { to { transform: rotate(360deg); } }
    @keyframes breathe { 50% { opacity: .4; } }
    @keyframes flash { 0%, 100% { box-shadow: 0 0 0 1px var(--focus); } 40% { box-shadow: 0 0 0 4px color-mix(in srgb, var(--focus) 35%, transparent); } }
    /* The mode keeps its words ("Ask first") while they fit beside model and effort, now that no billing chip competes;
       in the narrowest sidebar it shows only its icon (still tinted), and the menu still opens from it. */
    @container (max-width: 320px) {
      .picker.mode { justify-content: center; width: 26px; }
      .picker.mode .picker-icon { margin: 0; }
      .picker.mode select { position: absolute; inset: 0; width: 100%; max-width: none; padding: 0; opacity: 0; }
      /* With a cost chip too, the / button gives its room to the model name: typing / in the prompt opens the same menu,
         as typing @ does for the mention button. Someone watching has no prompt box, so theirs stays. */
      .composer:not(.watching) .composerbar:has(#usageChip:not([hidden])) #commandsButton { display: none; }
      /* The model is the setting people check, so it keeps its name and effort folds to its chevron (its tooltip and
         menu still give the level). */
      .composerbar:has(#usageChip:not([hidden])) .model-group .picker:first-child { flex-shrink: 0; max-width: 96px; }
    }
    @container (max-width: 360px) {
      .context-chip span { display: none; }
      .model-group select { padding-left: 5px; }
    }
    /* With both chips showing (a per-token or nearly capped room whose context is filling), give them, the mode and Queue
       their own line before a long model name can squeeze the mode or effort off screen; one chip fits beside them. */
    @container (max-width: 440px) {
      .composerbar:has(#usageChip:not([hidden])):has(#contextChip:not([hidden])) { flex-wrap: wrap; }
      .composerbar:has(#usageChip:not([hidden])):has(#contextChip:not([hidden])) .model-group { flex: 1 0 calc(100% - 60px); }
      .picker.mode { flex-shrink: 0; }
      /* Short of room (a per-token room's cost chip at ~300px), effort gives way first, down to its chevron (the menu
         and its tooltip still say the level); only then does a long model name take an ellipsis. The model is the one
         people check. */
      .model-group .effort { flex-shrink: 100; min-width: 22px; }
      .picker.mode:focus-within { outline: 1px solid var(--focus); }
    }
    @container (max-width: 390px) {
      header { gap: 6px; padding-left: 10px; }
      .changes-toggle .glyph { display: none; }
    }
    @container (max-width: 340px) {
      .usage-of { display: none; }
      .changes .review-label { display: none; }
      /* "2 files +60 −6" still reads; "2 files…" does not. */
      .changes-verb { display: none; }
      /* Beside its name a command's description shrinks to a fragment here: only the highlighted one shows it, whole, below. */
      .command-option { flex-wrap: wrap; row-gap: 1px; }
      .command-option .mention-dir { display: none; }
      .command-option[aria-selected="true"] .mention-dir { display: block; flex-basis: 100%; margin-left: 20px; padding-left: 0; text-align: left; white-space: normal; }
      .changes button.review { width: 26px; padding: 0; }
      .tools { gap: 1px; }
      #people { padding-inline: 1px; }
      #people .who { margin-left: -9px; }
    }
    /* In the narrowest sidebar Invite folds to its icon (its label stays the tooltip), so the room code keeps every character. */
    @container (max-width: 315px) {
      #copy span { display: none; }
      #copy { width: 27px; padding: 0; }
    }
    @media (max-height: 540px) {
      .composer textarea { max-height: 21vh; min-height: 34px; }
      .plan-list { max-height: 16vh; }
    }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { scroll-behavior: auto !important; animation: none !important; transition: none !important; }
    }
    body.vscode-high-contrast .decision, body.vscode-high-contrast .item.user, body.vscode-high-contrast .composer, body.vscode-high-contrast .changes { border-color: var(--vscode-contrastBorder); }
    body.vscode-high-contrast .queue-item { outline: 1px solid var(--vscode-contrastBorder); outline-offset: -1px; }
`;
