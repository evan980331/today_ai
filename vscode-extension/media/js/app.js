// Webview entry point. Receives full state snapshots from the extension and
// renders the sidebar modules. All text is inserted with textContent/DOM APIs.
import { h, button } from './dom.js';
import { renderChat } from './views/chat.js';
import { renderTasks } from './views/tasks.js';
import { renderReview } from './views/review.js';
import { renderMore } from './views/more.js';
import { renderKnowledge } from './views/knowledge.js';
import { renderIntegrations } from './views/integrations.js';
import { renderWorkers } from './views/workers.js';
import { renderComputer } from './views/computer.js';
import { renderUsage } from './views/usage.js';

const vscode = acquireVsCodeApi();
const app = document.getElementById('app');
let state = null;
let tab = 'chat';
let draft = '';

function send(message) {
    vscode.postMessage(message);
}

function setTab(next) {
    tab = next;
    render();
}

function noticeView(connection) {
    if (connection.error) return h('div', { className: 'notice error', textContent: connection.error });
    if (connection.notice) {
        return h('div', {
            className: `notice ${connection.notice.kind || 'info'}`,
            textContent: connection.notice.text
        });
    }
    return null;
}

function renderConnection(connection) {
    const form = h('form', {
        className: 'connection',
        onsubmit: (event) => {
            event.preventDefault();
            const coreUrl = root.querySelector('#comet-connect-url').value.trim();
            const username = root.querySelector('#comet-connect-user').value.trim();
            const password = root.querySelector('#comet-connect-password').value;
            if (!coreUrl || !username || !password) return;
            send({ type: 'connect', coreUrl, username, password });
        }
    });
    const root = form;
    form.append(
        h('h2', { textContent: 'Stella' }),
        h('p', { textContent: '連線本機 Project Comet Core，直接用自然語言建立與管理任務。' }),
        h('label', { className: 'field' }, [
            h('span', { textContent: 'Core URL' }),
            h('input', { id: 'comet-connect-url', value: connection.coreUrl || 'http://127.0.0.1:3000' })
        ]),
        h('label', { className: 'field' }, [
            h('span', { textContent: '使用者名稱' }),
            h('input', { id: 'comet-connect-user', autocomplete: 'username' })
        ]),
        h('label', { className: 'field' }, [
            h('span', { textContent: '密碼（只送到本機 Core）' }),
            h('input', { id: 'comet-connect-password', type: 'password', autocomplete: 'current-password' })
        ]),
        h('div', { className: 'row' }, [
            button(connection.connecting ? '連線中…' : '連線', null, { kind: 'primary', disabled: !!connection.connecting }),
            button('設定 Core URL', () => send({ type: 'setCoreUrl', coreUrl: (root.querySelector('#comet-connect-url') || {}).value || connection.coreUrl }), { small: true })
        ]),
        h('div', { className: 'footer-hint', textContent: 'Session cookie 存在 VS Code SecretStorage，不保存密碼。Core 未啟動時請先執行 npm start。' })
    );
    form.querySelector('button.primary').addEventListener('click', (event) => {
        event.preventDefault();
        if (typeof form.requestSubmit === 'function') form.requestSubmit();
        else form.dispatchEvent(new Event('submit', { cancelable: true }));
    });
    return form;
}

function header(connection) {
    const workspace = state.workspace;
    return h('div', { className: 'topbar' }, [
        h('div', { className: 'brand' }, [
            h('span', { className: `dot ${connection.connecting ? 'pending' : connection.connected ? 'online' : ''}` }),
            h('span', { textContent: 'Stella' }),
            h('small', { textContent: connection.connected ? (connection.username || 'connected') : '未連線' })
        ]),
        workspace ? h('div', { className: 'workspace-line' }, [
            h('span', { textContent: workspace.name }),
            h('span', { className: `badge ${workspace.clean ? 'clean' : 'dirty'}`, textContent: workspace.branch ? (workspace.clean ? 'clean' : `${workspace.changed} changes`) : 'no repo' })
        ]) : h('div', { className: 'workspace-line' }, [h('span', { textContent: '尚未綁定 Workspace' })])
    ]);
}

