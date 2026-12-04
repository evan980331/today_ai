// P5.18 — conversation drafts, worker selection, Tasks stages and typography.
//
// The controller is driven through the same validated message path the webview
// uses, against a fake Core that keeps conversation transcripts, so a new chat
// can be proven not to overwrite or duplicate history.
const test = require('node:test');
const assert = require('node:assert');
const { CometController } = require('../src/controller');
const { validateMessage } = require('../src/messages');
const {
    taskStage, stageMeta, selectionLabel, filterTasks, taskDetail
} = require('../src/state');

const TASK_A = `task_${'a'.repeat(24)}`;
const TASK_B = `task_${'b'.repeat(24)}`;
const WS = `ws_${'c'.repeat(16)}`;
const CONV_1 = `stella_${'1'.repeat(16)}`;
const CONV_2 = `stella_${'2'.repeat(16)}`;
const CONV_NEW = `stella_${'9'.repeat(16)}`;
const WORKER_1 = `worker_${'1'.repeat(24)}`;
const WORKER_2 = `worker_${'2'.repeat(24)}`;

function makeStore(initial = {}) {
    const map = new Map(Object.entries(initial));
    return {
        get: (key, fallback) => (map.has(key) ? map.get(key) : fallback),
        update: async (key, value) => { map.set(key, value); },
        set: (key, value) => map.set(key, value)
    };
}

function makeHost(settings = {}) {
    const config = {
        coreUrl: 'http://127.0.0.1:3000',
        taskLimit: 20,
        refreshIntervalSeconds: 0,
        autoBindRepository: true,
        fontSize: 'normal',
        ...settings
    };
    const host = {
        workspace: {
            name: 'demo-repo',
            workspaceFolders: [{ uri: { fsPath: 'C:/work/demo-repo' } }],
            getConfiguration: () => ({
                get: (key, fallback) => (key in config ? config[key] : fallback),
                update: async (key, value) => { config[key] = value; }
            })
        },
        window: {
            showWarningMessage: async () => '確定',
            showErrorMessage: () => {},
            showInformationMessage: () => {},
            showInputBox: async () => null,
            showQuickPick: async (items) => items[0],
            showTextDocument: async () => {}
        },
        commands: { executeCommand: async () => {} },
        Uri: { parse: (value) => ({ value, toString: () => value }), joinPath: (uri, part) => `${uri}/${part}` },
        ConfigurationTarget: { Global: 1 },
        ThemeColor: class {}
    };
    return { host, config };
}

