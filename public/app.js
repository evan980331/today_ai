// Today AI — Local IDE frontend (public/app.js)
// 連接真實後端 API：工作區、檔案系統、Git、指令、測試、Agent 對話。
// 所有 API 呼叫攜帶 cookie session；未登入時導向登入畫面。

const API = 'http://127.0.0.1:3001';
let monaco = null;
let editor = null;
let currentFile = null; // { path, content, workspaceId, sessionId, dirty }
const openTabs = []; // [{ path, label }]
let activeTabPath = null;
let workspaceId = null;
let workspaceSessionId = null;
let workspaceRoot = null;
let terminalHistory = [];

// ---------- DOM 元素 ----------
const els = {
    loginOverlay: document.getElementById('login-overlay'),
    appShell: document.getElementById('app-shell'),
    loginUsername: document.getElementById('login-username'),
    loginPassword: document.getElementById('login-password'),
    loginError: document.getElementById('login-error'),
    workspaceName: document.getElementById('workspace-name'),
    workspaceBtn: document.getElementById('workspace-btn'),
    workspaceDisplay: document.getElementById('workspace-display'),
    workspacePath: document.getElementById('workspace-path'),
    workspaceDropdown: document.getElementById('workspace-dropdown'),
    workspaceListEl: document.getElementById('workspace-list'),
    fileTreeContainer: document.getElementById('file-tree-container'),
    tabList: document.getElementById('tab-list'),
    editorEmpty: document.getElementById('editor-empty'),
    editorMount: document.getElementById('editor-mount'),
    editorStatus: document.getElementById('editor-status'),
    statusSaved: document.getElementById('status-saved'),
    statusMode: document.getElementById('status-mode'),
    sidebar: document.getElementById('sidebar'),
    sidebarOverlay: document.getElementById('sidebar-overlay'),
    bottomPanel: document.getElementById('bottom-panel'),
    terminalOutput: document.getElementById('terminal-output'),
    terminalInput: document.getElementById('terminal-input'),
    gitChanges: document.getElementById('git-changes'),
    gitBranchDisplay: document.getElementById('git-branch-display'),
    testsOutput: document.getElementById('tests-output'),
    agentOutput: document.getElementById('agent-output'),
    chatMessages: document.getElementById('chat-messages'),
    chatInput: document.getElementById('chat-input'),
    newFileBtn: document.getElementById('newFileBtn'),
    newTabBtn: document.getElementById('newTabBtn'),
    togglePanelBtn: document.getElementById('togglePanelBtn'),
    toggleSidebarBtn: document.getElementById('toggleSidebarBtn')
};

// ---------- 工具函數 ----------
function apiHeaders(extra = {}) {
    return { 'Content-Type': 'application/json', ...extra };
}

async function api(path, opts = {}) {
    const res = await fetch(API + path, {
        ...opts,
        headers: { ...apiHeaders(), ...(opts.headers || {}) },
        credentials: 'include'
    });
    return res;
}

async function apiJson(path, opts = {}) {
    const res = await api(path, opts);
    let data;
    try { data = await res.json(); } catch { data = {}; }
    if (!res.ok) {
        const err = new Error(data.error || `HTTP ${res.status}`);
        err.status = res.status;
        err.data = data;
        throw err;
    }
    return data;
}

