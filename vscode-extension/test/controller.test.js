// Controller integration tests with a fake VS Code host and fake Core client.
// These exercise the same message → controller →client path the sidebar uses.
const test = require('node:test');
const assert = require('node:assert');
const { CometController } = require('../src/controller');

const TASK = `task_${'a'.repeat(24)}`;
const PROP = `prop_${'b'.repeat(32)}`;
const WS = `ws_${'c'.repeat(16)}`;
const CONV = `stella_${'d'.repeat(16)}`;

function makeStore(initial = {}) {
    const map = new Map(Object.entries(initial));
    return {
        get: (key, fallback) => (map.has(key) ? map.get(key) : fallback),
        update: async (key, value) => { map.set(key, value); },
        set: (key, value) => map.set(key, value)
    };
}

function makeHost({ folder = 'C:/work/demo-repo', settings = {}, confirm = '確定' } = {}) {
    const config = {
        coreUrl: 'http://127.0.0.1:3000',
        taskLimit: 20,
        refreshIntervalSeconds: 0,
        autoBindRepository: true,
        ...settings
    };
    const calls = { commands: [], warnings: [], errors: [], inputs: [], quickPicks: [] };
    const host = {
        workspace: {
            name: 'demo-repo',
            workspaceFolders: folder ? [{ uri: { fsPath: folder } }] : [],
            getConfiguration: () => ({
                get: (key, fallback) => (key in config ? config[key] : fallback),
                update: async (key, value) => { config[key] = value; }
            })
        },
        window: {
            showWarningMessage: async (message, options) => {
                calls.warnings.push(message);
                return confirm;
            },
            showErrorMessage: (message) => { calls.errors.push(message); },
            showInformationMessage: () => {},
            showInputBox: async () => { calls.inputs.push(true); return null; },
            showQuickPick: async (items) => { calls.quickPicks.push(items); return items[0]; },
            showTextDocument: async () => {}
        },
        commands: { executeCommand: async (...args) => { calls.commands.push(args); } },
        Uri: { parse: (value) => ({ value, path: value, toString: () => value }), joinPath: (uri, part) => `${uri}/${part}` },
        ConfigurationTarget: { Global: 1 },
        ThemeColor: class {}
    };
    return { host, config, calls };
}

function makeClient() {
    const calls = [];
    const client = {
        baseUrl: 'http://127.0.0.1:3000',
        cookie: null,
        setCookie(cookie) { this.cookie = cookie; },
        setBaseUrl(url) { this.baseUrl = url; },
        async me() { calls.push(['me']); return { username: 'owner' }; },
        async health() { calls.push(['health']); return { ok: true }; },
        async loginWithCookie(username) {
            calls.push(['login', username]);
            return { cookie: 'todayai_session=abc', username };
        },
        async listTasks(limit) { calls.push(['listTasks', limit]); return { tasks: [{ taskId: TASK, title: 'Demo task', status: 'running', workspaceId: WS }] }; },
        async listWorkers() { calls.push(['listWorkers']); return { workers: [{ workerId: 'worker_1', name: 'Worker 1', status: 'active' }] }; },
        async listCheckpoints() { calls.push(['listCheckpoints']); return { checkpoints: [{ checkpointId: 'checkpoint_1', status: 'running', version: 1 }] }; },
        async listConversations() { calls.push(['listConversations']); return { conversations: [{ conversationId: CONV, title: 'Demo chat' }] }; },
        async listProposals() { calls.push(['listProposals']); return { proposals: [{ proposalId: PROP, workspaceId: WS, status: 'pending', createdAt: 1, changes: [{ path: 'README.md', operation: 'update', oldContent: 'old\n', newContent: 'new\n', diff: '+new\n-old\n' }] }] }; },
        async listMemory() { calls.push(['listMemory']); return { memories: [{ memoryId: 'mem_1', title: 'Note', content: 'remember me' }] }; },
        async listWorkspaces() { calls.push(['listWorkspaces']); return { workspaces: [{ workspaceId: WS, name: 'demo-repo', status: 'active' }] }; },
        async workspaceRepo() { calls.push(['workspaceRepo']); return { attached: true, branch: 'main', clean: true, entries: [] }; },
        async conversationMessages(id) { calls.push(['conversationMessages', id]); return { messages: [{ messageId: 'm1', role: 'user', content: 'hi' }, { messageId: 'm2', role: 'assistant', content: 'hello' }] }; },
        async getSnapshot(id) { calls.push(['getSnapshot', id]); return { taskId: id, status: 'running', title: 'Demo task', artifacts: [] }; },
        async resolveWorkspace(path, name) { calls.push(['resolveWorkspace', path, name]); return { matched: false, workspaceId: WS, name: 'demo-repo', rootPath: 'C:/comet/ws', repository: { branch: 'main', clean: true, entries: [] } }; },
        async chat(body) {
            calls.push(['chat', body]);
            return { conversation: { conversationId: CONV }, reply: { text: 'ok' } };
        },
        async dispatchTask(id) { calls.push(['dispatchTask', id]); return { status: 'queued' }; },
        async pauseTask(id) { calls.push(['pauseTask', id]); return { task: { taskId: id, status: 'paused' } }; },
        async resumeTask(id) { calls.push(['resumeTask', id]); return { task: { taskId: id, status: 'running' } }; },
        async cancelTask(id) { calls.push(['cancelTask', id]); return { task: { taskId: id, status: 'cancelled' } }; },
        async approveProposal(id) { calls.push(['approve', id]); return { status: 'applied' }; },
        async rejectProposal(id) { calls.push(['reject', id]); return { status: 'rejected' }; },
        async getProposal(id) { calls.push(['getProposal', id]); return { proposalId: id, changes: [{ path: 'README.md', oldContent: 'old\n', newContent: 'new\n' }] }; },
        async taskDiff(id) { calls.push(['taskDiff', id]); return { branch: 'comet/task', entries: [{ path: 'README.md', code: 'M' }] }; },
        async taskFileDiff(id, path) { calls.push(['taskFileDiff', id, path]); return { original: 'before\n', modified: 'after\n', language: 'markdown' }; },
        async artifactContent(taskId, artifactId) { calls.push(['artifactContent', taskId, artifactId]); return { relPath: 'a.diff', content: '+x' }; }
    };
    return { client, calls };
}

