// P4: worker registration, capabilities, versions, enable/disable, permissions.
const test = require('node:test');
const assert = require('node:assert');
const { makeTempDb } = require('./helpers/p15TestDb');
const { WorkerRegistry } = require('../src/services/worker/workerRegistry');

const OWNER = 'owner_p4_workers';

function ladder() {
    return { ladder: [{ provider: 'fake', model: 'fake-model' }] };
}

test.describe('P4 worker registry', () => {
    let ctx;
    let registry;
    test.beforeEach(() => {
        ctx = makeTempDb('p4w');
        registry = new WorkerRegistry({ db: ctx.db });
    });
    test.afterEach(() => ctx.cleanup());

    test('1. register normalises capabilities, ladder order and version 1', () => {
        const worker = registry.register({
            ownerId: OWNER, name: 'coder', runtime: 'fake_runtime',
            taskTypes: ['coding', 'coding'], capabilities: ['code', 'review'],
            toolPermissions: ['read', 'write'],
            modelPolicy: { ladder: [{ provider: 'fake', model: 'fake-model', priority: 1 }] }
        });
        assert.match(worker.workerId, /^worker_[0-9a-f]{24}$/);
        assert.strictEqual(worker.version, 1);
        assert.strictEqual(worker.status, 'enabled');
        assert.deepStrictEqual(worker.taskTypes, ['coding']);
        assert.deepStrictEqual(worker.capabilities, ['code', 'review']);
        assert.strictEqual(worker.modelPolicy.ladder.length, 1);
        const versions = registry.versions(worker.workerId);
        assert.strictEqual(versions.length, 1);
        assert.strictEqual(versions[0].snapshot.name, 'coder');
    });

    test('2. invalid definitions are rejected before any row is written', () => {
        assert.throws(() => registry.register({ ownerId: OWNER, name: 'x', modelPolicy: { ladder: [] } }),
            (e) => e.code === 'VALIDATION_ERROR');
        assert.throws(() => registry.register({
            ownerId: OWNER, name: 'x',
            modelPolicy: { ladder: [{ provider: 'fake', model: 'a' }, { provider: 'fake', model: 'a' }] }
        }), (e) => e.code === 'VALIDATION_ERROR');
        assert.throws(() => registry.register({ ownerId: OWNER, name: 'x', runtime: 'BAD RUNTIME', modelPolicy: ladder() }),
            (e) => e.code === 'VALIDATION_ERROR');
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM workers').get().c, 0);
    });

    test('3. duplicate names conflict per owner but not across owners', () => {
        registry.register({ ownerId: OWNER, name: 'writer', modelPolicy: ladder() });
        assert.throws(() => registry.register({ ownerId: OWNER, name: 'writer', modelPolicy: ladder() }),
            (e) => e.code === 'CONFLICT');
        const other = registry.register({ ownerId: 'owner_other', name: 'writer', modelPolicy: ladder() });
        assert.strictEqual(other.ownerId, 'owner_other');
    });

    test('4. capability and task-type matching selects the right worker', () => {
        const coder = registry.register({
            ownerId: OWNER, name: 'coder', taskTypes: ['coding'], capabilities: ['code'], modelPolicy: ladder()
        });
        const reviewer = registry.register({
            ownerId: OWNER, name: 'reviewer', taskTypes: ['review'], capabilities: ['code', 'review'], modelPolicy: ladder()
        });
        assert.strictEqual(registry.findForTask(OWNER, { taskType: 'review' }).workerId, reviewer.workerId);
        assert.strictEqual(registry.findForTask(OWNER, { taskType: 'coding' }).workerId, coder.workerId);
        assert.strictEqual(registry.findForTask(OWNER, { taskType: 'coding', requiredCapabilities: ['review'] }), null);
        assert.strictEqual(registry.findForTask(OWNER, { taskType: 'review', requiredCapabilities: ['code', 'review'] }).workerId, reviewer.workerId);
        assert.strictEqual(registry.findForTask(OWNER, { taskType: 'unknown-type' }), null);
    });

    test('5. updates bump the version and keep immutable snapshots', () => {
        const worker = registry.register({
            ownerId: OWNER, name: 'evolving', capabilities: ['code'], modelPolicy: ladder()
        });
        const updated = registry.update(worker.workerId, OWNER, {
            expectedVersion: 1, capabilities: ['code', 'test'], modelPolicy: ladder()
        });
        assert.strictEqual(updated.version, 2);
        assert.deepStrictEqual(updated.capabilities, ['code', 'test']);
        const versions = registry.versions(worker.workerId);
        assert.strictEqual(versions.length, 2);
        const v1 = versions.find(v => v.version === 1);
        assert.deepStrictEqual(v1.snapshot.capabilities, ['code']);
        assert.throws(() => registry.update(worker.workerId, OWNER, { expectedVersion: 1, capabilities: [] }),
            (e) => e.code === 'CONFLICT');
    });

    test('6. disable removes a worker from selection and enable restores it', () => {
        const worker = registry.register({ ownerId: OWNER, name: 'pausable', taskTypes: ['general'], modelPolicy: ladder() });
        registry.disable(worker.workerId, OWNER);
        assert.strictEqual(registry.findForTask(OWNER, { taskType: 'general' }), null);
        assert.strictEqual(registry.list(OWNER, { status: 'enabled' }).length, 0);
        registry.enable(worker.workerId, OWNER);
        assert.ok(registry.findForTask(OWNER, { taskType: 'general' }));
    });

    test('7. owner isolation applies to reads and writes', () => {
        const worker = registry.register({ ownerId: OWNER, name: 'private', modelPolicy: ladder() });
        assert.throws(() => registry.get(worker.workerId, 'owner_other'), (e) => e.code === 'NOT_FOUND');
        assert.throws(() => registry.update(worker.workerId, 'owner_other', { description: 'x' }), (e) => e.code === 'NOT_FOUND');
        assert.strictEqual(registry.list('owner_other').length, 0);
    });

    test('8. tools are allow-listed (no implicit permissions)', () => {
        const worker = registry.register({
            ownerId: OWNER, name: 'limited', toolPermissions: ['read'], modelPolicy: ladder()
        });
        assert.strictEqual(registry.assertToolAllowed(worker, 'read'), true);
        assert.throws(() => registry.assertToolAllowed(worker, 'shell'), (e) => e.code === 'VALIDATION_ERROR');
        assert.deepStrictEqual(registry.allowedTools(worker), ['read']);
        assert.strictEqual(registry.findForTask(OWNER, { taskType: 'general', tool: 'shell' }), null);
    });

    test('9. unknown fields are rejected instead of silently stored', () => {
        const worker = registry.register({ ownerId: OWNER, name: 'strict', modelPolicy: ladder() });
        assert.throws(() => registry.update(worker.workerId, OWNER, { model: 'gpt-4o' }),
            (e) => e.code === 'VALIDATION_ERROR');
    });
});