function esc(text) {
    return String(text == null ? '' : text)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ---------- 認證 ----------
async function checkAuth() {
    try {
        const data = await apiJson('/api/auth/me');
        if (data.authenticated) {
            els.loginOverlay.classList.add('hidden');
            els.appShell.classList.remove('hidden');
            initDate();
            loadWorkspaceList();
            return true;
        }
    } catch {}
    els.loginOverlay.classList.remove('hidden');
    els.appShell.classList.add('hidden');
    return false;
}

async function doLogin() {
    const u = els.loginUsername.value.trim();
    const p = els.loginPassword.value || '';
    if (!u || !p) { els.loginError.textContent = '請輸入帳號與密碼'; els.loginError.classList.remove('hidden'); return; }
    try {
        await apiJson('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: u, password: p }) });
        els.loginPassword.value = '';
        await checkAuth();
    } catch (e) {
        els.loginError.textContent = e.status === 429 ? '登入過於頻繁，請稍後再試' : '帳號或密碼錯誤';
        els.loginError.classList.remove('hidden');
    }
}

async function doLogout() {
    try { await apiJson('/api/auth/logout', { method: 'POST' }); } catch {}
    els.loginOverlay.classList.remove('hidden');
    els.appShell.classList.add('hidden');
    els.loginUsername.value = '';
    els.loginPassword.value = '';
}

// ---------- 日期 ----------
function initDate() {
    const d = new Date();
    if (els.currentDate) els.currentDate.textContent = d.toLocaleDateString('zh-TW', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
}

// ---------- 工作區 ----------
async function loadWorkspaceList() {
    try {
        const data = await apiJson('/api/workspaces');
        renderWorkspaceList(data.workspaces || []);
        // Restore last selected workspace from localStorage, or use the first one
        const saved = localStorage.getItem('todayai_active_workspace');
        if (saved) {
            const ws = data.workspaces.find((w) => w.workspaceId === saved);
            if (ws) {
                setWorkspace(ws.workspaceId, ws.sessionId, ws.rootPath);
                refreshFileTree();
                return;
            }
        }
        if (data.workspaces && data.workspaces.length > 0) {
            setWorkspace(data.workspaces[0].workspaceId, data.workspaces[0].sessionId, data.workspaces[0].rootPath);
            refreshFileTree();
        }
    } catch {
        // No workspaces yet — that's fine, user can create one
    }
}

function renderWorkspaceList(workspaces) {
    if (!els.workspaceListEl) return;
    els.workspaceListEl.innerHTML = '';
    if (workspaces.length === 0) {
        els.workspaceListEl.innerHTML = '<div class="px-2 py-1 text-xs text-slate-500">無工作區</div>';
        return;
    }
    for (const ws of workspaces) {
        const item = document.createElement('div');
        const wsId = ws.workspaceId || ws.spaceId || '';
        item.className = `px-2 py-1.5 text-xs cursor-pointer hover:bg-slate-700 rounded ${workspaceId === wsId ? 'bg-indigo-900/30 text-indigo-300 font-medium' : 'text-slate-300'}`;
        item.onclick = () => switchWorkspace(wsId, ws.sessionId, null);
        const shortId = wsId.slice(-8);
        item.innerHTML = `<div class="truncate">${esc(shortId)}</div>`;
const nameDiv = document.createElement('div');
nameDiv.className = 'text-[10px] text-slate-500 truncate';
nameDiv.textContent = ws.name || ws.rootPath || '-';
item.appendChild(nameDiv);
        els.workspaceListEl.appendChild(item);
    }
    if (els.workspaceDisplay) els.workspaceDisplay.textContent = workspaceId ? workspaceId.slice(-8) : '選擇工作區';
}

function toggleWorkspaceDropdown() {
    if (els.workspaceDropdown) els.workspaceDropdown.classList.toggle('hidden');
}

async function switchWorkspace(id, sessionId, rootPath) {
    setWorkspace(id, sessionId, rootPath);
    localStorage.setItem('todayai_active_workspace', id);
    if (els.workspaceDropdown) els.workspaceDropdown.classList.add('hidden');
    // Close all tabs and clear editor
    for (const t of openTabs) {}
    openTabs.length = 0;
    activeTabPath = null;
    currentFile = null;
    renderTabs();
    els.editorEmpty.classList.remove('hidden');
    els.editorMount.classList.add('hidden');
    if (els.statusSaved) els.statusSaved.textContent = '-';
    refreshFileTree();
}

async function createWorkspace() {
    const name = prompt('輸入工作區名稱（用於建立獨立工作目錄）：');
    if (!name) return;
    try {
        const ws = await apiJson('/api/workspaces', {
            method: 'POST',
            body: JSON.stringify({ sessionId: workspaceSessionId || 'default', repository: null })
        });
        setWorkspace(ws.workspaceId, ws.sessionId, ws.rootPath);
        localStorage.setItem('todayai_active_workspace', ws.workspaceId);
        await loadWorkspaceList();
        refreshFileTree();
    } catch (e) {
        alert('建立工作區失敗：' + e.message);
    }
}

function setWorkspace(id, sessionId, rootPath) {
    workspaceId = id;
    workspaceSessionId = sessionId;
    workspaceRoot = rootPath;
    if (els.workspaceDisplay) els.workspaceDisplay.textContent = id ? id.slice(-8) : '選擇工作區';
    if (els.workspacePath) els.workspacePath.textContent = '工作區：' + (rootPath || '-');
    if (els.workspaceName) els.workspaceName.textContent = '工作區 ' + (id ? id.slice(-8) : '-');
    renderWorkspaceList([]); // will be refreshed by loadWorkspaceList or switchWorkspace
}

// ---------- 檔案樹 ----------
async function refreshFileTree() {
    if (!workspaceId) {
        els.fileTreeContainer.innerHTML = '<div class="text-xs text-slate-500 px-2 py-2 text-center">未選擇工作區</div>';
        return;
    }
    els.fileTreeContainer.innerHTML = '<div class="text-xs text-slate-500 px-2 py-2 text-center">載入檔案樹…</div>';
    try {
        const data = await apiJson(`/api/filesystem/list?workspaceId=${encodeURIComponent(workspaceId)}&path=.`);
        renderFileTree(data.entries || [], data.path || '.');
    } catch (e) {
        els.fileTreeContainer.innerHTML = `<div class="text-xs text-red-400 px-2 py-2 text-center">載入失敗：${esc(e.message)}</div>`;
    }
}

function renderFileTree(entries, basePath) {
    els.fileTreeContainer.innerHTML = '';
    if (!entries || entries.length === 0) {
        els.fileTreeContainer.innerHTML = '<div class="text-xs text-slate-500 px-2 py-2 text-center">空目錄</div>';
        return;
    }
    const ul = document.createElement('ul');
    ul.className = 'space-y-0.5';
    for (const e of entries) {
        const li = document.createElement('li');
        li.className = 'tree-item flex items-center gap-1 px-2 py-1.5 rounded text-xs group';
        const icon = document.createElement('span');
        icon.className = e.type === 'directory' ? 'text-slate-400' : 'text-slate-500';
        icon.innerHTML = e.type === 'directory' ? '<i data-lucide="folder" class="w-3 h-3"></i>' : '<i data-lucide="file" class="w-3 h-3"></i>';
        const name = document.createElement('span');
        name.textContent = e.name;
        name.className = e.type === 'directory' ? 'text-slate-300' : 'text-slate-300 hover:text-white';
        li.appendChild(icon);
        li.appendChild(name);
        if (e.type === 'directory') {
            li.onclick = () => {
                const isOpen = li.dataset.open === 'true';
                li.dataset.open = isOpen ? 'false' : 'true';
                loadDirectory(`${basePath}/${e.name}`, li);
            };
        } else {
            li.onclick = () => openFile(e.name, basePath);
        }
        ul.appendChild(li);
    }
    els.fileTreeContainer.appendChild(ul);
}

async function loadDirectory(dirPath, parentLi) {
    try {
        const data = await apiJson(`/api/filesystem/list?workspaceId=${encodeURIComponent(workspaceId)}&path=${encodeURIComponent(dirPath)}`);
        // Remove existing children if any
        const existing = parentLi.querySelector('ul');
        if (existing) existing.remove();
        if (!data.entries || data.entries.length === 0) return;
        const ul = document.createElement('ul');
        ul.className = 'ml-4 space-y-0.5 border-l border-slate-800 pl-3';
        for (const e of data.entries) {
            const li = document.createElement('li');
            li.className = 'tree-item flex items-center gap-1 px-2 py-1.5 rounded text-xs group';
            const icon = document.createElement('span');
            icon.className = e.type === 'directory' ? 'text-slate-400' : 'text-slate-500';
            icon.innerHTML = e.type === 'directory' ? '<i data-lucide="folder" class="w-3 h-3"></i>' : '<i data-lucide="file" class="w-3 h-3"></i>';
            const name = document.createElement('span');
            name.textContent = e.name;
            name.className = e.type === 'directory' ? 'text-slate-300' : 'text-slate-300 hover:text-white';
            li.appendChild(icon);
            li.appendChild(name);
            if (e.type === 'directory') {
                li.onclick = (ev) => {
                    ev.stopPropagation();
                    const isOpen = li.dataset.open === 'true';
                    li.dataset.open = isOpen ? 'false' : 'true';
                    if (!isOpen) loadDirectory(`${dirPath}/${e.name}`, li);
                };
            } else {
                li.onclick = (ev) => {
                    ev.stopPropagation();
                    openFile(e.name, dirPath);
                };
            }
            ul.appendChild(li);
        }
        parentLi.appendChild(ul);
    } catch (e) {
        console.error('loadDirectory failed', e);
    }
}

// ---------- 檔案操作 ----------
async function openFile(fileName, dirPath) {
    if (!workspaceId) { alert('請先建立或選擇工作區'); return; }
    const fullPath = dirPath === '.' ? fileName : `${dirPath}/${fileName}`;
    // Already open?
    if (openTabs.some(t => t.path === fullPath)) {
        activateTab(fullPath);
        return;
    }
    try {
        const data = await apiJson(`/api/filesystem/read?workspaceId=${encodeURIComponent(workspaceId)}&path=${encodeURIComponent(fullPath)}`);
        currentFile = { path: fullPath, content: data.content || '', workspaceId, sessionId: workspaceSessionId, dirty: false };
        addTab(fullPath, fileName);
        activateTab(fullPath);
        renderFileTree(await (await apiJson(`/api/filesystem/list?workspaceId=${encodeURIComponent(workspaceId)}&path=.`)).entries || [], '.');
    } catch (e) {
        alert('讀取檔案失敗：' + e.message);
    }
}

function addTab(path, label) {
    openTabs.push({ path, label });
    renderTabs();
}

function renderTabs() {
    els.tabList.innerHTML = '';
    for (const t of openTabs) {
        const btn = document.createElement('button');
        btn.className = `flex items-center gap-1 px-3 py-1.5 text-xs border-b-2 ${t.path === activeTabPath ? 'border-indigo-500 text-white bg-slate-800' : 'border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800'}`;
        btn.innerHTML = `<i data-lucide="file" class="w-3 h-3 mr-1"></i>${esc(t.label)}`;
        btn.onclick = () => activateTab(t.path);
        // Close button
        const close = document.createElement('button');
        close.className = 'ml-2 tab-close w-4 h-4 rounded flex items-center justify-center text-slate-500 hover:text-red-400 hover:bg-red-950/20';
        close.innerHTML = '<i data-lucide="x" class="w-2.5 h-2.5"></i>';
        close.onclick = (ev) => { ev.stopPropagation(); closeTab(t.path); };
        btn.appendChild(close);
        els.tabList.appendChild(btn);
    }
    try { if (window.lucide) lucide.createIcons(); } catch {}
}

function activateTab(path) {
    const tab = openTabs.find(t => t.path === path);
    if (!tab) return;
    activeTabPath = path;
    renderTabs();
    if (editor) {
        editor.dispose();
        editor = null;
    }
    els.editorEmpty.classList.add('hidden');
    els.editorMount.classList.remove('hidden');
    if (currentFile && currentFile.path === path) {
        loadFileIntoEditor(currentFile);
    } else {
        openFile(tab.label, path.includes('/') ? path.split('/').slice(0, -1).join('/') : '.');
    }
}

function closeTab(path) {
    const idx = openTabs.findIndex(t => t.path === path);
    if (idx === -1) return;
    openTabs.splice(idx, 1);
    if (activeTabPath === path) {
        activeTabPath = openTabs.length > 0 ? openTabs[Math.max(0, idx - 1)].path : null;
        if (editor) { editor.dispose(); editor = null; }
        els.editorEmpty.classList.remove('hidden');
        els.editorMount.classList.add('hidden');
        currentFile = null;
    }
    renderTabs();
    if (activeTabPath) activateTab(activeTabPath);
}

function loadFileIntoEditor(file) {
    if (!file) return;
    initMonaco(() => {
        const model = monaco.editor.createModel(file.content, getLanguageId(file.path));
        editor.setModel(model);
        editor.onDidChangeModelContent(() => {
            if (!file.dirty) {
                file.dirty = true;
                updateStatus();
                renderTabs();
            }
        });
        editor.layout();
        updateStatus();
    });
}

function getLanguageId(path) {
    const ext = path.split('.').pop().toLowerCase();
    const map = { js: 'javascript', ts: 'typescript', tsx: 'typescriptreact', jsx: 'javascriptreact', json: 'json', html: 'html', css: 'css', py: 'python', md: 'markdown', sh: 'shellscript', git: 'git', txt: 'plaintext' };
    return map[ext] || 'plaintext';
}

async function saveFile() {
    if (!currentFile || !editor) return;
    const content = editor.getValue();
    try {
        await apiJson(`/api/filesystem/write`, {
            method: 'POST',
            body: JSON.stringify({ workspaceId: currentFile.workspaceId, sessionId: currentFile.sessionId, path: currentFile.path, content })
        });
        currentFile.content = content;
        currentFile.dirty = false;
        updateStatus();
        renderTabs();
    } catch (e) {
        alert('儲存失敗：' + e.message);
    }
}

function updateStatus() {
    if (!els.statusSaved) return;
    els.statusSaved.textContent = (currentFile && currentFile.dirty) ? '未儲存' : '已儲存';
    els.statusSaved.className = (currentFile && currentFile.dirty) ? 'text-amber-400 animate-pulse' : 'text-emerald-400';
    if (els.statusMode && currentFile) {
        const ext = currentFile.path.split('.').pop().toLowerCase();
        els.statusMode.textContent = ext === 'js' ? 'JavaScript' : ext === 'ts' ? 'TypeScript' : ext === 'py' ? 'Python' : ext === 'json' ? 'JSON' : ext === 'md' ? 'Markdown' : '文字';
    }
}

// ---------- Monaco 編輯器 ----------
function initMonaco(cb) {
    if (monaco && editor) { cb(); return; }
    if (typeof monaco === 'object') { cb(); return; }
    // Load Monaco
    require.config({ paths: { 'vs': 'https://cdn.jsdelivr.net/npm/monaco-editor@0.50.0/min/vs' } });
    require(['vs/editor/editor.main'], () => {
        monaco = window.monaco;
        editor = monaco.editor.create(els.editorMount, {
            theme: 'vs-dark',
            language: 'plaintext',
            automaticLayout: true,
            fontSize: 14,
            lineNumbers: 'on',
            minimap: { enabled: true },
            wordWrap: 'on'
        });
        if (currentFile) loadFileIntoEditor(currentFile);
        cb();
    });
}

els.newTabBtn.onclick = () => { if (editor) initMonaco(() => {}); };
els.newFileBtn.onclick = async () => {
    if (!workspaceId) { alert('請先建立或選擇工作區'); return; }
    const name = prompt('新檔案名稱：');
    if (!name) return;
    try {
        await apiJson(`/api/filesystem/write`, {
            method: 'POST',
            body: JSON.stringify({ workspaceId, sessionId: workspaceSessionId, path: name, content: '' })
        });
        openFile(name, '.');
        refreshFileTree();
    } catch (e) { alert('建立檔案失敗：' + e.message); }
};

// ---------- 下方面板 ----------
function switchPanelTab(viewId, btnId) {
    // Hide all views
    for (const v of ['terminal','git','tests','agent','chat']) {
        document.getElementById('panel-' + v).classList.add('hidden');
    }
    // Reset tab buttons
    for (const b of ['tab-terminal','tab-git','tab-tests','tab-agent','tab-chat']) {
        const el = document.getElementById(b);
        el.className = 'panel-tab px-3 py-1 text-xs font-medium text-slate-400 hover:text-slate-200';
    }
    // Show selected
    document.getElementById('panel-' + viewId).classList.remove('hidden');
    document.getElementById(btnId).className = 'panel-tab active px-3 py-1 text-xs font-medium text-slate-200 border-b-2 border-indigo-500';
    els.bottomPanel.classList.remove('translate-y-full');
    if (viewId === 'git') refreshGit();
    if (viewId === 'tests') { /* tests render on demand */ }
    if (viewId === 'agent') loadAgentTasks();
}

els.togglePanelBtn.onclick = () => {
    els.bottomPanel.classList.toggle('translate-y-full');
    const icon = els.togglePanelBtn.querySelector('i');
    if (els.bottomPanel.classList.contains('translate-y-full')) icon.innerHTML = '<i data-lucide="chevron-down" class="w-4 h-4"></i>';
    else icon.innerHTML = '<i data-lucide="chevron-up" class="w-4 h-4"></i>';
    try { if (window.lucide) lucide.createIcons(); } catch {}
};

els.toggleSidebarBtn.onclick = toggleSidebar;
function toggleSidebar() {
    els.sidebar.classList.toggle('-translate-x-full');
    els.sidebar.classList.toggle('hidden');
    els.sidebarOverlay.classList.toggle('hidden');
}

// ---------- Terminal ----------
function terminalLog(msg) {
    const line = document.createElement('div');
    line.textContent = msg;
    els.terminalOutput.appendChild(line);
    els.terminalOutput.scrollTop = els.terminalOutput.scrollHeight;
}

async function runTerminalCommand(cmd) {
    if (!workspaceId) { terminalLog('錯誤：未選擇工作區'); return; }
    terminalLog(`$ ${cmd}`);
    const parts = cmd.split(/\s+/);
    const executable = parts[0];
    const args = parts.slice(1);
    try {
        const data = await apiJson('/api/command/execute', {
            method: 'POST',
            body: JSON.stringify({ workspaceId, sessionId: workspaceSessionId, executable, args, timeoutMs: 30000 })
        });
        if (data.stdout) terminalLog(data.stdout);
        if (data.stderr) terminalLog(data.stderr);
        terminalLog(`[exit ${data.exitCode}]`);
    } catch (e) {
        terminalLog('錯誤：' + e.message);
    }
}

els.terminalInput.onkeydown = async (e) => {
    if (e.key === 'Enter') {
        const cmd = els.terminalInput.value.trim();
        els.terminalInput.value = '';
        if (cmd) await runTerminalCommand(cmd);
    }
};

// ---------- Git ----------
async function refreshGit() {
    if (!workspaceId) return;
    try {
        const status = await apiJson(`/api/git/status?workspaceId=${encodeURIComponent(workspaceId)}`);
        if (els.gitBranchDisplay) els.gitBranchDisplay.textContent = status.branch || '-';
        const entries = status.entries || [];
        els.gitChanges.innerHTML = '';
        if (entries.length === 0) {
            els.gitChanges.innerHTML = '<div class="text-xs text-slate-500">無未提交變更</div>';
            return;
        }
        for (const e of entries) {
            const div = document.createElement('div');
            div.className = 'flex items-center gap-2 p-1.5 bg-slate-950 border border-slate-800 rounded text-xs';
            const statusBadge = document.createElement('span');
            statusBadge.className = 'px-1.5 py-0.5 rounded text-[10px] font-mono';
            statusBadge.textContent = e.worktreeStatus === 'M' ? '修改' : e.worktreeStatus === '?' ? '未追蹤' : e.worktreeStatus;
            statusBadge.className += e.worktreeStatus === 'M' ? ' bg-amber-900/50 text-amber-300' : ' bg-slate-800 text-slate-400';
            const path = document.createElement('span');
            path.textContent = e.path;
            path.className = 'flex-1 text-slate-300 font-mono truncate';
            div.appendChild(statusBadge);
            div.appendChild(path);
            els.gitChanges.appendChild(div);
        }
    } catch (e) {
        els.gitChanges.innerHTML = `<div class="text-xs text-red-400">Git 錯誤：${esc(e.message)}</div>`;
    }
}

async function gitDiff() {
    if (!workspaceId) return;
    try {
        const data = await apiJson(`/api/git/diff?workspaceId=${encodeURIComponent(workspaceId)}`);
        const diffText = data.diff || '(無 diff)';
        // Show diff in a modal-like alert or open in editor
        const modal = document.createElement('div');
        modal.className = 'fixed inset-0 bg-black/80 z-50 flex flex-col';
        modal.innerHTML = `
            <div class="flex-1 overflow-auto p-4 font-mono text-xs text-slate-300 whitespace-pre-wrap">${esc(diffText.slice(0, 5000))}</div>
            <div class="p-3 border-t border-slate-800 flex justify-end gap-2">
                <button onclick="this.closest('.fixed').remove()" class="bg-slate-800 hover:bg-slate-700 text-white px-4 py-2 rounded">關閉</button>
            </div>
        `;
        document.body.appendChild(modal);
    } catch (e) {
        alert('Diff 錯誤：' + e.message);
    }
}

// ---------- 測試 ----------
async function runTests() {
    if (!workspaceId) { alert('請先選擇工作區'); return; }
    els.testsOutput.innerHTML = '<div class="text-xs text-slate-400">執行測試中…</div>';
    try {
        const data = await apiJson('/api/test/run', {
            method: 'POST',
            body: JSON.stringify({ workspaceId, sessionId: workspaceSessionId, timeoutMs: 120000 })
        });
        let html = '';
        html += `<div class="text-xs font-mono mb-2">指令：${esc(data.command ? data.command.executable + ' ' + data.command.args.join(' ') : '(無)')}</div>`;
        html += `<div class="text-xs font-mono mb-1">退出碼：${data.exitCode === null ? 'N/A' : data.exitCode}</div>`;
        html += `<div class="text-xs font-mono mb-1">耗時：${data.durationMs} ms</div>`;
        html += `<div class="text-xs font-mono ${data.ok ? 'text-emerald-400' : 'text-red-400'}">${data.ok ? '✓ 測試通過' : '✗ 測試失敗'}</div>`;
        if (data.stdout) html += `<div class="mt-2 text-xs text-slate-300 whitespace-pre-wrap">${esc(data.stdout.slice(0, 3000))}</div>`;
        if (data.stderr) html += `<div class="mt-2 text-xs text-red-400 whitespace-pre-wrap">${esc(data.stderr.slice(0, 3000))}</div>`;
        els.testsOutput.innerHTML = html;
    } catch (e) {
        els.testsOutput.innerHTML = `<div class="text-xs text-red-400">測試錯誤：${esc(e.message)}</div>`;
    }
}

// ---------- Agent 任務面板 ----------
async function loadAgentTasks() {
    if (!workspaceId) {
        els.agentOutput.innerHTML = '<div class="text-xs text-slate-500">請先選擇工作區</div>';
        return;
    }
    try {
        const data = await apiJson('/api/tasks', { headers: {} });
        const tasks = data.tasks || [];
        renderAgentTasks(tasks);
    } catch (e) {
        els.agentOutput.innerHTML = `<div class="text-xs text-red-400">載入任務失敗：${esc(e.message)}</div>`;
    }
}

async function loadAgentCheckpoints() {
    if (!workspaceId) return;
    try {
        const data = await apiJson('/api/checkpoints', { headers: {} });
        const cps = data.checkpoints || [];
        renderAgentCheckpoints(cps.filter((c) => c.workspaceId === workspaceId));
    } catch {
        // Checkpoints list may be empty endpoint; not fatal
    }
}

function renderAgentTasks(tasks) {
    if (!tasks || tasks.length === 0) {
        els.agentOutput.innerHTML = '<div class="text-xs text-slate-500">無 Agent 任務</div>';
        return;
    }
    let html = '';
    for (const t of tasks) {
        const statusClass = t.status === 'completed' ? 'text-emerald-400' : t.status === 'failed' ? 'text-red-400' : t.status === 'running' ? 'text-indigo-400 animate-pulse' : t.status === 'cancelled' ? 'text-slate-400' : 'text-slate-500';
        const canCancel = t.status === 'running' || t.status === 'pending';
        const canResume = t.status === 'waiting_approval' || t.status === 'paused';
        html += `
            <div class="p-2 bg-slate-950 border border-slate-800 rounded mb-2 task-card">
                <div class="flex justify-between mb-1">
                    <span class="text-xs font-mono text-slate-300 truncate" title="${esc(String(t.id || '').slice(0,8))}">${esc(String(t.id || '').slice(0,8))}</span>
                    <span class="text-[10px] ${statusClass}">${esc(t.status || 'unknown')}</span>
                </div>
                <div class="text-xs text-slate-300 truncate mb-1">${esc(t.goal || t.title || '(無描述)')}</div>
                <div class="text-[10px] text-slate-500 flex gap-2 mb-1">
                    <span>工作區：${esc(String(t.workspaceId || '-')).slice(-8)}</span>
                    <span>建立於：${new Date(t.createdAt || 0).toLocaleString()}</span>
                </div>
                ${t.checkpointId ? `
                <div class="flex gap-1">
                    <button onclick="resumeCheckpoint('${esc(String(t.checkpointId))}')" class="flex-1 bg-slate-800 hover:bg-slate-700 text-xs text-slate-300 py-1.5 rounded ${canResume ? '' : 'opacity-50 cursor-not-allowed'}" ${!canResume ? 'disabled' : ''}>恢復</button>
                    <button onclick="cancelCheckpoint('${esc(String(t.checkpointId))}')" class="flex-1 bg-slate-700 hover:bg-slate-600 text-xs text-slate-300 py-1.5 rounded ${canCancel ? '' : 'opacity-50 cursor-not-allowed'}" ${!canCancel ? 'disabled' : ''}>取消</button>
                </div>
                ` : ''}
            </div>
        `;
    }
    els.agentOutput.innerHTML = html + '<div class="mt-2 text-[10px] text-slate-500">提案審核請查看對話區的提案卡片</div>';
}

function renderAgentCheckpoints(cps) {
    // Checkpoints are shown inline with tasks via checkpointId
}

async function resumeCheckpoint(checkpointId) {
    if (!workspaceId) return;
    try {
        const res = await fetch(API + `/api/checkpoints/${encodeURIComponent(checkpointId)}/resume`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ approval: 'approved', sessionId: workspaceSessionId })
        });
        if (res.ok) {
            loadAgentTasks();
        } else {
            const data = await res.json().catch(() => ({}));
            alert('恢復失敗：' + (data.error || '未知錯誤'));
        }
    } catch (e) {
        alert('恢復失敗：' + e.message);
    }
}

