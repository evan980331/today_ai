// P10 — Computer tab: sessions, approvals, controls, kill switch, artifacts.
const test = require('node:test');
const assert = require('node:assert');
const { CometController } = require('../src/controller');
const { validateMessage } = require('../src/messages');

const SESSION = `csess_${'a'.repeat(24)}`;
const ACTION = `cact_${'b'.repeat(24)}`;
const ARTIFACT = `cart_${'c'.repeat(24)}`;
const TASK = `task_${'d'.repeat(24)}`;
const WORKER = `worker_${'e'.repeat(24)}`;

function makeStore() {
    const map = new Map();
    return { get: (k, d) => (map.has(k) ? map.get(k) : d), update: async (k, v) => { map.set(k, v); }, delete: async (k) => { map.delete(k); } };
}

function makeHost({ confirm = '核准一次' } = {}) {
    const calls = { warnings: [] };
    return {
        calls,
        host: {
            workspace: {
                name: 'demo', workspaceFolders: [],
                getConfiguration: () => ({
                    get: (k, d) => (k === 'coreUrl' ? 'http://127.0.0.1:3000'
                        : (k === 'refreshIntervalSeconds' ? 0 : d)),
                    update: async () => {}
                })
            },
            window: {
                showWarningMessage: async (message) => { calls.warnings.push(message); return confirm; },
                showErrorMessage: () => {}, showInformationMessage: () => {},
                showInputBox: async () => null, showQuickPick: async (items) => items[0]
            },
            Uri: { parse: (v) => ({ value: v }) },
            ConfigurationTarget: { Global: 1 }
        }
    };
}

function session(overrides = {}) {
    return {
        sessionId: SESSION, taskId: TASK, workerId: WORKER, driver: 'fake_browser', driverKind: 'browser',
        status: 'awaiting_approval', nextIndex: 1, maxSteps: 3, lastError: null, createdAt: '2026-12-04T00:00:00Z',
        ...overrides
    };
}

function action(overrides = {}) {
    return {
        actionId: ACTION, seq: 1, type: 'browser.click', risk: 'high', target: '#submit',
        status: 'awaiting_approval', approvalFingerprint: 'f'.repeat(64), approvalRequestId: `perm_${'a'.repeat(24)}`,
        ...overrides
    };
}

function makeClient() {
    const calls = [];
    return {
        calls, setCookie() {}, setBaseUrl() {},
        async computerDrivers() {
            calls.push(['computerDrivers']);
            return {
                drivers: [{ name: 'fake_browser', kind: 'browser', capabilities: {} }],
                health: [{ driver: 'fake_browser', kind: 'browser', available: true }, { driver: 'windows_desktop', kind: 'desktop', available: false, reason: 'real_input_disabled' }]
            };
        },
        async listComputerSessions() { calls.push(['listComputerSessions']); return { sessions: [session()] }; },
        async getComputerSession(id) {
            calls.push(['getComputerSession', id]);
            return {
                session: session(), actions: [action()],
                artifacts: [{ artifactId: ARTIFACT, kind: 'screenshot', bytes: 68, sha256: 'a'.repeat(64), contentType: 'image/png' }],
                checkpoint: { resumable: true }, recoverable: true,
                killSwitch: { engaged: false }
            };
        },
        async computerKillSwitch() { calls.push(['computerKillSwitch']); return { engaged: false }; },
        async computerSessionControl(id, control) { calls.push(['computerSessionControl', id, control]); return { session: session({ status: control === 'cancel' ? 'cancelled' : 'running' }) }; },
        async approveComputerAction(id) { calls.push(['approveComputerAction', id]); return { approved: true }; },
        async denyComputerAction(id) { calls.push(['denyComputerAction', id]); return { session: session({ status: 'failed' }) }; },
        async computerArtifact(id, content) { calls.push(['computerArtifact', id, content]); return { artifact: { artifactId: id, contentType: 'image/png', kind: 'screenshot' }, contentBase64: 'iVBORw0KGgo=' }; },
        async setComputerKillSwitch(engaged, reason) { calls.push(['setComputerKillSwitch', engaged, reason]); return { engaged }; }
    };
}

function makeController({ host = makeHost().host, client = makeClient() } = {}) {
    const controller = new CometController({
        context: { secrets: makeStore(), workspaceState: makeStore(), globalState: makeStore() },
        host, clientFactory: () => client
    });
    controller.connected = true;
    controller.client = client;
    const posted = [];
    controller.setProviders({ sidebar: { postMessage: (message) => posted.push(message) } });
    return { controller, client, posted };
}

