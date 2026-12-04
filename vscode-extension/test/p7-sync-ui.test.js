// P7 — sync/backup management in the Stella sidebar. Fake Core only.
const test = require('node:test');
const assert = require('node:assert');
const { CometController } = require('../src/controller');
const { validateMessage } = require('../src/messages');

const BACKUP = 'todayai-backup-manual-2026-12-02T00-00-00-000Z.db';
const CONFLICT = `sync_conflict_${'a'.repeat(24)}`;

function makeStore(initial = {}) {
    const map = new Map(Object.entries(initial));
    return {
        get: (key, fallback) => (map.has(key) ? map.get(key) : fallback),
        update: async (key, value) => { map.set(key, value); },
        delete: async (key) => { map.delete(key); }
    };
}

function makeHost({ confirm = '還原' } = {}) {
    const calls = { warnings: [], errors: [] };
    const host = {
        workspace: {
            name: 'demo',
            workspaceFolders: [],
            getConfiguration: () => ({
                get: (key, fallback) => (key === 'coreUrl' ? 'http://127.0.0.1:3000' : fallback),
                update: async () => {}
            })
        },
        window: {
            showWarningMessage: async (message) => { calls.warnings.push(message); return confirm; },
            showErrorMessage: (message) => { calls.errors.push(message); },
            showInformationMessage: () => {},
            showInputBox: async () => null,
            showQuickPick: async (items) => items[0],
            showTextDocument: async () => {}
        },
        commands: { executeCommand: async () => {} },
        ConfigurationTarget: { Global: 1 }
    };
    return { host, calls };
}

function makeClient({ configured = true } = {}) {
    const calls = [];
    const status = {
        provider: { name: 'mock-neon', configured, enabled: false },
        outbox: { pending: 2, processing: 1, synced: 10, failed: 1, total: 14 },
        lastSuccessAt: '2026-12-02T00:00:00.000Z',
        lastError: '',
        openConflicts: 1,
        backups: { count: 1, retention: 5, latest: { name: BACKUP, integrity: 'ok' }, lastFailure: null }
    };
    return {
        calls,
        setCookie() {}, setBaseUrl() {},
        async syncStatus() { calls.push(['syncStatus']); return { ...status }; },
        async listBackups() {
            calls.push(['listBackups']);
            return { backups: [{ name: BACKUP, sizeBytes: 2048, integrity: 'ok', createdAt: '2026-12-02T00:00:00.000Z' }] };
        },
        async listSyncConflicts() {
            calls.push(['listSyncConflicts']);
            return { conflicts: [{ conflictId: CONFLICT, entityId: 'task_a', reason: 'remote_version_newer', localVersion: 3, remoteVersion: 4 }] };
        },
        async runSync() { calls.push(['runSync']); return { ok: true, synced: 2, duplicates: 0, failed: 0, conflicts: 0 }; },
        async retryFailedSync() { calls.push(['retryFailedSync']); return { requeued: 1 }; },
        async resolveSyncConflict(id, resolution) {
            calls.push(['resolveSyncConflict', id, resolution]);
            return { conflict: { conflictId: id, status: 'resolved', resolution } };
        },
        async createBackup() {
            calls.push(['createBackup']);
            return { backup: { name: BACKUP, integrity: 'ok' } };
        },
        async verifyBackup(name) {
            calls.push(['verifyBackup', name]);
            return { verification: { integrity: 'ok', foreignKeyViolations: 0 } };
        },
        async restoreBackup(name) {
            calls.push(['restoreBackup', name]);
            return { restored: true, verification: { integrity: 'ok' } };
        },
        async listTasks() { return { tasks: [] }; },
        async listWorkers() { return { workers: [] }; },
        async listCheckpoints() { return { checkpoints: [] }; },
        async listConversations() { return { conversations: [] }; },
        async listProposals() { return { proposals: [] }; },
        async listMemory() { return { memories: [] }; },
        async listWorkspaces() { return { workspaces: [] }; }
    };
}