async function cancelCheckpoint(checkpointId) {
    if (!workspaceId) return;
    try {
        const res = await fetch(API + `/api/checkpoints/${encodeURIComponent(checkpointId)}/cancel`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include'
        });
        if (res.ok) {
            loadAgentTasks();
        } else {
            const data = await res.json().catch(() => ({}));
            alert('取消失敗：' + (data.error || '未知錯誤'));
        }
    } catch (e) {
        alert('取消失敗：' + e.message);
    }
}

// ---------- Agent 對話（SSE） ----------
let chatController = null;
let activeExecution = null;

// ---------- 語音輸入（P9）：音訊只送到本機 Core，不寫入 localStorage ----------
let voiceRecorder = null;
let voiceChunks = [];

function voiceButton(label) {
    const btn = document.getElementById('voice-btn');
    if (btn) btn.textContent = label;
}

async function toggleVoiceDictation() {
    if (voiceRecorder) { voiceRecorder.stop(); return; }
    if (!navigator.mediaDevices || typeof MediaRecorder === 'undefined') {
        appendChat('system', '此瀏覽器不支援錄音。');
        return;
    }
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
    catch { appendChat('system', '無法取得麥克風權限。'); return; }
    voiceChunks = [];
    voiceRecorder = new MediaRecorder(stream, { mimeType: 'audio/webm' });
    voiceRecorder.ondataavailable = (event) => { if (event.data && event.data.size) voiceChunks.push(event.data); };
    voiceRecorder.onstop = async () => {
        const blob = new Blob(voiceChunks, { type: 'audio/webm' });
        voiceChunks = [];
        voiceRecorder = null;
        stream.getTracks().forEach((track) => track.stop());
        voiceButton('🎙');
        if (!blob.size || blob.size > 25 * 1024 * 1024) { appendChat('system', '錄音為空或超過 25MB。'); return; }
        voiceButton('…');
        try {
            const res = await fetch(API + '/api/voice/transcribe', {
                method: 'POST',
                credentials: 'include',
                headers: { 'Content-Type': 'audio/webm', 'X-Comet-Source': 'web', 'X-Comet-Mode': 'dictate' },
                body: blob
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || '語音辨識失敗');
            els.chatInput.value = `${els.chatInput.value || ''}${els.chatInput.value ? ' ' : ''}${data.transcript || ''}`;
            els.chatInput.focus();
        } catch (err) {
            appendChat('system', `語音辨識失敗：${err.message}`);
        } finally {
            voiceButton('🎙');
        }
    };
    voiceRecorder.start();
    voiceButton('■');
}

async function sendChat() {
    const text = els.chatInput.value.trim();
    if (!text) return;
    // Single-flight: if an execution is already running, show a busy message and return.
    if (activeExecution) {
        const space = spaces.get(activeExecution.spaceId);
        const spaceName = space ? space.name : activeExecution.spaceId;
        appendChat('system', `目前 ${spaceName} 正在執行，請等待完成或停止目前任務。`);
        return;
    }
    const chatSpaceId = activeSpaceId;
    const chatSessionId = getSpaceSession(chatSpaceId);
    els.chatInput.value = '';
    appendChat('user', text, false, chatSpaceId);
    if (chatController) chatController.abort();
    chatController = new AbortController();
    const exec = {
        executionId: 'ex_' + Date.now().toString(36),
        spaceId: chatSpaceId,
        conversationId: activeConversationId,
        status: 'running'
    };
    activeExecution = exec;
    try {
        const res = await fetch(API + '/api/chat/stream', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            signal: chatController.signal,
            body: JSON.stringify({ prompt: text, sessionId: workspaceSessionId })
        });
        if (res.status === 401) { appendChat('system', '未授權，請重新登入'); return; }
        if (!res.ok || !res.body) { appendChat('ai', '錯誤：伺服器回應異常'); return; }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        let bubble = null;
        let fullText = '';
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            const parts = buf.split('\n\n');
            buf = parts.pop();
            for (const part of parts) {
                let ev = 'message', data = '';
                for (const line of part.split('\n')) {
                    if (line.startsWith('event:')) ev = line.slice(6).trim();
                    else if (line.startsWith('data:')) data += line.slice(5).trim();
                }
                if (!data) continue;
                let obj;
                try { obj = JSON.parse(data); } catch { continue; }
                if (ev === 'text.delta' && obj.content) {
                    if (!bubble) { bubble = appendChat('ai', '', true, chatSpaceId); fullText = ''; }
                    fullText += obj.content;
                    bubble.textContent = fullText;
                } else if (ev === 'error') {
                    if (!bubble) bubble = appendChat('ai', '', true, chatSpaceId);
                    bubble.textContent = '錯誤：' + (obj.message || '未知錯誤');
                } else if (ev === 'done' || ev === 'message.completed') {
                    if (bubble) { renderMarkdownInto(bubble, fullText); bubble = null; fullText = ''; }
                } else if (ev === 'approval_required') {
                    // SSE-based proposal card creation (stream + safety behavior).
                    renderProposalCard(obj);
                    // Always fetch full proposal details to render per-file diffs.
                    fetch(API + `/api/change-proposals/${encodeURIComponent(obj.proposalId)}`, {
                        credentials: 'include'
                    }).then(async (r) => {
                        if (r.ok) {
                            const data = await r.json().catch(() => ({}));
                            renderProposalCard(data);
                        }
                    }).catch(() => {});
                } else if (ev === 'changes_applied' || ev === 'proposal_applied' || ev === 'proposal_rejected' || ev === 'proposal_stale') {
                    window.updateProposalCard({ type: ev, proposalId: obj && obj.proposalId });
                } else if (typeof ev === 'string' && ev.startsWith('checkpoint_')) {
                    // Checkpoint events become activity notes.
                    const note = document.createElement('div');
                    note.className = 'text-xs text-slate-500 mb-1';
                    note.textContent = `檢查點：${ev}`;
                    if (els.chatMessages) els.chatMessages.appendChild(note);
                }
            }
        }
    } catch (e) {
        if (e.name === 'AbortError') { appendChat('system', '已終止', false, chatSpaceId); return; }
        appendChat('ai', '連線失敗：' + e.message, false, chatSpaceId);
    } finally {
        chatController = null;
        if (activeExecution && activeExecution.executionId === exec.executionId) activeExecution = null;
    }
}

