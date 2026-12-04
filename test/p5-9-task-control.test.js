// P5.9 owner-scoped Task control (pause / resume / cancel) used by the IDE.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { makeTempDb } = require('./helpers/p15TestDb');
const { WorkspaceRepoService } = require('../src/services/workspaceRepoService');
const { TaskControlService } = require('../src/services/taskControlService');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');

const OWNER = 'owner_p59_control';
const OTHER = 'owner_p59_other';

test.describe('P5.9 task control', () => {
    let ctx;
    let root;
    let previousRoot;
    let workspaceId;
    let projectId;
    let calls;
    let control;

    function seedTask(status = 'pending') {
        return withUnitOfWork((repos) => repos.tasks.createRich({
            taskId: `task_${crypto.randomBytes(12).toString('hex')}`,
            projectId,
            ownerId: OWNER,
            workspaceId,
            title: 'control task',
            goal: 'control task',
            status,
            metadata: { runtime: 'fake_runtime', taskType: 'general' }
        }), { db: ctx.db });
    }

    test.beforeEach(async () => {
        ctx = makeTempDb('p59ctl');
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'comet-p59-ctl-')));
        previousRoot = process.env.WORKSPACE_ROOT;
        process.env.WORKSPACE_ROOT = root;
        const repo = new WorkspaceRepoService({ db: ctx.db, logger: { warn() {} } });
        const provisioned = await repo.provisionProject({ ownerId: OWNER, name: 'Control' });
        workspaceId = provisioned.workspaceId;
        projectId = provisioned.projectId;
        calls = [];
        control = new TaskControlService({
            db: ctx.db,
            dispatch: { dispatchTask: async (args) => { calls.push(args); return { status: 'queued' }; } },
            logger: { warn() {} }
        });
    });

    test.afterEach(() => {
        if (previousRoot === undefined) delete process.env.WORKSPACE_ROOT;
        else process.env.WORKSPACE_ROOT = previousRoot;
        ctx.cleanup();
        try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows lock */ }
    });

    test('1. pause moves a pending Task to paused and is idempotent', async () => {
        const task = seedTask();
        const out = await control.pause({ ownerId: OWNER, taskId: task.taskId });
        assert.strictEqual(out.task.status, 'paused');
        const again = await control.pause({ ownerId: OWNER, taskId: task.taskId });
        assert.strictEqual(again.alreadyPaused, true);
    });

    test('2. resume requires paused, moves to running and re-dispatches', async () => {
        const task = seedTask();
        await assert.rejects(
            () => control.resume({ ownerId: OWNER, taskId: task.taskId }),
            (error) => error.status === 409 && error.code === 'TASK_NOT_PAUSED'
        );
        await control.pause({ ownerId: OWNER, taskId: task.taskId });
        const out = await control.resume({ ownerId: OWNER, taskId: task.taskId });
        assert.strictEqual(out.task.status, 'running');
        assert.deepStrictEqual(calls, [{ taskId: task.taskId, ownerId: OWNER, wait: false }]);
    });

    test('3. cancel is terminal, idempotent in effect and blocks later control', async () => {
        const task = seedTask();
        const out = await control.cancel({ ownerId: OWNER, taskId: task.taskId });
        assert.strictEqual(out.task.status, 'cancelled');
        await assert.rejects(
            () => control.cancel({ ownerId: OWNER, taskId: task.taskId }),
            (error) => error.status === 409 && error.code === 'TASK_TERMINAL'
        );
        await assert.rejects(
            () => control.pause({ ownerId: OWNER, taskId: task.taskId }),
            (error) => error.status === 409 && error.code === 'TASK_TERMINAL'
        );
    });

    test('4. another owner gets 404 and can never read or control the Task', async () => {
        const task = seedTask();
        await assert.rejects(
            () => control.pause({ ownerId: OTHER, taskId: task.taskId }),
            (error) => error.status === 404 && error.code === 'TASK_NOT_FOUND'
        );
        await assert.rejects(
            () => control.cancel({ ownerId: OTHER, taskId: task.taskId }),
            (error) => error.status === 404
        );
    });

    test('5. invalid task ids are rejected before any lookup', async () => {
        await assert.rejects(
            () => control.pause({ ownerId: OWNER, taskId: '../escape' }),
            (error) => error.status === 400 && error.code === 'TASK_INVALID'
        );
    });
});