function makeController(options) {
    const { host, calls } = makeHost();
    const client = makeClient(options);
    const controller = new CometController({
        context: {
            secrets: makeStore(),
            workspaceState: makeStore(),
            globalState: makeStore()
        },
        host,
        clientFactory: () => client
    });
    controller.connected = true;
    controller.client = client;
    return { controller, client, hostCalls: calls };
}

test('sync and backup messages are allowlisted and bounded', () => {
    assert.deepEqual(validateMessage({ type: 'sync/refresh' }), { type: 'sync/refresh' });
    assert.deepEqual(validateMessage({ type: 'sync/run' }), { type: 'sync/run' });
    assert.deepEqual(validateMessage({ type: 'backup/create' }), { type: 'backup/create' });
    assert.equal(validateMessage({ type: 'backup/verify', name: BACKUP }).name, BACKUP);
    assert.equal(validateMessage({ type: 'backup/restore', name: BACKUP }).name, BACKUP);
    assert.equal(validateMessage({ type: 'backup/restore', name: '../escape.db' }), null);
    assert.equal(validateMessage({ type: 'backup/verify', name: 'todayai-backup-x.txt' }), null);
    assert.equal(validateMessage({ type: 'sync/resolve', conflictId: CONFLICT }).resolution, 'local_wins');
    assert.equal(validateMessage({ type: 'sync/resolve', conflictId: CONFLICT, resolution: 'local_wins' }).resolution, 'local_wins');
    assert.equal(validateMessage({ type: 'sync/resolve', conflictId: 'bad' }), null);
});

test('sync status, backups and conflicts reach the webview state', async () => {
    const { controller } = makeController();
    await controller.refreshSync();
    const state = controller.buildState();
    assert.strictEqual(state.sync.status.provider.configured, true);
    assert.strictEqual(state.sync.status.outbox.pending, 2);
    assert.strictEqual(state.sync.backups.length, 1);
    assert.strictEqual(state.sync.backups[0].integrity, 'ok');
    assert.strictEqual(state.sync.conflicts.length, 1);
    assert.strictEqual(state.sync.pending, false);
});

test('running sync, retry and conflict resolution call Core', async () => {
    const { controller, client } = makeController();
    await controller.refreshSync();
    await controller.runSync();
    assert.ok(client.calls.some(([name]) => name === 'runSync'));
    assert.match(controller.notice.text, /同步 2 筆/);

    await controller.retryFailedSync();
    assert.ok(client.calls.some(([name]) => name === 'retryFailedSync'));

    await controller.resolveSyncConflict(CONFLICT, 'local_wins');
    assert.ok(client.calls.some(([name, id, resolution]) => name === 'resolveSyncConflict' && id === CONFLICT && resolution === 'local_wins'));
});

test('sync is refused locally when Neon is not configured', async () => {
    const { controller, client } = makeController({ configured: false });
    await controller.refreshSync();
    await controller.runSync();
    assert.equal(client.calls.filter(([name]) => name === 'runSync').length, 0);
    assert.match(controller.notice.text, /Neon 尚未設定/);
});

test('backup create/verify and confirmed restore call Core', async () => {
    const { controller, client, hostCalls } = makeController();
    await controller.createBackup();
    assert.ok(client.calls.some(([name]) => name === 'createBackup'));
    assert.match(controller.notice.text, /已建立備份/);

    await controller.verifyBackup(BACKUP);
    assert.ok(client.calls.some(([name, called]) => name === 'verifyBackup' && called === BACKUP));
    assert.match(controller.notice.text, /備份驗證：ok/);

    await controller.restoreBackup(BACKUP);
    assert.ok(hostCalls.warnings.length >= 1, 'restore always asks for confirmation');
    assert.ok(client.calls.some(([name, called]) => name === 'restoreBackup' && called === BACKUP));
    assert.match(controller.notice.text, /已還原/);
});

test('cancelled restore never calls Core', async () => {
    const { controller, client } = makeController();
    controller.host.window.showWarningMessage = async () => '取消';
    await controller.restoreBackup(BACKUP);
    assert.equal(client.calls.filter(([name]) => name === 'restoreBackup').length, 0);
});