function stopChat() {
    if (chatController) chatController.abort();
}

function appendChat(role, content, streaming = false, spaceId = null) {
    const wrapper = document.createElement('div');
    wrapper.className = role === 'user' ? 'justify-end flex' : 'flex justify-start';
    const div = document.createElement('div');
    div.className = role === 'user'
        ? 'bg-indigo-600 text-white rounded-2xl rounded-tr-none px-3 py-2 text-sm max-w-[28rem] shadow-md whitespace-pre-wrap break-words'
        : 'bg-slate-900 border border-slate-800 text-slate-200 rounded-2xl rounded-tl-none px-3 py-2 text-sm max-w-[36rem] shadow-md whitespace-pre-wrap break-words';
    div.textContent = content;
    wrapper.appendChild(div);
    els.chatMessages.appendChild(wrapper);
    els.chatMessages.scrollTop = els.chatMessages.scrollHeight;

    // Store message in conversation for space isolation.
    const cpSpaceId = spaceId || activeSpaceId;
    const conv = cpSpaceId ? ensureConversation(cpSpaceId) : null;
    if (conv) {
        if (!Array.isArray(conv.messages)) conv.messages = [];
        conv.messages.push(content);
    }

    return div;
}

// =====================================================================
// Safe Markdown renderer (no innerHTML — all DOM via createElement +
// textContent, so model/user text never executes as HTML).
// =====================================================================