test('1. computer messages are allowlisted, bounded and carry no owner', () => {
    assert.deepStrictEqual(validateMessage({ type: 'computer/refresh' }), { type: 'computer/refresh' });
    assert.deepStrictEqual(
        validateMessage({ type: 'computer/control', sessionId: SESSION, action: 'pause', ownerId: 'attacker' }),
        { type: 'computer/control', sessionId: SESSION, action: 'pause' }
    );
    assert.strictEqual(validateMessage({ type: 'computer/control', sessionId: SESSION, action: 'shell' }), null);
    assert.strictEqual(validateMessage({ type: 'computer/control', sessionId: 'csess_zz', action: 'start' }), null);
    assert.strictEqual(validateMessage({ type: 'computer/decide', actionId: ACTION, decision: 'maybe' }), null);
    assert.strictEqual(validateMessage({ type: 'computer/killswitch', engaged: 'yes' }), null);
    assert.strictEqual(validateMessage({ type: 'computer/artifact', artifactId: '../secret' }), null);
    assert.deepStrictEqual(validateMessage({ type: 'computer/killswitch', engaged: true, reason: 'x'.repeat(500) }), { type: 'computer/killswitch', engaged: true, reason: null });
});

test('2. refresh exposes drivers, sessions and the selected session detail', async () => {
    const { controller } = makeController();
    await controller.refreshComputer({ silent: false });
    const state = controller.buildState().computer;
    assert.strictEqual(state.drivers.health.length, 2);
    assert.strictEqual(state.sessions[0].sessionId, SESSION);
    assert.strictEqual(state.selectedSessionId, SESSION);
    assert.strictEqual(state.detail.actions[0].risk, 'high');
    assert.strictEqual(state.detail.artifacts[0].kind, 'screenshot');
    assert.strictEqual(state.killSwitch.engaged, false);
    assert.ok(!JSON.stringify(state).includes('super-secret'));
});

test('3. approving a computer action needs an explicit modal confirmation', async () => {
    const { host, calls } = makeHost({ confirm: '取消' });
    const { controller, client } = makeController({ host });
    await controller.decideComputerAction({ actionId: ACTION, decision: 'approve' });
    assert.ok(calls.warnings[0].includes('核准'));
    assert.strictEqual(client.calls.some(([name]) => name === 'approveComputerAction'), false);

    const second = makeHost({ confirm: '核准一次' });
    const ctrl2 = makeController({ host: second.host });
    await ctrl2.controller.decideComputerAction({ actionId: ACTION, decision: 'approve' });
    assert.ok(ctrl2.client.calls.some(([name, id]) => name === 'approveComputerAction' && id === ACTION));
});

test('4. denying and controlling a session call the exact endpoints', async () => {
    const { controller, client } = makeController();
    await controller.decideComputerAction({ actionId: ACTION, decision: 'deny' });
    assert.ok(client.calls.some(([name, id]) => name === 'denyComputerAction' && id === ACTION));
    for (const control of ['start', 'pause', 'resume', 'cancel', 'recover']) {
        await controller.controlComputerSession(SESSION, control);
    }
    const controls = client.calls.filter(([name]) => name === 'computerSessionControl').map(([, , c]) => c);
    assert.deepStrictEqual(controls, ['start', 'pause', 'resume', 'cancel', 'recover']);
});

test('5. the kill switch needs confirmation before it is engaged', async () => {
    const { host } = makeHost({ confirm: '取消' });
    const { controller, client } = makeController({ host });
    await controller.setComputerKillSwitch(true);
    assert.strictEqual(client.calls.some(([name]) => name === 'setComputerKillSwitch'), false);

    const ok = makeHost({ confirm: '啟動' });
    const ctrl2 = makeController({ host: ok.host });
    await ctrl2.controller.setComputerKillSwitch(true, 'incident');
    assert.ok(ctrl2.client.calls.some(([name, engaged]) => name === 'setComputerKillSwitch' && engaged === true));
});

test('6. an image artifact is previewed as a data URL, never written to state', async () => {
    const { controller, posted } = makeController();
    await controller.openComputerArtifact(ARTIFACT);
    const message = posted.find((m) => m.type === 'computer/artifact');
    assert.ok(message);
    assert.ok(message.dataUrl.startsWith('data:image/png;base64,'));
    assert.ok(!JSON.stringify(controller.buildState()).includes('base64'));
});

test('7. a non-image artifact is not downloaded into the webview', async () => {
    const client = makeClient();
    client.computerArtifact = async () => ({ artifact: { artifactId: ARTIFACT, contentType: 'application/pdf', kind: 'download' }, contentBase64: 'AAAA' });
    const { controller, posted } = makeController({ client });
    await controller.openComputerArtifact(ARTIFACT);
    assert.strictEqual(posted.some((m) => m.type === 'computer/artifact'), false);
    assert.match(controller.notice.text, /僅顯示中繼資料/);
});