function makeClient() {
    const calls = [];
    const transcripts = new Map([
        [CONV_1, [
            { messageId: 'm1', role: 'user', content: '建立任務：修正登入' },
            { messageId: 'm2', role: 'assistant', content: '已建立任務「修正登入」。' }
        ]],
        [CONV_2, [
            { messageId: 'n1', role: 'user', content: '更新 README' },
            { messageId: 'n2', role: 'assistant', content: '已建立任務「更新 README」。' }
        ]]
    ]);
    let created = 0;
    const client = {
        baseUrl: 'http://127.0.0.1:3000',
        cookie: null,
        setCookie(cookie) { this.cookie = cookie; },
        async me() { return { username: 'owner' }; },
        async health() { return { ok: true }; },
        async loginWithCookie(username) { return { cookie: 'todayai_session=abc', username }; },
        async tasksOverview() {
            calls.push(['tasksOverview']);
            return {
                tasks: [
                    {
                        taskId: TASK_A, title: '修正登入', status: 'pending', priority: 'normal',
                        workspaceId: WS, conversationId: CONV_1, updatedAt: '2026-12-01T00:00:00.000Z',
                        worker: null, model: null, selection: { mode: 'auto', workerId: null },
                        dispatch: null, queue: null, run: null, checkpoint: null
                    },
                    {
                        taskId: TASK_B, title: '更新 README', status: 'running', priority: 'normal',
                        workspaceId: WS, conversationId: CONV_2, updatedAt: '2026-12-01T00:02:00.000Z',
                        worker: { workerId: WORKER_2, name: 'beta generalist', status: 'enabled', version: 1 },
                        model: 'general', modelProfile: 'fake:general', provider: 'fake',
                        selection: { mode: 'manual', workerId: WORKER_2 },
                        dispatch: { dispatchId: 'dispatch_1', status: 'running', reason: {} },
                        queue: { queueId: 1, status: 'leased', attempts: 1, maxAttempts: 3 },
                        run: { runId: 'run_1', status: 'running', attempt: 1 },
                        checkpoint: { checkpointId: 'checkpoint_1', status: 'running', version: 1 }
                    }
                ]
            };
        },
        async listTasks() { calls.push(['listTasks']); return { tasks: [] }; },
        async listWorkers() {
            calls.push(['listWorkers']);
            return {
                workers: [
                    { workerId: WORKER_1, name: 'alpha coder', status: 'enabled', runtime: 'fake_runtime', version: 1, taskTypes: ['*'], capabilities: ['general'] },
                    { workerId: WORKER_2, name: 'beta generalist', status: 'enabled', runtime: 'fake_runtime', version: 1, taskTypes: ['general'], capabilities: ['general'] }
                ]
            };
        },
        async listCheckpoints() { calls.push(['listCheckpoints']); return { checkpoints: [] }; },
        async listConversations() {
            calls.push(['listConversations']);
            const known = [
                { conversationId: CONV_1, title: '修正登入', updatedAt: '2026-12-01T00:00:00Z' },
                { conversationId: CONV_2, title: '更新 README', updatedAt: '2026-12-01T00:02:00Z' }
            ];
            // Conversations created by chat() are listed immediately, exactly
            // like the real owner-scoped Core query.
            for (const id of transcripts.keys()) {
                if (!known.some((c) => c.conversationId === id)) {
                    known.push({ conversationId: id, title: '新對話', updatedAt: '2026-12-01T00:05:00Z' });
                }
            }
            return { conversations: known };
        },
        async listProposals() { calls.push(['listProposals']); return { proposals: [] }; },
        async listMemory() { calls.push(['listMemory']); return { memories: [] }; },
        async listWorkspaces() { calls.push(['listWorkspaces']); return { workspaces: [{ workspaceId: WS, name: 'demo-repo', status: 'active' }] }; },
        async workspaceRepo() { return { branch: 'main', clean: true, entries: [] }; },
        async resolveWorkspace() {
            return { matched: true, workspaceId: WS, name: 'demo-repo', rootPath: 'C:/comet/ws', repository: { branch: 'main', clean: true, entries: [] } };
        },
        async conversationMessages(conversationId) {
            calls.push(['conversationMessages', conversationId]);
            return { messages: transcripts.get(conversationId) || [] };
        },
        async getSnapshot(id) {
            calls.push(['getSnapshot', id]);
            return {
                taskId: id, title: '修正登入', status: 'pending', workerId: null,
                workerSelection: { mode: 'auto', workerId: null },
                artifacts: [], events: []
            };
        },
        async chat(body) {
            calls.push(['chat', body]);
            if (body.conversationId) {
                const next = [...(transcripts.get(body.conversationId) || []),
                    { messageId: `x${Math.random()}`, role: 'user', content: body.message }];
                transcripts.set(body.conversationId, next);
                return { conversation: { conversationId: body.conversationId }, reply: { text: 'ok' } };
            }
            created += 1;
            const id = CONV_NEW;
            transcripts.set(id, [
                { messageId: 'u1', role: 'user', content: body.message },
                { messageId: 'a1', role: 'assistant', content: '這是新對話的回覆' }
            ]);
            return { conversation: { conversationId: id }, reply: { text: '這是新對話的回覆' } };
        },
        async dispatchTask() { return { status: 'scheduled' }; },
        async pauseTask() { return {}; },
        async resumeTask() { return {}; },
        async cancelTask() { return {} }
    };
    client._transcripts = transcripts;
    client._createdCount = () => created;
    return { client, calls, transcripts };
}