function escapeHtml(text) {
    return String(text == null ? '' : text)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function mdText(str) {
    if (typeof document.createTextNode === 'function') {
        try { return document.createTextNode(str); } catch {}
    }
    const s = document.createElement('span');
    s.textContent = str;
    return s;
}

function mdEl(tag, cls, parent) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (parent) parent.appendChild(el);
    return el;
}

function isSafeMarkdownUrl(url) {
    if (typeof url !== 'string') return false;
    const u = url.trim();
    return /^(https?:\/\/|mailto:)/i.test(u);
}

function renderInlineInto(parent, str) {
    const src = String(str == null ? '' : str);
    const parts = src.split('\n');
    for (let li = 0; li < parts.length; li++) {
        if (li > 0) parent.appendChild(document.createElement('br'));
        renderInlineTokens(parent, parts[li]);
    }
}

function renderInlineTokens(parent, str) {
    const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[[^\]\n]+\]\([^)\s]+(?:\s+"[^"]*")?\))/g;
    let last = 0;
    let m;
    while ((m = re.exec(str)) !== null) {
        if (m.index > last) parent.appendChild(mdText(str.slice(last, m.index)));
        const tok = m[0];
        if (tok.charAt(0) === '`') {
            const code = mdEl('code', 'bg-slate-950 border border-slate-800 rounded px-1 font-mono text-[12px]', parent);
            code.textContent = tok.slice(1, -1);
        } else if (tok.charAt(0) === '*' && tok.charAt(1) === '*') {
            const b = mdEl('strong', '', parent);
            renderInlinePlain(b, tok.slice(2, -2));
        } else if (tok.charAt(0) === '*') {
            const em = mdEl('em', '', parent);
            renderInlinePlain(em, tok.slice(1, -1));
        } else {
            appendMarkdownLink(parent, tok);
        }
        last = m.index + tok.length;
    }
    if (last < str.length) parent.appendChild(mdText(str.slice(last)));
}

function renderInlinePlain(parent, str) {
    const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*)/g;
    let last = 0;
    let m;
    while ((m = re.exec(str)) !== null) {
        if (m.index > last) parent.appendChild(mdText(str.slice(last, m.index)));
        const tok = m[0];
        if (tok.charAt(0) === '`') {
            const code = mdEl('code', 'bg-slate-950 border border-slate-800 rounded px-1 font-mono text-[12px]', parent);
            code.textContent = tok.slice(1, -1);
        } else if (tok.charAt(0) === '*' && tok.charAt(1) === '*') {
            const b = mdEl('strong', '', parent);
            b.textContent = tok.slice(2, -2);
        } else {
            const em = mdEl('em', '', parent);
            em.textContent = tok.slice(1, -1);
        }
        last = m.index + tok.length;
    }
    if (last < str.length) parent.appendChild(mdText(str.slice(last)));
}

