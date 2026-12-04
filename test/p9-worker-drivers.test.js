const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { makeTempDb } = require('./helpers/p15TestDb');
const { WorkerRegistry } = require('../src/services/worker/workerRegistry');
const { WorkerDriverRegistry, validateDriver } = require('../src/services/worker/driverRegistry');

const OWNER = 'owner_p9_drivers';
const FIXTURE = path.join(__dirname, 'fixtures', 'mock-acp-agent.js');
const POLICY = { ladder: [{ provider: 'local', model: 'test-model' }], fallback: 'deny' };

test.describe('P9.3 worker driver registry', () => {
    let ctx;
    let workers;
    test.beforeEach(() => {
        ctx = makeTempDb('p9-drivers');
        workers = new WorkerRegistry({ db: ctx.db });
    });
    test.afterEach(() => ctx.cleanup());

    test('1. native worker gets an implicit native binding', () => {
        const worker = workers.register({ ownerId: OWNER, name: 'native-one', runtime: 'fake_runtime', modelPolicy: POLICY });
        assert.strictEqual(worker.driver.kind, 'native');
        assert.strictEqual(worker.driver.driver, 'fake_runtime');
        const drivers = new WorkerDriverRegistry({ db: ctx.db }).list(OWNER);
        assert.strictEqual(drivers.bindings.length, 1);
        assert.ok(drivers.builtins.some((item) => item.kind === 'acp'));
        assert.ok(drivers.allowedExecutables.includes('node'));
    });

    test('2. ACP binding requires an allow-listed executable and no shell string', () => {
        assert.throws(
            () => validateDriver({ kind: 'acp', driver: 'stdio', command: 'bash' }),
            (err) => ['WORKER_DRIVER_NOT_ALLOWED', 'ACP_COMMAND_NOT_ALLOWED'].includes(err.code)
        );
        assert.throws(
            () => validateDriver({ kind: 'native', driver: 'fake_runtime', command: 'node' }),
            (err) => err.code === 'WORKER_DRIVER_INVALID'
        );
        const binding = validateDriver({
            kind: 'acp', driver: 'stdio', command: process.execPath,
            args: [FIXTURE], envKeys: ['MOCK_ACP_MODE']
        });
        assert.strictEqual(binding.kind, 'acp');
        assert.strictEqual(binding.command, process.execPath);
    });

    test('3. switching driver bumps worker version and runtime becomes acp', () => {
        const worker = workers.register({ ownerId: OWNER, name: 'switch-me', runtime: 'fake_runtime', modelPolicy: POLICY });
        const before = workers.get(worker.workerId, OWNER);
        const updated = workers.update(worker.workerId, OWNER, {
            runtime: 'opencode',
            driver: { kind: 'acp', driver: 'stdio', command: process.execPath, args: [FIXTURE] }
        });
        assert.strictEqual(updated.runtime, 'acp');
        assert.strictEqual(updated.driver.kind, 'acp');
        assert.ok(updated.version > before.version);
        assert.throws(
            () => workers.update(worker.workerId, OWNER, { runtime: 'fake_runtime' }),
            (err) => /requires a driver binding/.test(err.message)
        );
    });

    test('4. native probe is offline and records health', async () => {
        const worker = workers.register({ ownerId: OWNER, name: 'probe-native', modelPolicy: POLICY });
        const out = await workers.probe(worker.workerId, OWNER);
        assert.strictEqual(out.available, true);
        assert.strictEqual(out.native, true);
        const health = workers.health(worker.workerId, OWNER);
        assert.strictEqual(health[0].status, 'ready');
    });

    test('5. ACP probe starts the deterministic mock agent', async () => {
        const worker = workers.register({
            ownerId: OWNER, name: 'probe-acp', modelPolicy: POLICY,
            driver: { kind: 'acp', driver: 'stdio', command: process.execPath, args: [FIXTURE], envKeys: ['MOCK_ACP_MODE'] }
        });
        const out = await workers.probe(worker.workerId, OWNER);
        assert.strictEqual(out.available, true, out.reason || 'probe failed');
        assert.strictEqual(out.protocolVersion, 1);
        assert.strictEqual(out.agent.name, 'mock-acp');
    });
});