async function connected(settings = {}) {
    const { host, config } = makeHost(settings);
    const { client, calls, transcripts } = makeClient();
    const context = {
        secrets: { get: async () => null, store: async () => {}, delete: async () => {} },
        workspaceState: makeStore(),
        globalState: makeStore(),
        subscriptions: []
    };
    const states = [];
    const controller = new CometController({ context, host, clientFactory: () => client });
    controller.attachView({ postState: (state) => states.push(state) });
    await controller.connect({ coreUrl: 'http://127.0.0.1:3000', username: 'owner', password: 'x' });
    return { controller, states, calls, transcripts, config };
}

test.describe('P5.18 Tasks presentation', () => {
    test('1. stages separate never-dispatched, queued, running and approval', () => {
        assert.strictEqual(taskStage({ status: 'pending' }), 'draft');
        assert.strictEqual(taskStage({ status: 'pending', dispatch: { status: 'scheduled' } }), 'queued');
        assert.strictEqual(taskStage({ status: 'pending', queue: { status: 'waiting' } }), 'queued');
        assert.strictEqual(taskStage({ status: 'running' }), 'running');
        assert.strictEqual(taskStage({ status: 'waiting_approval' }), 'approval');
        assert.strictEqual(taskStage({ status: 'paused' }), 'paused');
        assert.strictEqual(taskStage({ status: 'completed' }), 'completed');
        assert.strictEqual(taskStage({ status: 'failed' }), 'failed');
        assert.strictEqual(taskStage({ status: 'cancelled' }), 'cancelled');
        assert.match(stageMeta({ status: 'pending' }).hint, /尚未/);
    });

    test('2. stage filters and search cover worker names and ids', () => {
        const tasks = [
            { taskId: 'task_1', title: 'Fix login', status: 'pending' },
            { taskId: 'task_2', title: 'Queued work', status: 'pending', dispatch: { status: 'scheduled' } },
            { taskId: 'task_3', title: 'Running', status: 'running', worker: { name: 'beta generalist' } },
            { taskId: 'task_4', title: 'Done', status: 'completed' }
        ];
        assert.strictEqual(filterTasks(tasks, { filter: 'draft' }).length, 1);
        assert.strictEqual(filterTasks(tasks, { filter: 'queued' }).length, 1);
        assert.strictEqual(filterTasks(tasks, { filter: 'running' }).length, 1);
        assert.strictEqual(filterTasks(tasks, { filter: 'completed' }).length, 1);
        assert.strictEqual(filterTasks(tasks, { filter: 'all', query: 'beta' }).length, 1);
        assert.strictEqual(filterTasks(tasks, { filter: 'all', query: 'task_4' }).length, 1);
        assert.strictEqual(filterTasks(tasks, { filter: 'all', query: 'nothing' }).length, 0);
    });

    test('3. selection labels never confuse Auto with the executed worker', () => {
        assert.match(selectionLabel({ mode: 'auto', workerId: null }), /^Auto/);
        assert.match(selectionLabel({ mode: 'manual', workerId: WORKER_2, workerName: 'beta generalist' }), /beta generalist/);
        assert.match(selectionLabel({ mode: 'manual', workerId: WORKER_1 }, [{ workerId: WORKER_1, name: 'alpha coder' }]), /alpha coder/);
        const detail = taskDetail({
            taskId: TASK_A, status: 'running', workerId: WORKER_2, workerName: 'beta generalist',
            workerSelection: { mode: 'manual', workerId: WORKER_2, workerName: 'beta generalist' },
            dispatch: { status: 'running' }
        });
        assert.strictEqual(detail.stage, 'running');
        assert.match(detail.selectionLabel, /beta generalist/);
        assert.strictEqual(detail.dispatchLabel, '已開始');
    });
});

