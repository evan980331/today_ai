// P10.9 Windows desktop adapter: UIA action surface, focus guard, artifact
// conversion and fail-closed consent. No PowerShell process is spawned; a stub
// execFile captures the exact command instead.
const test = require('node:test');
const assert = require('node:assert');
const { normalizeAction, riskOf } = require('../src/services/computer/actionSchema');
const { WindowsDesktopDriver } = require('../src/services/computer/drivers/windowsDesktopDriver');
const { createFakeDesktopDriver } = require('../src/services/computer/drivers/fakeDesktopDriver');

function stubExec({ result = { ok: true, state: {} } } = {}) {
    const calls = [];
    const fn = (file, args, options, callback) => {
        const stdin = { on() {}, end: (payload) => { calls[calls.length - 1].payload = JSON.parse(payload); } };
        calls.push({ file, args, options, stdin });
        setImmediate(() => callback(null, JSON.stringify(result)));
        return { stdin };
    };
    return { fn, calls };
}

const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
    'base64'
);

test.describe('P10.9 Windows UIA adapter', () => {
    test('1. the new desktop actions validate and classify risk correctly', () => {
        assert.strictEqual(normalizeAction({ type: 'desktop.list_windows' }).risk, 'read');
        assert.strictEqual(normalizeAction({ type: 'desktop.uia_find', automationId: 'nameBox' }).risk, 'read');
        assert.strictEqual(normalizeAction({ type: 'desktop.uia_tree', depth: 3 }).risk, 'read');
        const invoke = normalizeAction({ type: 'desktop.uia_invoke', name: 'Save' });
        assert.strictEqual(invoke.risk, 'write');
        assert.strictEqual(invoke.target, 'Save');
        assert.strictEqual(normalizeAction({ type: 'desktop.uia_invoke', automationId: 'saveButton' }).target, 'uia:saveButton');
        assert.strictEqual(riskOf({ type: 'desktop.uia_invoke', args: { name: 'Delete account' } }), 'high');
        assert.strictEqual(normalizeAction({
            type: 'desktop.uia_set_value', automationId: 'nameBox', value: 'x'
        }).risk, 'write');
        assert.throws(() => normalizeAction({ type: 'desktop.uia_set_value', automationId: 'x' }), /requires value/);
    });

    test('2. real input is disabled unless allowRealInput and a consent token are set', async () => {
        const { fn, calls } = stubExec();
        const driver = new WindowsDesktopDriver({ execFileFn: fn });
        const out = await driver.execute({ type: 'desktop.click', args: { x: 1, y: 2, windowTitle: 'W' } });
        assert.strictEqual(out.code, 'COMPUTER_REAL_INPUT_DISABLED');
        assert.strictEqual(calls.length, 0);
        const probe = await driver.probe();
        assert.strictEqual(probe.available, false);
    });

    test('3. input actions require an explicit windowTitle before any process starts', async () => {
        const { fn, calls } = stubExec();
        const driver = new WindowsDesktopDriver({ allowRealInput: true, consentToken: 'local-consent', execFileFn: fn });
        for (const action of [
            { type: 'desktop.click', args: { x: 1, y: 2 } },
            { type: 'desktop.type', args: { text: 'secret' } },
            { type: 'desktop.key', args: { key: 'ENTER' } },
            { type: 'desktop.scroll', args: { delta: -120 } },
            { type: 'desktop.uia_invoke', args: { name: 'Save' } },
            { type: 'desktop.uia_set_value', args: { name: 'Box', value: 'v' } }
        ]) {
            const out = await driver.execute(action);
            assert.strictEqual(out.ok, false, action.type);
            assert.strictEqual(out.code, 'COMPUTER_FOCUS_REQUIRED', action.type);
        }
        assert.strictEqual(calls.length, 0, 'no PowerShell process may be spawned without a target window');
    });

    test('4. a command is sent with the consent token and a hard timeout', async () => {
        const { fn, calls } = stubExec();
        const driver = new WindowsDesktopDriver({
            allowRealInput: true, consentToken: 'local-consent', execFileFn: fn, timeoutMs: 1234
        });
        const out = await driver.execute({ type: 'desktop.uia_find', args: { title: 'W', name: 'Save' } });
        assert.strictEqual(out.ok, true);
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].file, 'powershell.exe');
        assert.ok(calls[0].args.includes('-NonInteractive'));
        assert.strictEqual(calls[0].options.timeout, 1234);
        assert.deepStrictEqual(calls[0].payload, {
            consent: 'local-consent', action: 'desktop.uia_find', args: { title: 'W', name: 'Save' }
        });
    });

    test('5. a screenshot base64 becomes a bounded artifact buffer', async () => {
        const { fn } = stubExec({ result: { ok: true, state: { width: 1, height: 1 }, data: { base64: PNG.toString('base64') } } });
        const driver = new WindowsDesktopDriver({ allowRealInput: true, consentToken: 'local-consent', execFileFn: fn });
        const out = await driver.execute({ type: 'desktop.screenshot', args: { title: 'W' } });
        assert.strictEqual(out.ok, true);
        assert.ok(Buffer.isBuffer(out.data.artifact.buffer));
        assert.deepStrictEqual(out.data.artifact.buffer, PNG);
        assert.strictEqual(out.data.base64, undefined);
    });

    test('6. driver errors are passed through, never treated as success', async () => {
        const { fn } = stubExec({ result: { ok: false, code: 'COMPUTER_FOCUS_MISMATCH', message: 'wrong window' } });
        const driver = new WindowsDesktopDriver({ allowRealInput: true, consentToken: 'local-consent', execFileFn: fn });
        const out = await driver.execute({ type: 'desktop.type', args: { text: 'x', windowTitle: 'W' } });
        assert.strictEqual(out.ok, false);
        assert.strictEqual(out.code, 'COMPUTER_FOCUS_MISMATCH');
    });

    test('7. fork gives every session its own adapter instance', () => {
        const driver = new WindowsDesktopDriver({ allowRealInput: true, consentToken: 'local-consent', execFileFn: stubExec().fn });
        const forked = driver.fork();
        assert.notStrictEqual(forked, driver);
        assert.strictEqual(forked.canDriveRealInput(), true);
    });

    test('8. the fake desktop driver covers the UIA surface used by plans', async () => {
        const fake = createFakeDesktopDriver();
        assert.strictEqual((await fake.execute({ type: 'desktop.list_windows', args: {} })).ok, true);
        const found = await fake.execute({ type: 'desktop.uia_find', args: { automationId: 'nameBox' } });
        assert.strictEqual(found.state.count, 1);
        const set = await fake.execute({ type: 'desktop.uia_set_value', args: { automationId: 'nameBox', value: 'abc' } });
        assert.strictEqual(set.state.value, 'abc');
        assert.strictEqual(fake.state.values.nameBox, 'abc');
        const invoked = await fake.execute({ type: 'desktop.uia_invoke', args: { automationId: 'saveButton' } });
        assert.strictEqual(invoked.state.invoked, true);
        assert.deepStrictEqual(fake.state.invoked, ['saveButton']);
        assert.strictEqual((await fake.execute({ type: 'desktop.uia_find', args: { name: 'missing' } })).code, 'COMPUTER_ELEMENT_NOT_FOUND');
    });
});