function appendMarkdownLink(parent, tok) {
    const m = tok.match(/^\[([^\]\n]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)$/);
    if (!m || !isSafeMarkdownUrl(m[2])) {
        parent.appendChild(mdText(tok));
        return;
    }
    const a = document.createElement('a');
    a.className = 'text-indigo-300 underline break-words';
    try {
        a.href = m[2].trim();
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
    } catch {}
    renderInlinePlain(a, m[1]);
    parent.appendChild(a);
}

function mdHeadingCls(level) {
    if (level === 1) return 'text-lg font-bold text-slate-100 mt-1 mb-1';
    if (level === 2) return 'text-base font-bold text-slate-100 mt-1 mb-1';
    return 'text-sm font-bold text-slate-100 mt-1 mb-1';
}

function buildCodeBlock(code, lang) {
    const wrap = document.createElement('div');
    wrap.className = 'my-2 min-w-0';
    const bar = document.createElement('div');
    bar.className = 'flex items-center justify-between bg-slate-950 border border-slate-800 border-b-0 rounded-t-lg px-2 py-1';
    const langEl = document.createElement('span');
    langEl.className = 'text-[11px] text-slate-500 font-mono';
    langEl.textContent = (lang || '').trim() || 'code';
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'text-[11px] text-slate-300 bg-slate-800 hover:bg-slate-700 rounded px-3 min-h-[44px]';
    copyBtn.textContent = '複製';
    copyBtn.addEventListener('click', () => {
        try {
            const clip = (typeof navigator !== 'undefined' && navigator.clipboard) ? navigator.clipboard : null;
            if (clip && typeof clip.writeText === 'function') {
                const done = clip.writeText(code);
                if (done && typeof done.catch === 'function') done.catch(() => {});
            }
        } catch {}
    });
    bar.appendChild(langEl);
    bar.appendChild(copyBtn);
    wrap.appendChild(bar);
    const pre = document.createElement('pre');
    pre.className = 'bg-slate-950 border border-slate-800 rounded-b-lg p-2 overflow-x-auto max-w-full font-mono text-[12px] leading-relaxed';
    pre.style.whiteSpace = 'pre';
    const codeEl = document.createElement('code');
    codeEl.textContent = code;
    pre.appendChild(codeEl);
    wrap.appendChild(pre);
    return wrap;
}

