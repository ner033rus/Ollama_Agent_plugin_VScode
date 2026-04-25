(function () {
  const vscode = acquireVsCodeApi();
  const thread = document.getElementById('thread');
  const input = document.getElementById('input');
  const send = document.getElementById('btn-send');
  const refresh = document.getElementById('btn-refresh');
  const saveUrl = document.getElementById('btn-save-url');
  const baseUrl = document.getElementById('base-url');
  const btnNewTab = document.getElementById('btn-new-tab');
  const btnHistory = document.getElementById('btn-history');
  const historyPopover = document.getElementById('history-popover');
  const historyAnchor = document.getElementById('history-anchor');
  const btnSettings = document.getElementById('btn-settings');
  const settingsPanel = document.getElementById('settings-panel');
  const chatTabs = document.getElementById('chat-tabs');
  const modelSelect = document.getElementById('model-select');
  const agentSelect = document.getElementById('agent-select');
  const iiCompressionToggle = document.getElementById('ii-compression-toggle');
  const attachmentsNode = document.getElementById('attachments');
  const dropHint = document.getElementById('drop-hint');
  const tokenUsage = document.getElementById('token-usage');

  let streaming = false;
  let assistantBubble = null;
  let attachments = [];
  let dragShiftActive = false;
  const toolBlocks = new Map();
  const processBlocks = new Map();
  let activeChatId = '';
  let sessionState = { sessions: [], openChatIds: [], activeChatId: '', agentPreset: 'agent' };

  function setAgentSelectFromPreset(preset) {
    if (!agentSelect) {
      return;
    }
    agentSelect.value = preset === 'ii' ? 'ii' : 'agent';
  }

  function setIiCompressionEnabled(enabled) {
    if (!iiCompressionToggle) {
      return;
    }
    iiCompressionToggle.checked = !!enabled;
  }

  function initAgentSelectOptions() {
    if (!agentSelect) {
      return;
    }
    agentSelect.innerHTML = '';
    for (const { value, label } of [
      { value: 'agent', label: 'Агент' },
      { value: 'ii', label: 'ИИ' },
    ]) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      agentSelect.appendChild(option);
    }
  }
  initAgentSelectOptions();

  function progress(used, limit) {
    const safeUsed = Number.isFinite(used) ? Math.max(0, used) : 0;
    const safeLimit = Number.isFinite(limit) && limit > 0 ? limit : 256000;
    return Math.max(0, Math.min(1, safeUsed / safeLimit));
  }

  /** Short Ru-style token counts for tooltip, e.g. 1500 → "1.5к", 256000 → "256к", 1e6 → "1м". */
  function formatTokenAmountShort(n) {
    const x = Number(n);
    if (!Number.isFinite(x) || x <= 0) {
      return '0';
    }
    if (x >= 1_000_000) {
      const m = x / 1_000_000;
      const s = m % 1 < 0.01 ? String(Math.round(m)) : String(Math.round(m * 10) / 10).replace(/\.0$/, '');
      return `${s}м`;
    }
    if (x >= 1000) {
      const k = x / 1000;
      const s = k % 1 < 0.01 ? String(Math.round(k)) : String(Math.round(k * 10) / 10).replace(/\.0$/, '');
      return `${s}к`;
    }
    return String(Math.round(x));
  }

  function tokenUsageTooltip(used, limit) {
    const u = Number.isFinite(used) ? Math.max(0, used) : 0;
    const lim = Number.isFinite(limit) && limit > 0 ? limit : 256000;
    return `(${formatTokenAmountShort(u)} / ${formatTokenAmountShort(lim)})`;
  }

  function addBubble(role, text) {
    const row = document.createElement('div');
    row.className = `msg ${role}`;
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.textContent = text || '';
    row.appendChild(bubble);
    thread.appendChild(row);
    thread.scrollTop = thread.scrollHeight;
    return bubble;
  }

  function addConfirmBubble(id, text) {
    const row = document.createElement('div');
    row.className = 'msg confirm';
    const bubble = document.createElement('div');
    bubble.className = 'bubble confirm-bubble';
    const body = document.createElement('div');
    body.className = 'confirm-text';
    body.textContent = text || 'Разрешить действие один раз?';
    const actions = document.createElement('div');
    actions.className = 'confirm-actions';
    const allow = document.createElement('button');
    allow.type = 'button';
    allow.textContent = 'Разрешить';
    const allowAll = document.createElement('button');
    allowAll.type = 'button';
    allowAll.textContent = 'Разрешить всё в сессии';
    const deny = document.createElement('button');
    deny.type = 'button';
    deny.textContent = 'Отклонить';
    allow.addEventListener('click', () => {
      vscode.postMessage({ type: 'confirmResult', id, allow: true });
      row.remove();
    });
    allowAll.addEventListener('click', () => {
      vscode.postMessage({ type: 'confirmResult', id, allow: true, allowAllSession: true });
      row.remove();
    });
    deny.addEventListener('click', () => {
      vscode.postMessage({ type: 'confirmResult', id, allow: false });
      row.remove();
    });
    actions.appendChild(allow);
    actions.appendChild(allowAll);
    actions.appendChild(deny);
    bubble.appendChild(body);
    bubble.appendChild(actions);
    row.appendChild(bubble);
    thread.appendChild(row);
    thread.scrollTop = thread.scrollHeight;
  }

  function tryParseJson(raw) {
    if (typeof raw !== 'string' || !raw.trim()) {
      return null;
    }
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  function fileNameFromPath(filePath) {
    if (!filePath || typeof filePath !== 'string') {
      return '';
    }
    const normalized = filePath.replace(/\\/g, '/');
    const parts = normalized.split('/').filter(Boolean);
    return parts.length ? parts[parts.length - 1] : normalized;
  }

  function truncateTitle(s, max) {
    if (!s || typeof s !== 'string') {
      return '';
    }
    const t = s.trim();
    if (t.length <= max) {
      return t;
    }
    return `${t.slice(0, max - 1)}…`;
  }

  function toolLabel(toolName, payloadText) {
    const parsed = tryParseJson(payloadText);
    const action = parsed && typeof parsed.action === 'string' ? parsed.action.trim() : '';
    const filePath = parsed && typeof parsed.path === 'string' ? parsed.path.trim() : '';
    const fileName = fileNameFromPath(filePath);
    if (action === 'read' && fileName) {
      return `Read file: ${fileName}`;
    }
    if (action === 'create' && fileName) {
      return `Create file: ${fileName}`;
    }
    if (action === 'edit' && fileName) {
      return `Edit file: ${fileName}`;
    }
    if (action === 'delete' && fileName) {
      return `Delete file: ${fileName}`;
    }
    if (toolName === 'terminal_exec') {
      const cmd = parsed && typeof parsed.command === 'string' ? parsed.command.trim() : '';
      const quoted = JSON.stringify(truncateTitle(cmd, 120));
      return `Tool: terminal_exec ${quoted}`;
    }
    return `Tool: ${toolName}`;
  }

  function terminalIconSvg() {
    return (
      '<svg class="tool-terminal-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">' +
      '<rect x="2.25" y="3.25" width="11.5" height="9.5" rx="1.25" stroke="currentColor" stroke-width="1.2"/>' +
      '<path d="M4.5 6.5 6.5 8.5 4.5 10.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<path d="M8.25 10.75h3.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>' +
      '</svg>'
    );
  }

  function fileDocumentIconSvg() {
    return (
      '<svg class="tool-file-svg" width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">' +
      '<path d="M9.5 2.5H4.75a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h6.5a1 1 0 0 0 1-1V5.2L9.5 2.5Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/>' +
      '<path d="M9.25 2.75V5.5H12" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/>' +
      '<path d="M5.25 8.5h4.5M5.25 10.5H9" stroke="currentColor" stroke-width="1" stroke-linecap="round" opacity="0.65"/>' +
      '</svg>'
    );
  }

  function applyToolSummary(summaryEl, toolName, payloadText, phase) {
    const suffix = phase === 'running' ? '(running)' : '(done)';
    summaryEl.replaceChildren();
    if (toolName === 'terminal_exec') {
      const icon = document.createElement('span');
      icon.className = 'tool-summary-icon';
      icon.setAttribute('aria-hidden', 'true');
      icon.innerHTML = terminalIconSvg();
      const text = document.createElement('span');
      text.className = 'tool-summary-text';
      text.textContent = `${toolLabel('terminal_exec', payloadText)} ${suffix}`;
      summaryEl.appendChild(icon);
      summaryEl.appendChild(text);
      return;
    }
    if (toolName === 'project_file') {
      const icon = document.createElement('span');
      icon.className = 'tool-summary-icon tool-summary-icon-file';
      icon.setAttribute('aria-hidden', 'true');
      icon.innerHTML = fileDocumentIconSvg();
      const text = document.createElement('span');
      text.className = 'tool-summary-text';
      text.textContent = `${toolLabel('project_file', payloadText)} ${suffix}`;
      summaryEl.appendChild(icon);
      summaryEl.appendChild(text);
      return;
    }
    const text = document.createElement('span');
    text.className = 'tool-summary-text';
    text.textContent = `${toolLabel(toolName, payloadText)} ${suffix}`;
    summaryEl.appendChild(text);
  }

  function formatProjectFileMetaForPre(payloadText) {
    const parsed = tryParseJson(payloadText);
    if (!parsed) {
      return payloadText || '';
    }
    const action = typeof parsed.action === 'string' ? parsed.action.trim() : '';
    const copy = { ...parsed };
    if (action === 'create' && typeof copy.content === 'string' && copy.content.length > 0) {
      copy.content = `[${String(copy.content.length)} characters — shown above]`;
    }
    if (action === 'edit' && typeof copy.content === 'string' && copy.content.length > 0) {
      copy.content = `[${String(copy.content.length)} characters — shown above]`;
    }
    return JSON.stringify(copy, null, 2);
  }

  function ensureFileStreamPre(block) {
    if (block.fileStreamPre) {
      return block.fileStreamPre;
    }
    const pre = document.createElement('pre');
    pre.className = 'tool-pre file-tool-stream';
    pre.textContent = '';
    if (block.body && block.contentPre) {
      block.body.insertBefore(pre, block.contentPre);
    } else if (block.body) {
      block.body.appendChild(pre);
    }
    block.fileStreamPre = pre;
    return pre;
  }

  function parseReadFileOutput(out) {
    const s = out || '';
    const m = s.match(/^(Read file:[^\n]*)\n\n([\s\S]*)$/);
    if (m) {
      return { meta: m[1], content: m[2] };
    }
    return { meta: '', content: s };
  }

  function setupProjectFileBlockUi(block, tool, inputText) {
    if (tool !== 'project_file') {
      return;
    }
    const parsed = tryParseJson(inputText || '');
    const action = parsed && typeof parsed.action === 'string' ? parsed.action.trim() : '';
    if (['read', 'create', 'edit', 'delete'].includes(action)) {
      block.details.setAttribute('data-kind', action);
    } else {
      block.details.setAttribute('data-kind', 'other');
    }
    if (['read', 'create', 'edit'].includes(action)) {
      ensureFileStreamPre(block);
    }
    block.contentPre.textContent = formatProjectFileMetaForPre(inputText || '');
  }

  function finalizeProjectFileEnd(block, tool, lastInput, output) {
    if (tool !== 'project_file') {
      return false;
    }
    const parsed = tryParseJson(lastInput || '');
    const action = parsed && typeof parsed.action === 'string' ? parsed.action.trim() : '';
    if (action === 'read') {
      const { meta, content } = parseReadFileOutput(output);
      ensureFileStreamPre(block);
      if (content) {
        block.fileStreamPre.textContent = content;
      }
      block.contentPre.textContent = meta || output || '';
      return true;
    }
    if (action === 'create' || action === 'edit') {
      const tail = (output && `--- result ---\n${output}`.trim()) || '';
      const head = (block.contentPre.textContent || '').trim();
      block.contentPre.textContent = tail ? (head ? `${head}\n\n${tail}` : tail) : head;
      return true;
    }
    return false;
  }

  function ensureToolBlock(callId, toolName) {
    const existing = toolBlocks.get(callId);
    if (existing) {
      return existing;
    }
    const row = document.createElement('div');
    row.className = 'msg tool-block';
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    const details = document.createElement('details');
    details.className = 'tool-details';
    const summary = document.createElement('summary');
    applyToolSummary(summary, toolName, '', 'running');
    const body = document.createElement('div');
    body.className = 'tool-body';
    const contentPre = document.createElement('pre');
    contentPre.className = 'tool-pre tool-meta-pre';
    body.appendChild(contentPre);
    details.appendChild(summary);
    details.appendChild(body);
    bubble.appendChild(details);
    row.appendChild(bubble);
    thread.appendChild(row);
    thread.scrollTop = thread.scrollHeight;
    const block = { summary, details, body, contentPre, toolName, lastInput: '', fileStreamPre: null };
    toolBlocks.set(callId, block);
    return block;
  }

  function setBusy(next) {
    streaming = next;
    input.disabled = next;
    send.textContent = next ? '■' : '↑';
    send.setAttribute('aria-label', next ? 'Stop generation' : 'Send message');
    renderTabs();
  }

  function formatDateTime(ts) {
    const value = Number(ts);
    if (!Number.isFinite(value) || value <= 0) {
      return '-';
    }
    return new Date(value).toLocaleString();
  }

  function tabLoaderSvg() {
    return (
      '<svg class="chat-tab-loader-svg" width="12" height="12" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
      '<circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2" opacity="0.25"/>' +
      '<path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>' +
      '</svg>'
    );
  }

  function todoLoaderSvg() {
    return (
      '<svg class="todo-loader-svg" width="11" height="11" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
      '<circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2" opacity="0.25"/>' +
      '<path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>' +
      '</svg>'
    );
  }

  function renderTabs() {
    chatTabs.innerHTML = '';
    const openIds = Array.isArray(sessionState.openChatIds) ? sessionState.openChatIds : [];
    for (const chatId of openIds) {
      const meta = (sessionState.sessions || []).find((s) => s.id === chatId);
      if (!meta) {
        continue;
      }
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = `chat-tab${chatId === activeChatId ? ' active' : ''}`;
      const icon = document.createElement('span');
      const tabIsWorking = streaming && chatId === activeChatId;
      icon.className = `chat-tab-icon${tabIsWorking ? ' spinning' : ''}`;
      icon.setAttribute('aria-hidden', 'true');
      if (tabIsWorking) {
        icon.innerHTML = tabLoaderSvg();
      } else {
        icon.textContent = '💬';
      }
      const label = document.createElement('span');
      label.className = 'chat-tab-title';
      label.textContent = meta.title || 'New chat';
      const close = document.createElement('span');
      close.className = 'chat-tab-close';
      close.textContent = '×';
      close.title = 'Close tab';
      close.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        vscode.postMessage({ type: 'closeChat', chatId });
      });
      tab.appendChild(icon);
      tab.appendChild(label);
      tab.appendChild(close);
      tab.addEventListener('click', () => {
        if (chatId !== activeChatId) {
          vscode.postMessage({ type: 'switchChat', chatId });
        }
      });
      chatTabs.appendChild(tab);
    }
  }

  function setHistoryOpen(open) {
    historyPopover.hidden = !open;
    btnHistory.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  function setSettingsOpen(open) {
    settingsPanel.hidden = !open;
    btnSettings.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  function trashIconSvg() {
    return (
      '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
      '<path d="M5.5 3.5V2.75A1.25 1.25 0 0 1 6.75 1.5h2.5A1.25 1.25 0 0 1 10.5 2.75V3.5M3 3.5h10M4.5 3.5v9.25A1.25 1.25 0 0 0 5.75 14h4.5a1.25 1.25 0 0 0 1.25-1.25V3.5M6.5 6.75v4M9.5 6.75v4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>' +
      '</svg>'
    );
  }

  function renderHistoryPopover() {
    historyPopover.innerHTML = '';
    const sessions = Array.isArray(sessionState.sessions) ? sessionState.sessions : [];
    if (!sessions.length) {
      const empty = document.createElement('div');
      empty.className = 'history-popover-empty';
      empty.textContent = 'No saved chats yet';
      historyPopover.appendChild(empty);
      return;
    }
    for (const item of sessions) {
      const row = document.createElement('div');
      row.className = 'history-popover-row';
      row.setAttribute('role', 'presentation');

      const main = document.createElement('button');
      main.type = 'button';
      main.className = 'history-popover-item history-popover-item-main';
      main.setAttribute('role', 'option');
      const title = document.createElement('div');
      title.className = 'history-popover-title';
      title.textContent = item.title || 'New chat';
      const meta = document.createElement('div');
      meta.className = 'history-popover-meta';
      meta.textContent = `${formatDateTime(item.updatedAt)} · ${formatTokenAmountShort(item.tokensUsed || 0)}`;
      main.appendChild(title);
      main.appendChild(meta);
      main.addEventListener('click', () => {
        vscode.postMessage({ type: 'openFromHistory', chatId: item.id });
        setHistoryOpen(false);
      });

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'history-popover-delete';
      del.setAttribute('aria-label', 'Delete chat from history');
      del.title = 'Delete from history';
      del.innerHTML = trashIconSvg();
      del.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        vscode.postMessage({ type: 'deleteHistoryChat', chatId: item.id });
      });

      row.appendChild(main);
      row.appendChild(del);
      historyPopover.appendChild(row);
    }
  }

  function currentModel() {
    return String(modelSelect.value || '').trim();
  }

  function sendMessage() {
    const text = String(input.value || '').trim();
    if (!text && attachments.length === 0) {
      return;
    }
    if (streaming) {
      vscode.postMessage({ type: 'stop' });
      return;
    }
    vscode.postMessage({ type: 'send', text, model: currentModel(), attachments });
    input.value = '';
    attachments = [];
    renderAttachments();
  }

  function renderAttachments() {
    attachmentsNode.innerHTML = '';
    for (const item of attachments) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'attachment-chip';
      const icon = document.createElement('span');
      icon.className = 'attachment-icon';
      icon.textContent = fileIconForPath(item.path);
      const label = document.createElement('span');
      label.className = 'attachment-name';
      label.textContent = fileNameFromPath(item.path) || item.path;
      chip.appendChild(icon);
      chip.appendChild(label);
      chip.addEventListener('click', () => {
        attachments = attachments.filter((a) => a.path !== item.path);
        renderAttachments();
      });
      attachmentsNode.appendChild(chip);
    }
  }

  function fileIconForPath(filePath) {
    const name = (fileNameFromPath(filePath) || '').toLowerCase();
    if (!name) {
      return '📄';
    }
    if (name.endsWith('.md') || name.endsWith('.txt')) {
      return '📝';
    }
    if (name.endsWith('.json') || name.endsWith('.yaml') || name.endsWith('.yml') || name.endsWith('.toml')) {
      return '⚙️';
    }
    if (name.endsWith('.ts') || name.endsWith('.tsx') || name.endsWith('.js') || name.endsWith('.jsx')) {
      return '🧩';
    }
    if (name.endsWith('.py') || name.endsWith('.sh')) {
      return '🛠️';
    }
    if (name.endsWith('.css') || name.endsWith('.scss') || name.endsWith('.html')) {
      return '🎨';
    }
    if (name.endsWith('.png') || name.endsWith('.jpg') || name.endsWith('.jpeg') || name.endsWith('.svg') || name.endsWith('.webp')) {
      return '🖼️';
    }
    return '📄';
  }

  function parseDroppedPath(event) {
    const dt = event.dataTransfer;
    if (!dt) {
      return '';
    }
    if (dt.files && dt.files.length > 0) {
      const file = dt.files[0];
      if (file && typeof file.path === 'string' && file.path.trim()) {
        return file.path.trim();
      }
    }
    const uriList = dt.getData('text/uri-list');
    if (uriList) {
      const first = uriList
        .split('\n')
        .map((x) => x.trim())
        .find((x) => x && !x.startsWith('#'));
      if (first && first.startsWith('file://')) {
        try {
          const url = new URL(first);
          return decodeURIComponent(url.pathname || '');
        } catch {
          return '';
        }
      }
    }
    const plain = dt.getData('text/plain');
    if (plain.includes('/') || plain.includes('\\')) {
      return plain.trim();
    }
    return '';
  }

  function clearThread() {
    thread.innerHTML = '';
    assistantBubble = null;
    toolBlocks.clear();
    processBlocks.clear();
  }

  function ensureProcessBlock(runId, command, cwd) {
    const existing = processBlocks.get(runId);
    if (existing) {
      return existing;
    }
    const row = document.createElement('div');
    row.className = 'msg tool-block process-run-block';
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    const details = document.createElement('details');
    details.className = 'tool-details';
    details.open = true;
    const summary = document.createElement('summary');
    summary.className = 'tool-summary-text';
    summary.textContent = `Process: ${command || 'command'} (running)`;
    const body = document.createElement('div');
    body.className = 'tool-body';
    const meta = document.createElement('pre');
    meta.className = 'tool-pre tool-meta-pre';
    meta.textContent = JSON.stringify({ command: command || '', cwd: cwd || '.' }, null, 2);
    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.className = 'process-stop-btn';
    stopBtn.textContent = 'Stop process';
    stopBtn.addEventListener('click', () => {
      vscode.postMessage({ type: 'stopProcess', runId });
      stopBtn.disabled = true;
      stopBtn.textContent = 'Stopping...';
    });
    const output = document.createElement('pre');
    output.className = 'tool-pre';
    output.textContent = '';
    body.appendChild(meta);
    body.appendChild(stopBtn);
    body.appendChild(output);
    details.appendChild(summary);
    details.appendChild(body);
    bubble.appendChild(details);
    row.appendChild(bubble);
    thread.appendChild(row);
    thread.scrollTop = thread.scrollHeight;
    const block = { summary, output, stopBtn };
    processBlocks.set(runId, block);
    return block;
  }

  function classifyTodoLogLine(line) {
    const normalized = String(line || '');
    if (/^---\s*change history\b/i.test(normalized.trim())) {
      return 'diff-header';
    }
    if (/^\s*RED\s+-/.test(normalized) || /^\s*- /.test(normalized)) {
      return 'diff-removed';
    }
    if (/^\s*GREEN\s+\+/.test(normalized) || /^\s*\+ /.test(normalized)) {
      return 'diff-added';
    }
    return '';
  }

  function createTodoDetailsNode(detailsText, collapsed, done) {
    const details = document.createElement('details');
    details.className = 'todo-board-details';
    details.open = !(collapsed || done);
    const dsum = document.createElement('summary');
    dsum.textContent = 'Подробности выполнения';
    const pre = document.createElement('pre');
    pre.className = 'todo-board-log';
    const lines = String(detailsText).split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const lineEl = document.createElement('div');
      lineEl.className = 'todo-board-log-line';
      const lineKind = classifyTodoLogLine(lines[i]);
      if (lineKind) {
        lineEl.classList.add(lineKind);
      }
      lineEl.textContent = lines[i];
      pre.appendChild(lineEl);
    }
    details.appendChild(dsum);
    details.appendChild(pre);
    return details;
  }

  function renderTodoBoard(entry) {
    const runId = entry.runId || '';
    const items = Array.isArray(entry.items) ? entry.items : [];
    const row = document.createElement('div');
    row.className = 'msg todo-board-msg';
    const wrap = document.createElement('div');
    wrap.className = 'bubble todo-board-bubble';
    const title = document.createElement('div');
    title.className = 'todo-board-title';
    title.textContent = 'План (todo)';
    const box = document.createElement('div');
    box.className = 'todo-board';
    if (runId) {
      box.dataset.runId = runId;
    }
    const ul = document.createElement('ul');
    ul.className = 'todo-board-list';
    for (const it of items) {
      const li = document.createElement('li');
      li.className = 'todo-board-item';
      if (it.active) {
        li.classList.add('active');
      }
      if (it.done) {
        li.classList.add('done');
      }
      if (it.failed) {
        li.classList.add('failed');
      }
      const summary = document.createElement('div');
      summary.className = 'todo-board-item-summary';
      const mark = it.failed ? '✗' : it.done ? '✓' : '○';
      const left = document.createElement('span');
      left.className = 'todo-board-item-title';
      if (it.active) {
        left.innerHTML = `${todoLoaderSvg()} <span>${it.title || it.id || ''}</span>`;
      } else {
        left.textContent = `${mark} ${it.title || it.id || ''}`;
      }
      const right = document.createElement('span');
      right.className = 'todo-board-item-tokens';
      const tokens = Number(it.tokensUsed || 0);
      right.textContent = formatTokenAmountShort(tokens);
      summary.appendChild(left);
      summary.appendChild(right);
      li.appendChild(summary);
      const detailsText = typeof it.details === 'string' ? it.details : '';
      if (detailsText.trim()) {
        const details = createTodoDetailsNode(detailsText, it.collapsed, it.done);
        li.appendChild(details);
      }
      ul.appendChild(li);
    }
    box.appendChild(ul);
    wrap.appendChild(title);
    wrap.appendChild(box);
    row.appendChild(wrap);
    thread.appendChild(row);
    thread.scrollTop = thread.scrollHeight;
  }

  function syncTodoBoard(runId, items) {
    if (!runId) {
      return;
    }
    const box = thread.querySelector('.todo-board[data-run-id="' + String(runId).replace(/"/g, '') + '"]');
    if (!box) {
      renderTodoBoard({ type: 'todoBoard', runId, items: items || [] });
      return;
    }
    const ul = box.querySelector('.todo-board-list');
    if (!ul) {
      return;
    }
    ul.innerHTML = '';
    for (const it of items || []) {
      const li = document.createElement('li');
      li.className = 'todo-board-item';
      if (it.active) {
        li.classList.add('active');
      }
      if (it.done) {
        li.classList.add('done');
      }
      if (it.failed) {
        li.classList.add('failed');
      }
      const summary = document.createElement('div');
      summary.className = 'todo-board-item-summary';
      const mark = it.failed ? '✗' : it.done ? '✓' : '○';
      const left = document.createElement('span');
      left.className = 'todo-board-item-title';
      if (it.active) {
        left.innerHTML = `${todoLoaderSvg()} <span>${it.title || it.id || ''}</span>`;
      } else {
        left.textContent = `${mark} ${it.title || it.id || ''}`;
      }
      const right = document.createElement('span');
      right.className = 'todo-board-item-tokens';
      const tokens = Number(it.tokensUsed || 0);
      right.textContent = formatTokenAmountShort(tokens);
      summary.appendChild(left);
      summary.appendChild(right);
      li.appendChild(summary);
      const detailsText = typeof it.details === 'string' ? it.details : '';
      if (detailsText.trim()) {
        const details = createTodoDetailsNode(detailsText, it.collapsed, it.done);
        li.appendChild(details);
      }
      ul.appendChild(li);
    }
    thread.scrollTop = thread.scrollHeight;
  }

  function renderEntry(entry) {
    if (!entry || typeof entry !== 'object') {
      return;
    }
    if (entry.type === 'user') {
      addBubble('user', entry.text || '');
      return;
    }
    if (entry.type === 'assistant') {
      addBubble('assistant', entry.text || '');
      return;
    }
    if (entry.type === 'error') {
      addBubble('error', entry.text || 'Error');
      return;
    }
    if (entry.type === 'fileEvent') {
      const filePath = entry.path || '(unknown path)';
      if (entry.kind === 'delete') {
        addBubble('file-delete', `Deleted file: ${filePath}`);
      }
      return;
    }
    if (entry.type === 'fileStreamBody') {
      const block = toolBlocks.get(entry.callId);
      if (block) {
        ensureFileStreamPre(block);
        block.fileStreamPre.textContent = entry.text || '';
        thread.scrollTop = thread.scrollHeight;
      }
      return;
    }
    if (entry.type === 'todoBoard') {
      renderTodoBoard(entry);
      return;
    }
    if (entry.type === 'processEvent') {
      const runId = entry.runId || `run-${Date.now()}`;
      const block = ensureProcessBlock(runId, entry.command || '', entry.cwd || '.');
      if (entry.phase === 'start') {
        block.summary.textContent = `Process: ${entry.command || 'command'} (running)`;
        if (block.stopBtn) {
          block.stopBtn.disabled = false;
          block.stopBtn.textContent = 'Stop process';
        }
      } else if (entry.phase === 'output') {
        block.output.textContent += entry.text || '';
      } else {
        const code = Number.isFinite(entry.exitCode) ? String(entry.exitCode) : 'null';
        const sig = entry.signal ? `, signal=${entry.signal}` : '';
        block.summary.textContent = `Process finished: exit=${code}${sig}`;
        if (block.stopBtn) {
          block.stopBtn.disabled = true;
          block.stopBtn.textContent = 'Stopped';
        }
      }
      thread.scrollTop = thread.scrollHeight;
      return;
    }
    if (entry.type === 'toolEvent') {
      const callId = entry.callId || `tool-${Date.now()}`;
      const tool = entry.tool || 'unknown_tool';
      const block = ensureToolBlock(callId, tool);
      if (entry.phase === 'start') {
        const parsed = tryParseJson(entry.input || '');
        const action = parsed && typeof parsed.action === 'string' ? parsed.action.trim() : '';
        block.lastInput = entry.input || '';
        applyToolSummary(block.summary, tool, block.lastInput, 'running');
        if (tool === 'project_file') {
          setupProjectFileBlockUi(block, tool, block.lastInput);
        } else {
          const kind = tool === 'terminal_exec' ? 'terminal' : action || 'other';
          block.details.setAttribute('data-kind', kind);
          block.contentPre.textContent = entry.input || '';
        }
      } else {
        const output = entry.output || '';
        applyToolSummary(block.summary, tool, block.lastInput || entry.input || '', 'done');
        if (tool === 'project_file' && finalizeProjectFileEnd(block, tool, block.lastInput || entry.input, output)) {
          thread.scrollTop = thread.scrollHeight;
        } else {
          const current = block.contentPre.textContent || '';
          block.contentPre.textContent = current
            ? `${current}\n\n--- result ---\n${output}`
            : output;
        }
      }
    }
  }

  send.addEventListener('click', sendMessage);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  });

  refresh.addEventListener('click', () => {
    vscode.postMessage({ type: 'fetchModels' });
  });

  btnNewTab.addEventListener('click', () => {
    vscode.postMessage({ type: 'newChat' });
  });

  btnHistory.addEventListener('click', (e) => {
    e.stopPropagation();
    const next = historyPopover.hidden;
    if (next) {
      renderHistoryPopover();
    }
    setHistoryOpen(next);
    if (next) {
      setSettingsOpen(false);
    }
  });

  btnSettings.addEventListener('click', (e) => {
    e.stopPropagation();
    const next = settingsPanel.hidden;
    setSettingsOpen(next);
    if (next) {
      setHistoryOpen(false);
    }
  });

  saveUrl.addEventListener('click', () => {
    vscode.postMessage({ type: 'setBaseUrl', baseUrl: String(baseUrl.value || '') });
  });

  document.addEventListener('click', (e) => {
    const t = e.target;
    if (!historyAnchor.contains(t)) {
      setHistoryOpen(false);
    }
    const insideSettings = settingsPanel.contains(t) || btnSettings.contains(t);
    if (!insideSettings) {
      setSettingsOpen(false);
    }
  });

  if (agentSelect) {
    agentSelect.addEventListener('change', () => {
      const agent = agentSelect.value === 'ii' ? 'ii' : 'agent';
      vscode.postMessage({ type: 'setAgent', agent });
    });
  }

  if (iiCompressionToggle) {
    iiCompressionToggle.addEventListener('change', () => {
      vscode.postMessage({ type: 'setIiCompression', enabled: !!iiCompressionToggle.checked });
    });
  }

  modelSelect.addEventListener('change', () => {
    const model = currentModel();
    if (model) {
      vscode.postMessage({ type: 'setModel', model });
    }
  });

  window.addEventListener('dragover', (event) => {
    dragShiftActive = event.shiftKey || dragShiftActive;
    if (dragShiftActive) {
      event.preventDefault();
      dropHint.classList.add('active');
    }
  });

  window.addEventListener('dragleave', () => {
    dropHint.classList.remove('active');
    dragShiftActive = false;
  });

  window.addEventListener('drop', (event) => {
    dropHint.classList.remove('active');
    const allowed = event.shiftKey || dragShiftActive;
    dragShiftActive = false;
    if (!allowed) {
      return;
    }
    event.preventDefault();
    const path = parseDroppedPath(event);
    if (!path) {
      addBubble('error', 'Could not parse dropped file path. Drag from Explorer with Shift pressed.');
      return;
    }
    if (!attachments.some((a) => a.path === path)) {
      attachments.push({ path, requireFullRead: true });
      renderAttachments();
    }
  });

  window.addEventListener('message', (event) => {
    const msg = event.data;
    switch (msg.type) {
      case 'config':
        baseUrl.value = msg.baseUrl || '';
        setIiCompressionEnabled(msg.iiCompressionEnabled !== false);
        break;
      case 'tokenUsage':
        if (tokenUsage) {
          const p = progress(msg.used, msg.limit);
          tokenUsage.style.setProperty('--progress', String(p));
          const tone = p >= 0.9 ? 'danger' : p >= 0.7 ? 'warn' : 'ok';
          tokenUsage.setAttribute('data-tone', tone);
          const tip = tokenUsageTooltip(msg.used, msg.limit);
          tokenUsage.setAttribute('title', tip);
          tokenUsage.setAttribute('aria-label', `Token usage ${tip}`);
        }
        break;
      case 'models': {
        const models = Array.isArray(msg.models) ? msg.models : [];
        modelSelect.innerHTML = '';
        for (const model of models) {
          const option = document.createElement('option');
          option.value = model;
          option.textContent = model;
          modelSelect.appendChild(option);
        }
        if (msg.error) {
          addBubble('error', 'Cannot reach Ollama.');
        }
        break;
      }
      case 'clear':
        clearThread();
        break;
      case 'sessionState':
        sessionState = {
          sessions: Array.isArray(msg.sessions) ? msg.sessions : [],
          openChatIds: Array.isArray(msg.openChatIds) ? msg.openChatIds : [],
          activeChatId: String(msg.activeChatId || ''),
          agentPreset: msg.agentPreset === 'ii' ? 'ii' : 'agent',
        };
        activeChatId = sessionState.activeChatId;
        setAgentSelectFromPreset(sessionState.agentPreset);
        renderTabs();
        if (!historyPopover.hidden) {
          renderHistoryPopover();
        }
        break;
      case 'hydrateChat':
        activeChatId = String(msg.chatId || '');
        clearThread();
        if (Array.isArray(msg.entries)) {
          for (const entry of msg.entries) {
            renderEntry(entry);
          }
        }
        renderTabs();
        break;
      case 'user':
        addBubble('user', msg.text || '');
        break;
      case 'assistantStart':
        assistantBubble = addBubble('assistant', '');
        break;
      case 'assistantDelta':
        if (assistantBubble) {
          assistantBubble.textContent += msg.text || '';
          thread.scrollTop = thread.scrollHeight;
        }
        break;
      case 'assistantEnd':
      case 'aborted':
        assistantBubble = null;
        setBusy(false);
        break;
      case 'progress':
        setBusy(!!msg.active);
        break;
      case 'error':
        addBubble('error', msg.message || 'Error');
        setBusy(false);
        break;
      case 'fileEvent': {
        const filePath = msg.path || '(unknown path)';
        if (msg.kind === 'delete') {
          addBubble('file-delete', `Deleted file: ${filePath}`);
        }
        break;
      }
      case 'fileToolStreamStart': {
        const block = toolBlocks.get(msg.callId);
        if (block) {
          const pre = ensureFileStreamPre(block);
          pre.textContent = '';
        }
        break;
      }
      case 'fileToolStreamDelta': {
        const block = toolBlocks.get(msg.callId);
        if (block) {
          const pre = ensureFileStreamPre(block);
          pre.textContent += msg.text || '';
          thread.scrollTop = thread.scrollHeight;
        }
        break;
      }
      case 'fileToolStreamEnd': {
        const block = toolBlocks.get(msg.callId);
        if (block && block.fileStreamPre) {
          block.fileStreamPre.classList.add('file-tool-stream-ready');
        }
        break;
      }
      case 'toolEvent': {
        const callId = msg.callId || `tool-${Date.now()}`;
        const tool = msg.tool || 'unknown_tool';
        const block = ensureToolBlock(callId, tool);
        if (msg.phase === 'start') {
          block.lastInput = msg.input || '';
          applyToolSummary(block.summary, tool, block.lastInput, 'running');
          if (tool === 'project_file') {
            setupProjectFileBlockUi(block, tool, block.lastInput);
          } else {
            const parsed = tryParseJson(msg.input || '');
            const action = parsed && typeof parsed.action === 'string' ? parsed.action.trim() : '';
            const kind = tool === 'terminal_exec' ? 'terminal' : action || 'other';
            block.details.setAttribute('data-kind', kind);
            block.contentPre.textContent = msg.input || '';
          }
        } else {
          const output = msg.output || '';
          applyToolSummary(block.summary, tool, block.lastInput || msg.input || '', 'done');
          if (tool === 'project_file' && finalizeProjectFileEnd(block, tool, block.lastInput || msg.input, output)) {
            thread.scrollTop = thread.scrollHeight;
          } else {
            const current = block.contentPre.textContent || '';
            block.contentPre.textContent = current
              ? `${current}\n\n--- result ---\n${output}`
              : output;
          }
        }
        break;
      }
      case 'confirmRequest':
        addConfirmBubble(msg.id, msg.message);
        break;
      case 'todoBoard':
        renderTodoBoard({ type: 'todoBoard', runId: msg.runId, items: msg.items || [] });
        break;
      case 'todoBoardSync':
        syncTodoBoard(msg.runId, msg.items || []);
        break;
      case 'processRunStart': {
        ensureProcessBlock(msg.runId, msg.command || '', msg.cwd || '.');
        break;
      }
      case 'processRunOutput': {
        const block = ensureProcessBlock(msg.runId, '', '.');
        block.output.textContent += msg.text || '';
        thread.scrollTop = thread.scrollHeight;
        break;
      }
      case 'processRunEnd': {
        const block = ensureProcessBlock(msg.runId, '', '.');
        const code = Number.isFinite(msg.exitCode) ? String(msg.exitCode) : 'null';
        const sig = msg.signal ? `, signal=${msg.signal}` : '';
        block.summary.textContent = `Process finished: exit=${code}${sig}`;
        if (block.stopBtn) {
          block.stopBtn.disabled = true;
          block.stopBtn.textContent = 'Stopped';
        }
        break;
      }
      default:
        break;
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