test.describe('P5.18 sidebar messages', () => {
    test('4. worker selection and task search are allowlisted and bounded', () => {
        assert.deepStrictEqual(validateMessage({ type: 'chat/worker', mode: 'auto', workerId: null }),
            { type: 'chat/worker', mode: 'auto', workerId: null });
        assert.deepStrictEqual(validateMessage({ type: 'chat/worker', mode: 'manual', workerId: WORKER_1 }),
            { type: 'chat/worker', mode: 'manual', workerId: WORKER_1 });
        assert.strictEqual(validateMessage({ type: 'chat/worker', mode: 'manual' }), null);
        assert.strictEqual(validateMessage({ type: 'chat/worker', mode: 'manual', workerId: 'worker_short' }), null);
        assert.strictEqual(validateMessage({ type: 'chat/worker', mode: 'other' }), null);
        assert.deepStrictEqual(validateMessage({ type: 'task/search', query: '  beta  ' }), { type: 'task/search', query: 'beta' });
        assert.deepStrictEqual(validateMessage({ type: 'task/search', query: '' }), { type: 'task/search', query: '' });
        assert.strictEqual(validateMessage({ type: 'task/search', query: 'x'.repeat(101) }), null);
        assert.deepStrictEqual(validateMessage({ type: 'settings/update', patch: { fontSize: 'large' } }),
            { type: 'settings/update', patch: { fontSize: 'large' } });
        assert.strictEqual(validateMessage({ type: 'settings/update', patch: { fontSize: 'huge' } }), null);
    });
});

test.describe('P5.18 conversation drafts', () => {
    test('5. a new chat stays a draft across refreshes and does not reuse the old conversation', async () => {
        const { controller, states, calls } = await connected();
        assert.strictEqual(controller.activeConversationId, CONV_1, 'the newest conversation loads first');

        await controller.handleMessage({ type: 'chat/new' });
        assert.strictEqual(controller.activeConversationId, null);
        assert.strictEqual(controller.newChatDraft, true);
        assert.deepStrictEqual(controller.messages, []);

        await controller.refresh({ silent: true });
        assert.strictEqual(controller.activeConversationId, null, 'refresh must not steal the draft back');
        assert.deepStrictEqual(controller.messages, []);
        let state = states[states.length - 1];
        assert.strictEqual(state.chat.draft, true);
        assert.strictEqual(state.chat.conversationId, null);
        assert.strictEqual(state.chat.messages.length, 0);

        await controller.handleMessage({ type: 'chat/new' });
        await controller.handleMessage({ type: 'chat/new' });
        const chats = calls.filter((c) => c[0] === 'chat');
        assert.strictEqual(chats.length, 0, 'pressing new chat never creates an empty conversation');
    });

    test('6. sending from a draft creates one conversation, switches to it and keeps old history', async () => {
        const { controller, calls, transcripts } = await connected();
        const before = transcripts.get(CONV_1).length;
        await controller.handleMessage({ type: 'chat/new' });
        await controller.handleMessage({ type: 'chat/send', text: '建立任務：整理 README' });

        const sent = calls.filter((c) => c[0] === 'chat').pop();
        assert.strictEqual(sent[1].conversationId, null, 'the draft sends without an id');
        assert.strictEqual(sent[1].workerMode, 'auto');
        assert.ok(controller.activeConversationId && controller.activeConversationId !== CONV_1);
        assert.strictEqual(controller.newChatDraft, false);
        assert.strictEqual(controller.messages.length, 2);
        assert.match(controller.messages[1].content, /新對話的回覆/);
        assert.strictEqual(transcripts.get(CONV_1).length, before, 'the previous conversation is untouched');

        await controller.handleMessage({ type: 'chat/send', text: '再補一個任務' });
        const second = calls.filter((c) => c[0] === 'chat').pop();
        assert.strictEqual(second[1].conversationId, controller.activeConversationId, 'follow-ups stay in the new conversation');
        assert.strictEqual(transcripts.get(CONV_1).length, before);
    });

    test('7. switching conversations loads that history and clears the draft', async () => {
        const { controller } = await connected();
        await controller.handleMessage({ type: 'chat/new' });
        await controller.handleMessage({ type: 'chat/select', conversationId: CONV_2 });
        assert.strictEqual(controller.activeConversationId, CONV_2);
        assert.strictEqual(controller.newChatDraft, false);
        assert.strictEqual(controller.messages.length, 2);
        assert.match(controller.messages[0].content, /更新 README/);

        await controller.handleMessage({ type: 'chat/select', conversationId: CONV_1 });
        assert.strictEqual(controller.messages[0].content, '建立任務：修正登入');
        await controller.handleMessage({ type: 'chat/select', conversationId: CONV_2 });
        assert.strictEqual(controller.messages[0].content, '更新 README');
    });
});