function isMdBlockStart(line, nextLine) {
    if (/^```\w*\s*$/.test(line)) return true;
    if (/^#{1,3}\s+/.test(line)) return true;
    if (/^>\s?/.test(line)) return true;
    if (/^([-*+])\s+/.test(line)) return true;
    if (/^\d+[.)]\s+/.test(line)) return true;
    if (line.includes('|') && typeof nextLine === 'string' && /-/.test(nextLine) && /^\s*\|?[\s:|-]+\|?[\s:|-]*$/.test(nextLine)) return true;
    return false;
}

function buildMdTable(headerLine, bodyLines) {
    const splitRow = (l) => {
        let t = l.trim();
        if (t.charAt(0) === '|') t = t.slice(1);
        if (t.charAt(t.length - 1) === '|') t = t.slice(0, -1);
        return t.split('|').map((c) => c.trim());
    };
    const wrap = document.createElement('div');
    wrap.className = 'overflow-x-auto max-w-full my-2';
    const table = document.createElement('table');
    table.className = 'text-xs border-collapse min-w-full';
    const thead = document.createElement('thead');
    const hr = document.createElement('tr');
    for (const cell of splitRow(headerLine)) {
        const th = document.createElement('th');
        th.className = 'border border-slate-700 bg-slate-800 px-2 py-1 text-left font-semibold whitespace-nowrap';
        th.textContent = cell;
        hr.appendChild(th);
    }
    thead.appendChild(hr);
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    for (const bl of bodyLines) {
        const tr = document.createElement('tr');
        for (const cell of splitRow(bl)) {
            const td = document.createElement('td');
            td.className = 'border border-slate-800 px-2 py-1 whitespace-nowrap';
            td.textContent = cell;
            tr.appendChild(td);
        }
        tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    return wrap;
}

function renderMarkdown(text) {
    const nodes = [];
    const lines = String(text == null ? '' : text).split('\n');
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        if (/^\s*$/.test(line)) { i++; continue; }
        let m;
        if ((m = line.match(/^```(\w*)\s*$/))) {
            const buf = [];
            i++;
            while (i < lines.length && !/^```\s*$/.test(lines[i])) { buf.push(lines[i]); i++; }
            i++;
            nodes.push(buildCodeBlock(buf.join('\n'), m[1]));
            continue;
        }
        if ((m = line.match(/^(#{1,3})\s+(.*)$/))) {
            const h = document.createElement('h' + m[1].length);
            h.className = mdHeadingCls(m[1].length);
            renderInlineInto(h, m[2]);
            nodes.push(h);
            i++;
            continue;
        }
        if (/^>\s?/.test(line)) {
            const buf = [];
            while (i < lines.length && /^>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^>\s?/, '')); i++; }
            const q = document.createElement('blockquote');
            q.className = 'border-l-2 border-slate-600 pl-2 text-slate-300 my-1';
            renderInlineInto(q, buf.join('\n'));
            nodes.push(q);
            continue;
        }
        if (/^([-*+])\s+/.test(line)) {
            const ul = document.createElement('ul');
            ul.className = 'list-disc pl-5 my-1 space-y-0.5';
            while (i < lines.length) {
                const lm = lines[i].match(/^([-*+])\s+(.*)$/);
                if (!lm) break;
                const li = document.createElement('li');
                renderInlineInto(li, lm[2]);
                ul.appendChild(li);
                i++;
            }
            nodes.push(ul);
            continue;
        }
        if ((m = line.match(/^(\d+)[.)]\s+(.*)$/))) {
            const ol = document.createElement('ol');
            ol.className = 'list-decimal pl-5 my-1 space-y-0.5';
            while (i < lines.length) {
                const lm = lines[i].match(/^\d+[.)]\s+(.*)$/);
                if (!lm) break;
                const li = document.createElement('li');
                renderInlineInto(li, lm[1]);
                ol.appendChild(li);
                i++;
            }
            nodes.push(ol);
            continue;
        }
        if (line.includes('|') && i + 1 < lines.length && /-/.test(lines[i + 1]) && /^\s*\|?[\s:|-]+\|?[\s:|-]*$/.test(lines[i + 1])) {
            const body = [];
            i += 2;
            while (i < lines.length && lines[i].includes('|') && !/^\s*$/.test(lines[i])) { body.push(lines[i]); i++; }
            nodes.push(buildMdTable(line, body));
            continue;
        }
        const buf = [line];
        i++;
        while (i < lines.length && !/^\s*$/.test(lines[i]) && !isMdBlockStart(lines[i], lines[i + 1])) { buf.push(lines[i]); i++; }
        const p = document.createElement('p');
        p.className = 'my-1';
        renderInlineInto(p, buf.join('\n'));
        nodes.push(p);
    }
    return nodes;
}

function renderMarkdownInto(container, text) {
    const nodes = renderMarkdown(text);
    try { container.textContent = ''; } catch {}
    try {
        if (typeof container.replaceChildren === 'function') { container.replaceChildren(...nodes); return; }
    } catch {}
    try {
        while (container.firstChild) {
            try { container.removeChild(container.firstChild); } catch { break; }
        }
    } catch {}
    for (const nd of nodes) {
        try { container.appendChild(nd); } catch {}
    }
}

els.chatInput.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); } };

// ---------- 初始化 ----------
window.addEventListener('DOMContentLoaded', async () => {
    // Login shortcuts
    [els.loginUsername, els.loginPassword].forEach(el => {
        el.addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });
    });
    await checkAuth();
});

// Expose globally for inline HTML handlers
window.doLogin = doLogin;
window.doLogout = doLogout;
window.toggleSidebar = toggleSidebar;
window.refreshFileTree = refreshFileTree;
window.refreshGit = refreshGit;
window.gitDiff = gitDiff;
window.runTests = runTests;
window.sendChat = sendChat;
window.stopChat = stopChat;
window.switchPanelTab = switchPanelTab;
window.openFile = openFile;
window.saveFile = saveFile;
window.createWorkspace = createWorkspace;
window.setWorkspace = setWorkspace;
window.loadWorkspaceList = loadWorkspaceList;

// =====================================================================
// Spaces / Chat API (backward-compatible, valuable product functions)
// These implement the same API the previous chat/spaces frontend exposed,
// now on top of the IDE architecture. Default spaces: general, coding,
// gmail, calendar, morning, evening. Custom spaces can be created.
// =====================================================================

const DEFAULT_SPACES = [
    { spaceId: 'general', name: 'General' },
    { spaceId: 'coding', name: 'Coding' },
    { spaceId: 'gmail', name: 'Gmail' },
    { spaceId: 'calendar', name: 'Calendar' },
    { spaceId: 'morning', name: 'Morning' },
    { spaceId: 'evening', name: 'Evening' }
];

const spaces = new Map(); // spaceId → { spaceId, name, sessionId }
for (const s of DEFAULT_SPACES) {
    spaces.set(s.spaceId, { ...s, sessionId: `sess_${s.spaceId}` });
}

let activeSpaceId = 'general';
let activeConversationId = null;
const conversationStore = new Map(); // spaceId → { conversationId, sessionId, title, messages[] }

function ensureConversation(spaceId) {
    if (conversationStore.has(spaceId)) return conversationStore.get(spaceId);
    const space = spaces.get(spaceId);
    if (!space) return null;
    const conv = {
        conversationId: 'conv_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12),
        sessionId: space.sessionId,
        spaceId,
        title: '新對話',
        messages: []
    };
    conversationStore.set(spaceId, conv);
    return conv;
}

function getActiveSpace() {
    return spaces.get(activeSpaceId) || null;
}

function getActiveSpaceId() {
    return activeSpaceId;
}

function allSpaces() {
    return Array.from(spaces.values());
}

function getSpaceSession(spaceId) {
    const s = spaces.get(spaceId);
    if (!s) return null;
    // Legacy migration: if localStorage has a todayai_session for 'general',
    // adopt it as the session id for the general space.
    try {
        const stored = localStorage.getItem('todayai_space_sessions');
        const map = stored ? JSON.parse(stored) : {};
        const legacy = localStorage.getItem('todayai_session');
        if (spaceId === 'general' && legacy && !map.general) {
            map.general = legacy;
            localStorage.setItem('todayai_space_sessions', JSON.stringify(map));
            localStorage.removeItem('todayai_session');
            return legacy;
        }
        if (map[spaceId] !== s.sessionId) {
            map[spaceId] = s.sessionId;
            localStorage.setItem('todayai_space_sessions', JSON.stringify(map));
        }
    } catch {}
    return s.sessionId;
}

function getSpaceIdBySession(sessionId) {
    if (!sessionId) return null;
    for (const [spaceId, s] of spaces) {
        if (s.sessionId === sessionId) return spaceId;
    }
    return null;
}

function switchSpace(spaceId) {
    if (!spaces.has(spaceId)) return false;
    activeSpaceId = spaceId;
    const conv = ensureConversation(spaceId);
    activeConversationId = conv ? conv.conversationId : null;
    // Isolate messages per space: clear container, re-render stored messages.
    if (els.chatMessages) {
        while (els.chatMessages.firstChild) {
            try { els.chatMessages.removeChild(els.chatMessages.firstChild); } catch { break; }
        }
        if (conv && Array.isArray(conv.messages)) {
            for (const msg of conv.messages) {
                const div = document.createElement('div');
                div.textContent = msg;
                els.chatMessages.appendChild(div);
            }
        }
    }
    return true;
}

function createAgentSpace() {
    const nameInput = document.getElementById('new-agent-name');
    const iconInput = document.getElementById('new-agent-icon');
    const descInput = document.getElementById('new-agent-desc');
    const name = nameInput ? nameInput.value.trim() : '';
    if (!name) return false;
    const spaceId = 'custom-' + crypto.randomUUID().replace(/-/g, '').slice(0, 8);
    spaces.set(spaceId, {
        spaceId,
        name,
        sessionId: 'sess_' + spaceId
    });
    switchSpace(spaceId);
    renderWorkspaceList(allSpaces());
    return true;
}

// Get or create the active conversation for the current space
function getActiveConversation() {
    if (!activeSpaceId) return null;
    return ensureConversation(activeSpaceId) || null;
}

function getActiveConversationId() {
    return activeConversationId;
}

function getConversation(id) {
    for (const conv of conversationStore.values()) {
        if (conv.conversationId === id) return conv;
    }
    return null;
}

function newConversation() {
    if (!activeSpaceId) return null;
    const conv = {
        conversationId: 'conv_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12),
        sessionId: getSpaceSession(activeSpaceId),
        spaceId: activeSpaceId,
        title: '新對話',
        messages: []
    };
    conversationStore.set(activeSpaceId, conv);
    activeConversationId = conv.conversationId;
    return conv;
}

function switchConversation(conversationId) {
    for (const [spaceId, conv] of conversationStore.entries()) {
        if (conv.conversationId === conversationId) {
            activeSpaceId = spaceId;
            activeConversationId = conversationId;
            return true;
        }
    }
    return false;
}

function listConversations() {
    return Array.from(conversationStore.values());
}

function createConversation() {
    return newConversation();
}

// Execution tracking (single-flight per space)

function setActiveExecution(exec) {
    activeExecution = exec;
}

// =====================================================================
// Proposal cards
// =====================================================================
const proposalCards = new Map(); // proposalId → { state, spaceId, ... }
const proposalBusy = new Set(); // proposalIds currently being decided (double-click guard)

const OP_LABEL = { create: '\u5efa\u65b0', delete: '\u523a\u9664', update: '\u66f4\u65b0' };

function renderProposalCard(payload) {
    if (!payload || !payload.proposalId) return null;
    // If this proposal already has a card, update it without duplicating DOM.
    const existing = proposalCards.get(payload.proposalId);
    if (existing) {
        existing.state = 'pending';
        existing.statusEl.textContent = '等待批准';
        existing.approveBtn.disabled = false;
        existing.rejectBtn.disabled = false;
        existing.payload = payload;
        return existing;
    }
    // Create status element as real DOM so textContent updates are visible.
    const statusDiv = document.createElement('div');
    statusDiv.className = 'text-xs text-amber-300 mb-2';
    statusDiv.textContent = '等待批准';

    // Create button DOM elements so disabled state updates are visible.
    const rejectBtn = document.createElement('button');
    rejectBtn.type = 'button';
    rejectBtn.className = 'flex-1 bg-slate-800 hover:bg-slate-700 text-slate-200 font-medium py-2 px-3 rounded-xl transition min-h-[44px] disabled:opacity-50';
    rejectBtn.textContent = '拒絕';
    const approveBtn = document.createElement('button');
    approveBtn.type = 'button';
    approveBtn.className = 'flex-1 bg-emerald-600 hover:bg-emerald-500 text-white font-medium py-2 px-3 rounded-xl transition min-h-[44px] disabled:opacity-50';
    approveBtn.textContent = '批准並套用';
    rejectBtn.addEventListener('click', () => decideProposal(payload.proposalId, 'reject'));
    approveBtn.addEventListener('click', () => decideProposal(payload.proposalId, 'apply'));

    // Determine spaceId from payload sessionId if provided, otherwise use active space.
    const payloadSpaceId = payload.sessionId ? getSpaceIdBySpaceSession(payload.sessionId) : activeSpaceId;
    const entry = {
        root: null,
        statusEl: statusDiv,
        approveBtn: approveBtn,
        rejectBtn: rejectBtn,
        state: 'pending',
        spaceId: payloadSpaceId,
        conversationId: payloadSpaceId ? getActiveConversationId() : activeConversationId,
        sessionId: payload.sessionId || getSpaceSession(activeSpaceId),
        payload,
        _rejectBtn: rejectBtn,
        _approveBtn: approveBtn
    };
    proposalCards.set(payload.proposalId, entry);

    // Render card into the messages container.
    const attempt = Number.isInteger(payload.correctionAttempt) && payload.correctionAttempt > 0
        ? `修正 #${payload.correctionAttempt}` : '';
    const changes = Array.isArray(payload.changes) ? payload.changes : [];
    const paths = changes.map((c) => typeof c.path === 'string' ? c.path : '(unknown)').join('、');
    const title = attempt
        ? `需要批准修改（${attempt}，${changes.length} 個檔案：${paths}）`
        : `需要批准修改（${changes.length} 個檔案：${paths}）`;
    const wrapper = document.createElement('div');
    wrapper.className = 'proposal-card';
    wrapper.dataset.proposalId = payload.proposalId;

    const titleDiv = document.createElement('div');
    titleDiv.className = 'font-semibold text-slate-100 mb-1';
    titleDiv.textContent = title;
    wrapper.appendChild(titleDiv);

    const idDiv = document.createElement('div');
    idDiv.className = 'text-[10px] text-slate-500 mb-2 break-all';
    idDiv.textContent = payload.proposalId;
    wrapper.appendChild(idDiv);

    for (const ch of changes) {
        const item = ch && typeof ch === 'object' ? ch : {};
        const fileDiv = document.createElement('div');
        fileDiv.className = 'mb-2 bg-slate-950 border border-slate-800 rounded-lg overflow-auto max-h-64 font-mono text-[11px]';
        const opDiv = document.createElement('div');
        opDiv.className = 'text-[10px] px-1.5 py-0.5 rounded shrink-0';
        const opRaw = item.operation === 'create' ? 'create' : item.operation === 'delete' ? 'delete' : 'update';
        const op = item.operation === 'create' ? String.fromCodePoint(0x5efa, 0x65b0) : item.operation === 'delete' ? String.fromCodePoint(0x523a, 0x9664) : String.fromCodePoint(0x66f4, 0x65b0);
        opDiv.className += opRaw === 'create' ? ' bg-emerald-900/50 text-emerald-300' : opRaw === 'delete' ? ' bg-red-900/50 text-red-300' : ' bg-amber-900/50 text-amber-300';
        opDiv.textContent = op;
        const pathDiv = document.createElement('div');
        pathDiv.className = 'font-mono break-all flex-1 truncate';
        pathDiv.textContent = typeof item.path === 'string' ? item.path : '(unknown)';
        const headerDiv = document.createElement('div');
        headerDiv.className = 'flex items-center gap-2 px-2 py-1.5';
        headerDiv.appendChild(pathDiv);
        headerDiv.appendChild(opDiv);
        fileDiv.appendChild(headerDiv);

        const diffDiv = document.createElement('div');
        diffDiv.className = 'px-2 pb-2 whitespace-pre';
        const diffText = typeof item.diff === 'string' ? item.diff : '';
        for (const line of diffText.split('\n')) {
            const lineDiv = document.createElement('div');
            const first = line.charAt(0);
            if (first === '+' && line.charAt(1) !== '+') lineDiv.className = 'text-emerald-300';
            else if (first === '-' && line.charAt(1) !== '-') lineDiv.className = 'text-red-300';
            else if (first === '@') lineDiv.className = 'text-slate-500';
            else lineDiv.className = 'text-slate-400';
            lineDiv.textContent = line;
            diffDiv.appendChild(lineDiv);
        }
        fileDiv.appendChild(diffDiv);
        wrapper.appendChild(fileDiv);
    }

    wrapper.appendChild(entry.statusEl);

    const btnRow = document.createElement('div');
    btnRow.className = 'flex gap-2';
    btnRow.appendChild(entry.rejectBtn);
    btnRow.appendChild(entry.approveBtn);
    wrapper.appendChild(btnRow);

    if (els.chatMessages) els.chatMessages.appendChild(wrapper);
    entry.root = wrapper;

    // Store message in conversation for space isolation.
    const conv = activeSpaceId ? ensureConversation(activeSpaceId) : null;
    if (conv) {
        if (!Array.isArray(conv.messages)) conv.messages = [];
        conv.messages.push(title);
    }

    return entry;
}

async function decideProposal(proposalId, action) {
    const entry = proposalCards.get(proposalId);
    if (!entry || entry.state !== 'pending') return false;
    if (proposalBusy.has(proposalId)) return false;
    proposalBusy.add(proposalId);
    try {
        const verb = action === 'apply' ? 'apply' : 'reject';
        const res = await fetch(API + `/api/change-proposals/${encodeURIComponent(proposalId)}/${verb}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ sessionId: entry.sessionId || null })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            if (data.code === 'PROPOSAL_STALE' || /STALE/.test((data.error || '').toUpperCase())) {
                entry.state = 'stale';
                entry.statusEl.textContent = '重新執行';
                entry.approveBtn.disabled = true;
                entry.rejectBtn.disabled = true;
                return false;
            }
            entry.state = 'error';
            entry.statusEl.textContent = (data.error || '錯誤');
            entry.approveBtn.disabled = true;
            entry.rejectBtn.disabled = true;
            return false;
        }
        if (data.status === 'applied') {
            entry.state = 'applied';
        } else if (data.status === 'rejected') {
            entry.state = 'rejected';
        } else {
            entry.state = 'error';
            entry.statusEl.textContent = '錯誤';
            entry.approveBtn.disabled = true;
            entry.rejectBtn.disabled = true;
            return false;
        }
    } catch {
        entry.state = 'error';
        entry.statusEl.textContent = '錯誤';
        entry.approveBtn.disabled = true;
        entry.rejectBtn.disabled = true;
        return false;
    } finally {
        proposalBusy.delete(proposalId);
    }
    entry.approveBtn.disabled = true;
    entry.rejectBtn.disabled = true;
    entry.statusEl.textContent = entry.state === 'applied' ? '已套用' : '已拒絕';
    return true;
}

// =====================================================================
// Exports
// =====================================================================
window.renderMarkdownInto = renderMarkdownInto;
window.navigator = { userAgent: 'Today AI IDE', language: 'zh-TW', clipboard: { writeText: async () => {} } };
window.allSpaces = allSpaces;
window.getActiveSpace = getActiveSpace;
window.getActiveSpaceId = getActiveSpaceId;
window.getSpaceSession = getSpaceSession;
window.switchSpace = switchSpace;
window.renderProposalCard = renderProposalCard;
window.proposalCards = proposalCards;
window.createAgentSpace = createAgentSpace;
window.getActiveExecution = () => activeExecution;
window.setActiveExecution = setActiveExecution;
window.decideProposal = decideProposal;
window.updateProposalCard = (payload) => {
    if (!payload || !payload.proposalId) return;
    const entry = proposalCards.get(payload.proposalId);
    if (!entry) return;
    const type = payload.type;
    if (type === 'changes_applied') {
        entry.state = 'applied';
    } else if (type === 'proposal_stale') {
        entry.state = 'stale';
        entry.statusEl.textContent = '重新執行';
    } else if (type === 'proposal_rejected') {
        entry.state = 'rejected';
    } else if (type === 'error') {
        entry.state = 'error';
        entry.statusEl.textContent = '錯誤';
    }
    entry.approveBtn.disabled = true;
    entry.rejectBtn.disabled = true;
    if (entry.state === 'applied') entry.statusEl.textContent = '已套用';
    else if (entry.state === 'rejected') entry.statusEl.textContent = '已拒絕';
    else if (entry.state === 'stale') entry.statusEl.textContent = '重新執行';
    else if (entry.state === 'error') entry.statusEl.textContent = '錯誤';
};
window.getActiveConversation = getActiveConversation;
window.getActiveConversationId = getActiveConversationId;
window.getConversation = getConversation;
window.newConversation = newConversation;
window.switchConversation = switchConversation;
window.listConversations = listConversations;
window.createConversation = createConversation;
window.stopExecution = () => { if (chatController) chatController.abort(); };
window.sendMessage = sendChat;
window.toggleVoiceDictation = toggleVoiceDictation;
window.fetch = fetch;
window.toggleWorkspaceDropdown = toggleWorkspaceDropdown;
window.switchWorkspace = switchWorkspace;

// Close dropdown when clicking outside
document.addEventListener('click', (e) => {
    if (els.workspaceDropdown && !els.workspaceDropdown.contains(e.target) && !els.workspaceBtn.contains(e.target)) {
        els.workspaceDropdown.classList.add('hidden');
    }
});