function makeController({ host, client, initial = {} } = {}) {
    const states = [];
    const context = {
        secrets: {
            get: async () => null,
            store: async () => {},
            delete: async () => {}
        },
        workspaceState: makeStore(initial.workspaceState),
        globalState: makeStore(initial.globalState),
        subscriptions: []
    };
    const controller = new CometController({ context, host, clientFactory: () => client });
    controller.attachView({ postState: (state) => states.push(state) });
    return { controller, states, context };
}

test.describe('Stella controller', () => {
    test('1. saved cookie restores the session, loads state and auto-binds the repository', async () => {
        const { host } = makeHost();
        const { client, calls } = makeClient();
        const context = {
            secrets: { get: async () => 'todayai_session=saved', store: async () => {}, delete: async () => {} },
            workspaceState: makeStore(),
            globalState: makeStore(),
            subscriptions: []
        };
        const states = [];
        const controller = new CometController({ context, host, clientFactory: () => client });
        controller.attachView({ postState: (state) => states.push(state) });
        await controller.initialize();
        assert.strictEqual(controller.connected, true);
        assert.strictEqual(controller.username, 'owner');
        assert.ok(calls.some((c) => c[0] === 'resolveWorkspace'));
        const state = states[states.length - 1];
        assert.strictEqual(state.workspace.workspaceId, WS);
        assert.strictEqual(state.tasks.items.length, 1);
        assert.strictEqual(state.chat.messages.length, 2);
        assert.strictEqual(state.review.proposals[0].stats.additions, 1);
        assert.strictEqual(state.more.workers[0].name, 'Worker 1');
        assert.strictEqual(state.connection.connected, true);
    });

    test('2. connect stores only the cookie and stores no password', async () => {
        const { host, config } = makeHost({ folder: null });
        const { client, calls } = makeClient();
        const { controller } = makeController({ host, client });
        let stored = null;
        controller.context.secrets.store = async (key, value) => { stored = { key, value }; };
        await controller.connect({ coreUrl: 'http://127.0.0.1:3000', username: 'owner', password: 'super-secret' });
        assert.strictEqual(controller.connected, true);
        assert.deepStrictEqual(stored, { key: 'comet.sessionCookie', value: 'todayai_session=abc' });
        assert.ok(!JSON.stringify(stored).includes('super-secret'));
        assert.ok(calls.some((c) => c[0] === 'login'));
    });

    test('3. chat messages go through Core and refresh the transcript', async () => {
        const { host } = makeHost();
        const { client, calls } = makeClient();
        const { controller, states } = makeController({ host, client });
        await controller.connect({ coreUrl: 'http://127.0.0.1:3000', username: 'owner', password: 'x' });
        await controller.handleMessage({ type: 'chat/send', text: '建立任務：修正 README' });
        assert.ok(calls.some((c) => c[0] === 'chat' && c[1].message.includes('README')));
        const last = calls.filter((c) => c[0] === 'chat').pop();
        assert.strictEqual(last[1].workspaceId, WS);
        assert.strictEqual(controller.activeConversationId, CONV);
        assert.strictEqual(controller.messages.length, 2);
        assert.strictEqual(controller.chatPending, false);
        assert.ok(states.length > 0);
    });

    test('4. task actions call the formal control endpoints and refresh', async () => {
        const { host } = makeHost();
        const { client, calls } = makeClient();
        const { controller } = makeController({ host, client });
        await controller.connect({ coreUrl: 'http://127.0.0.1:3000', username: 'owner', password: 'x' });
        await controller.handleMessage({ type: 'task/action', taskId: TASK, action: 'pause' });
        await controller.handleMessage({ type: 'task/action', taskId: TASK, action: 'resume' });
        await controller.handleMessage({ type: 'task/action', taskId: TASK, action: 'cancel' });
        await controller.handleMessage({ type: 'task/action', taskId: TASK, action: 'dispatch' });
        for (const name of ['pauseTask', 'resumeTask', 'cancelTask', 'dispatchTask']) {
            assert.ok(calls.some((c) => c[0] === name && c[1] === TASK), `missing ${name}`);
        }
    });

    test('5. proposal approval requires the modal confirmation; cancel does nothing', async () => {
        const { host, calls } = makeHost({ confirm: '取消' });
        const { client, calls: clientCalls } = makeClient();
        const { controller } = makeController({ host, client });
        await controller.connect({ coreUrl: 'http://127.0.0.1:3000', username: 'owner', password: 'x' });
        await controller.decideProposal(PROP, 'approve');
        assert.strictEqual(calls.warnings.length, 1);
        assert.ok(!clientCalls.some((c) => c[0] === 'approve'));
        host.window.showWarningMessage = async () => '確定';
        await controller.decideProposal(PROP, 'approve');
        assert.ok(clientCalls.some((c) => c[0] === 'approve' && c[1] === PROP));
    });

    test('6. proposal and task diffs use the native diff provider', async () => {
        const { host } = makeHost();
        const { client } = makeClient();
        const { controller } = makeController({ host, client });
        const opened = [];
        controller.setProviders({ diff: { open: async (args) => opened.push(args) }, artifact: { open: async () => {} } });
        await controller.connect({ coreUrl: 'http://127.0.0.1:3000', username: 'owner', password: 'x' });
        await controller.handleMessage({ type: 'proposal/diff', proposalId: PROP });
        await controller.handleMessage({ type: 'diff/open', taskId: TASK, path: 'README.md' });
        await controller.handleMessage({ type: 'artifact/open', taskId: TASK, artifactId: `art_${'e'.repeat(24)}` });
        assert.strictEqual(opened.length, 2);
        assert.strictEqual(opened[0].original, 'old\n');
        assert.strictEqual(opened[0].modified, 'new\n');
        assert.strictEqual(opened[1].original, 'before\n');
        assert.strictEqual(opened[1].modified, 'after\n');
    });

    test('7. auto-bind reuses the same source folder instead of resolving twice', async () => {
        const { host } = makeHost();
        const { client, calls } = makeClient();
        const { controller } = makeController({ host, client });
        await controller.connect({ coreUrl: 'http://127.0.0.1:3000', username: 'owner', password: 'x' });
        const resolves = () => calls.filter((c) => c[0] === 'resolveWorkspace').length;
        const first = resolves();
        await controller.autoBind();
        assert.strictEqual(resolves(), first);
        await controller.autoBind({ force: true });
        assert.strictEqual(resolves(), first + 1);
    });

    test('8. a 401 from Core clears the session and shows the reconnect state', async () => {
        const { host } = makeHost();
        const { client } = makeClient();
        const { controller, states } = makeController({ host, client });
        await controller.connect({ coreUrl: 'http://127.0.0.1:3000', username: 'owner', password: 'x' });
        client.listTasks = async () => { const error = new Error('unauthorized'); error.status = 401; throw error; };
        await controller.refresh();
        assert.strictEqual(controller.connected, false);
        assert.match(controller.lastError, /重新登入/);
        assert.strictEqual(states[states.length - 1].connection.connected, false);
    });

    test('9. settings update persists configuration and keeps the session', async () => {
        const { host, config } = makeHost();
        const { client } = makeClient();
        const { controller } = makeController({ host, client });
        await controller.connect({ coreUrl: 'http://127.0.0.1:3000', username: 'owner', password: 'x' });
        await controller.handleMessage({ type: 'settings/update', patch: { taskLimit: 40, autoBindRepository: false, coreUrl: 'http://localhost:3001' } });
        assert.strictEqual(config.taskLimit, 40);
        assert.strictEqual(config.autoBindRepository, false);
        assert.strictEqual(config.coreUrl, 'http://localhost:3001');
        assert.strictEqual(controller.connected, true);
    });

    test('10. workspace switch updates the active workspace and repo status', async () => {
        const { host } = makeHost();
        const { client, calls } = makeClient();
        const { controller } = makeController({ host, client });
        await controller.connect({ coreUrl: 'http://127.0.0.1:3000', username: 'owner', password: 'x' });
        await controller.handleMessage({ type: 'workspace/switch', workspaceId: WS });
        assert.strictEqual(controller.workspace.workspaceId, WS);
        assert.ok(calls.some((c) => c[0] === 'workspaceRepo'));
    });
});