test.describe('P5.18 worker choice in the UI', () => {
    test('8. Auto is the default and a named worker is sent with the message', async () => {
        const { controller, states, calls } = await connected();
        let state = states[states.length - 1];
        assert.strictEqual(state.chat.workerMode, 'auto');
        assert.strictEqual(state.chat.workerId, null);
        assert.strictEqual(state.chat.workers.length, 2);

        await controller.handleMessage({ type: 'chat/worker', mode: 'manual', workerId: WORKER_1 });
        state = states[states.length - 1];
        assert.strictEqual(state.chat.workerMode, 'manual');
        assert.strictEqual(state.chat.workerId, WORKER_1);

        await controller.handleMessage({ type: 'chat/send', text: '建立任務：指定 Worker' });
        const sent = calls.filter((c) => c[0] === 'chat').pop();
        assert.strictEqual(sent[1].workerMode, 'manual');
        assert.strictEqual(sent[1].workerId, WORKER_1);

        await controller.handleMessage({ type: 'chat/worker', mode: 'auto', workerId: null });
        await controller.handleMessage({ type: 'chat/send', text: '建立任務：Auto' });
        const auto = calls.filter((c) => c[0] === 'chat').pop();
        assert.strictEqual(auto[1].workerMode, 'auto');
        assert.strictEqual(auto[1].workerId, null);
    });

    test('9. an unknown worker is refused locally without changing the selection', async () => {
        const { controller, states } = await connected();
        await controller.handleMessage({ type: 'chat/worker', mode: 'manual', workerId: WORKER_2 });
        await controller.handleMessage({ type: 'chat/worker', mode: 'manual', workerId: `worker_${'9'.repeat(24)}` });
        const state = states[states.length - 1];
        assert.strictEqual(state.chat.workerId, WORKER_2, 'the previous valid choice is kept');
        assert.match(state.connection.notice.text, /找不到/);
    });
});

test.describe('P5.18 Tasks state and typography', () => {
    test('10. the overview feeds stage, worker, model, run and checkpoint into the list', async () => {
        const { controller, states } = await connected();
        const state = states[states.length - 1];
        assert.strictEqual(state.tasks.items.length, 2);
        const draft = state.tasks.items.find((t) => t.taskId === TASK_A);
        const running = state.tasks.items.find((t) => t.taskId === TASK_B);
        assert.strictEqual(draft.stage, 'draft');
        assert.strictEqual(draft.stageLabel, '待派遣');
        assert.strictEqual(draft.workerName, null);
        assert.strictEqual(draft.dispatch, null);
        assert.strictEqual(running.stage, 'running');
        assert.strictEqual(running.workerName, 'beta generalist');
        assert.strictEqual(running.model, 'general');
        assert.strictEqual(running.run.status, 'running');
        assert.strictEqual(running.checkpoint.status, 'running');
        assert.match(running.selectionLabel, /指定 Worker/);

        await controller.handleMessage({ type: 'task/filter', filter: 'draft' });
        await controller.handleMessage({ type: 'task/search', query: 'beta' });
        const filtered = states[states.length - 1];
        assert.strictEqual(filtered.tasks.filter, 'draft');
        assert.strictEqual(filtered.tasks.query, 'beta');

        await controller.handleMessage({ type: 'task/select', taskId: TASK_B });
        const selected = states[states.length - 1];
        assert.strictEqual(selected.tasks.selectedTaskId, TASK_B);
        assert.strictEqual(selected.tasks.detail.selection.mode, 'auto');
        assert.strictEqual(selected.tasks.detail.workerName, null);
    });

    test('11. the font size setting drives the UI state (normal and large)', async () => {
        const { controller, states, config } = await connected();
        assert.strictEqual(states[states.length - 1].ui.fontSize, 'normal');
        await controller.handleMessage({ type: 'settings/update', patch: { fontSize: 'large' } });
        assert.strictEqual(states[states.length - 1].ui.fontSize, 'large');
        assert.strictEqual(config.fontSize, 'large');
        await controller.handleMessage({ type: 'settings/update', patch: { fontSize: 'normal' } });
        assert.strictEqual(states[states.length - 1].ui.fontSize, 'normal');
    });
});
