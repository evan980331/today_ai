const test = require('node:test');
const assert = require('node:assert');
const { makeP10Env } = require('./helpers/p10Fixtures');
const { createComputerUseRuntime } = require('../src/services/computer/computerUseRuntime');
const { RuntimeRegistry } = require('../src/services/engine/runtimeAdapter');
const { BUILTINS } = require('../src/services/worker/driverRegistry');
const { WorkerOrchestrator } = require('../src/services/worker/workerOrchestrator');

test.describe('P10.6 orchestrator integration', () => {
    let env;
    test.beforeEach(() => { env = makeP10Env('p10-orch'); });
    test.afterEach(() => env.cleanup());

    test('1. computer_use is a declared worker driver and a registrable runtime', async () => {
        assert.ok(BUILTINS.some((b) => b.driver === 'computer_use'));
        const registry = new RuntimeRegistry([]);
        const runtime = createComputerUseRuntime({ db: env.ctx.db });
        registry.register(runtime);
        assert.strictEqual(registry.has('computer_use'), true);
        assert.strictEqual(registry.get('computer_use').capabilities.computerUse, true);
        assert.strictEqual((await registry.get('computer_use').probe()).available, true);
    });

    test('2. the WorkerOrchestrator engine dispatches the computer runtime by name', () => {
        const orchestrator = new WorkerOrchestrator({ db: env.ctx.db, logger: null });
        assert.strictEqual(orchestrator.engine.runtimes.has('computer_use'), true);
        const listed = orchestrator.engine.runtimes.list().map((r) => r.name);
        assert.ok(listed.includes('computer_use'));
    });

    test('3. a task with a structured computer plan runs to completion through the runtime', async () => {
        const task = env.makeTask({
            computerPlan: {
                driver: 'fake_browser',
                scope: { domains: ['example.test'] },
                steps: [
                    { type: 'browser.navigate', url: 'https://example.test/app' },
                    { type: 'browser.screenshot' }
                ]
            }
        });
        const runtime = createComputerUseRuntime({ db: env.ctx.db, artifactsBaseDir: env.artifactsDir });
        const events = [];
        const out = await runtime.run({
            task, ownerId: env.owner, workerId: env.worker.workerId,
            onEvent: (event) => events.push(event)
        });
        assert.strictEqual(out.outcome, 'completed');
        assert.ok(out.sessionId);
        assert.ok(events.some((e) => e.type === 'runtime_started'));

        const view = env.services.sessions.view(out.sessionId, env.owner);
        assert.strictEqual(view.session.status, 'completed');
        assert.strictEqual(view.session.taskId, task.taskId);
        assert.strictEqual(view.artifacts.length, 1);
    });

    test('4. a runtime request without a plan fails closed, never improvising actions', async () => {
        const task = env.makeTask({});
        const runtime = createComputerUseRuntime({ db: env.ctx.db });
        const out = await runtime.run({ task, ownerId: env.owner, workerId: env.worker.workerId });
        assert.strictEqual(out.outcome, 'failed');
        assert.strictEqual(out.error.code, 'COMPUTER_PLAN_REQUIRED');
    });

    test('5. the runtime refuses a task owned by someone else', async () => {
        const task = env.makeTask({
            computerPlan: { steps: [{ type: 'browser.screenshot' }] }
        });
        const runtime = createComputerUseRuntime({ db: env.ctx.db });
        const out = await runtime.run({ task, ownerId: env.other, workerId: env.worker.workerId });
        assert.strictEqual(out.outcome, 'failed');
        assert.strictEqual(out.error.code, 'COMPUTER_TASK_NOT_FOUND');
    });
});
