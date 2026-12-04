const test = require('node:test');
const assert = require('node:assert');
const { makeTempDb } = require('./helpers/p15TestDb');
const { WorkerRegistry } = require('../src/services/worker/workerRegistry');
const { PermissionBroker } = require('../src/services/permissions/broker');

const OWNER = 'owner_p9_perm';
const OTHER = 'owner_p9_perm_other';
const POLICY = { ladder: [{ provider: 'local', model: 'test-model' }], fallback: 'deny' };

function makeWorker(workers, extra = {}) {
    return workers.register({
        ownerId: OWNER, name: `perm-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
        modelPolicy: POLICY, toolPermissions: ['read_file', 'write_file'], ...extra
    });
}

test.describe('P9.4 permission broker', () => {
    let ctx;
    let workers;
    let broker;
    test.beforeEach(() => {
        ctx = makeTempDb('p9-perm');
        workers = new WorkerRegistry({ db: ctx.db });
        broker = new PermissionBroker({ db: ctx.db, workers });
    });
    test.afterEach(() => ctx.cleanup());

    test('1. read may be automatic; write creates a pending request', async () => {
        const worker = makeWorker(workers);
        const read = await broker.authorize({ ownerId: OWNER, workerId: worker.workerId, toolName: 'read_file', riskLevel: 'read' });
        assert.strictEqual(read.allowed, true);
        assert.strictEqual(read.reason, 'READ_ALLOWED');
        const write = await broker.authorize({ ownerId: OWNER, workerId: worker.workerId, toolName: 'write_file', riskLevel: 'write' });
        assert.strictEqual(write.allowed, false);
        assert.strictEqual(write.pending, true);
        assert.ok(/^perm_[0-9a-f]{24}$/.test(write.requestId));
        const pending = broker.list(OWNER);
        assert.strictEqual(pending.length, 1);
        assert.strictEqual(pending[0].toolName, 'write_file');
        assert.throws(() => broker.get(write.requestId, OTHER), (err) => err.status === 404);
    });

    test('2. approval is owner scoped and remembered through worker permissions', async () => {
        const worker = workers.register({
            ownerId: OWNER, name: 'perm-remember', modelPolicy: POLICY, toolPermissions: ['read_file']
        });
        const request = broker._repos().permissions.create({
            ownerId: OWNER, workerId: worker.workerId, toolName: 'apply_patch', riskLevel: 'write'
        });
        await assert.rejects(broker.approve(request.requestId, OTHER), (err) => err.status === 404);
        const approved = await broker.approve(request.requestId, OWNER, { remember: true });
        assert.strictEqual(approved.status, 'approved');
        const after = workers.get(worker.workerId, OWNER);
        assert.ok(after.toolPermissions.includes('apply_patch'));
    });

    test('3. denial wins and cannot be replayed as approval', async () => {
        const worker = makeWorker(workers);
        const write = await broker.authorize({ ownerId: OWNER, workerId: worker.workerId, toolName: 'write_file', riskLevel: 'write' });
        const denied = await broker.deny(write.requestId, OWNER);
        assert.strictEqual(denied.status, 'denied');
        const view = await broker.waitForDecision(write.requestId, OWNER, 50);
        assert.strictEqual(view.status, 'denied');
        const approved = await broker.approve(write.requestId, OWNER);
        assert.strictEqual(approved.status, 'denied', 'decided requests must not be approved later');
    });

    test('4. expired requests fail closed and are swept', async () => {
        const worker = makeWorker(workers);
        const request = broker._repos().permissions.create({
            ownerId: OWNER, workerId: worker.workerId, toolName: 'write_file', riskLevel: 'write', ttlMs: 1
        });
        await new Promise((resolve) => setTimeout(resolve, 15));
        const swept = broker.expire(OWNER);
        assert.ok(swept >= 1);
        const row = broker.get(request.requestId, OWNER);
        assert.strictEqual(row.status, 'expired');
        const pending = broker.list(OWNER);
        assert.strictEqual(pending.length, 0);
    });

    test('5. Worker wildcard does not grant an operation outside its allow-list', async () => {
        const worker = makeWorker(workers, { toolPermissions: ['read_file'] });
        const out = await broker.authorize({ ownerId: OWNER, workerId: worker.workerId, toolName: 'shell', riskLevel: 'high' });
        assert.strictEqual(out.allowed, false);
        assert.strictEqual(out.reason, 'PERMISSION_REQUIRED');
        assert.strictEqual(out.requestId, null);
    });

    test('6. disabled workers are denied before any request is stored', async () => {
        const worker = makeWorker(workers);
        workers.disable(worker.workerId, OWNER);
        const out = await broker.authorize({ ownerId: OWNER, workerId: worker.workerId, toolName: 'write_file', riskLevel: 'write' });
        assert.strictEqual(out.allowed, false);
        assert.strictEqual(out.reason, 'PERMISSION_WORKER_DISABLED');
        assert.strictEqual(broker.list(OWNER).length, 0);
    });
});