function tabsView() {
    const tasksCount = (state.tasks && state.tasks.items ? state.tasks.items.length : 0);
    const reviewCount = (state.review && state.review.proposals ? state.review.proposals.length : 0);
    const knowledgeCount = (state.knowledge && state.knowledge.sources ? state.knowledge.sources.length : 0);
    const integrationCount = (state.mcp && Array.isArray(state.mcp.servers) ? state.mcp.servers.length : 0);
    const pendingApprovals = (state.workersP9 && Array.isArray(state.workersP9.permissions) ? state.workersP9.permissions.length : 0);
    const computerActions = (state.computer && state.computer.detail && Array.isArray(state.computer.detail.actions))
        ? state.computer.detail.actions.filter((a) => a.status === 'awaiting_approval').length
        : 0;
    const usageWarnings = (state.usage && state.usage.overview && Array.isArray(state.usage.overview.providers))
        ? state.usage.overview.providers.filter((p) => Array.isArray(p.warnings) && p.warnings.length).length
        : 0;
    const tabs = [
        ['chat', 'Chat', 0],
        ['tasks', 'Tasks', tasksCount],
        ['review', 'Review', reviewCount],
        ['knowledge', '知識', knowledgeCount],
        ['integrations', '整合', integrationCount],
        ['workers', 'Workers', pendingApprovals],
        ['computer', 'Computer', computerActions],
        ['usage', 'Usage', usageWarnings],
        ['more', 'More', 0]
    ];
    return h('div', { className: 'tabs' }, tabs.map(([id, label, count]) => h('button', {
        className: tab === id ? 'active' : '',
        onclick: () => setTab(id)
    }, [
        label,
        count ? h('span', { className: 'count', textContent: ` ${count}` }) : null
    ])));
}

function render() {
    if (!state) return;
    // Font preference is a VS Code setting, never a hard-coded size: the whole
    // sidebar (messages, task titles, status pills and buttons) scales with it.
    document.documentElement.dataset.fontSize =
        state.ui && state.ui.fontSize === 'large' ? 'large' : 'normal';
    app.replaceChildren();
    const connection = state.connection || {};
    app.append(header(connection));
    const notice = noticeView(connection);
    if (notice) app.append(notice);
    if (!connection.connected) {
        app.append(renderConnection(connection));
        return;
    }
    app.append(tabsView());
    const content = h('div', { className: 'content' });
    if (tab === 'chat') {
        renderChat(content, state, { send, setTab, draft, setDraft: (value) => { draft = value; } });
    } else if (tab === 'tasks') {
        renderTasks(content, state, { send });
    } else if (tab === 'review') {
        renderReview(content, state, { send });
    } else if (tab === 'knowledge') {
        renderKnowledge(content, state, { send });
    } else if (tab === 'integrations') {
        renderIntegrations(content, state, { send });
    } else if (tab === 'workers') {
        renderWorkers(content, state, { send });
    } else if (tab === 'computer') {
        renderComputer(content, state, { send });
    } else if (tab === 'usage') {
        renderUsage(content, state, { send });
    } else {
        renderMore(content, state, { send });
    }
    app.append(content);
}

function showArtifactPreview(message) {
    if (!message || typeof message.dataUrl !== 'string' || !message.dataUrl.startsWith('data:image/')) return;
    const existing = document.getElementById('comet-artifact-preview');
    if (existing) existing.remove();
    const overlay = h('div', {
        id: 'comet-artifact-preview',
        className: 'artifact-overlay',
        onclick: (event) => { if (event.target === overlay) overlay.remove(); }
    }, [
        h('img', {
            src: message.dataUrl,
            alt: (message.artifact && message.artifact.kind) || 'artifact'
        })
    ]);
    document.body.append(overlay);
}

window.addEventListener('message', (event) => {
    const message = event.data;
    if (!message) return;
    if (message.type === 'voice/result') {
        draft = `${draft || ''}${draft ? ' ' : ''}${message.text || ''}`;
        tab = 'chat';
        render();
        return;
    }
    if (message.type === 'voice/start') {
        tab = 'chat';
        render();
        const mic = document.getElementById('comet-mic');
        if (mic && typeof mic.click === 'function') mic.click();
        return;
    }
    if (message.type === 'voice/error') {
        tab = 'chat';
        render();
        return;
    }
    if (message.type === 'computer/artifact') {
        showArtifactPreview(message);
        return;
    }
    if (message.type !== 'state' || !message.state) return;
    state = message.state;
    render();
});

send({ type: 'ready' });
