// P5.9 HTTP contract used by the VS Code UI: Stella chat, conversations,
// task control, workspace resolution, native diff contents and artifact reads.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const express = require('express');
const { makeTempDb } = require('./helpers/p15TestDb');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');
const { WorkspaceRepoService } = require('../src/services/workspaceRepoService');
const { WorkspaceService } = require('../src/services/workspaceService');
const { SqliteWorkspaceStore } = require('../src/services/sqliteStorageAdapters');
const { StellaChatService } = require('../src/services/stella/stellaChatService');
const { TaskControlService } = require('../src/services/taskControlService');
const stellaRouter = require('../src/routes/stella');
const taskControlRouter = require('../src/routes/taskControl');
const codingRouter = require('../src/routes/coding');
const changeProposalsRouter = require('../src/routes/changeProposals');

const OWNER = 'owner_p59_api';
const OTHER = 'owner_p59_other';

function git(args, cwd) {
    return execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' });
}

function initRepo(root) {
    git(['init', '--initial-branch=main', '.'], root);
    fs.writeFileSync(path.join(root, 'README.md'), 'original\n');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'node ok.js' } }));
    fs.writeFileSync(path.join(root, 'ok.js'), 'process.exit(0);\n');
    git(['add', 'README.md', 'package.json', 'ok.js'], root);
    git(['-c', 'user.email=test@example.com', '-c', 'user.name=Comet', 'commit', '-m', 'init'], root);
}

async function startApp(db, overrides = {}) {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        req.user = { username: req.headers['x-owner'] || OWNER };
        next();
    });
    app.set('sqliteDb', db);
    if (overrides.stella) app.set('stellaChatService', overrides.stella);
    if (overrides.control) app.set('taskControlService', overrides.control);
    app.use('/api', changeProposalsRouter);
    app.use('/api', codingRouter);
    app.use('/api', taskControlRouter);
    app.use('/api', stellaRouter);
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const call = async (method, p, body, owner) => {
        const res = await fetch(`http://127.0.0.1:${port}${p}`, {
            method,
            headers: {
                accept: 'application/json',
                ...(body ? { 'content-type': 'application/json' } : {}),
                ...(owner ? { 'x-owner': owner } : {})
            },
            body: body ? JSON.stringify(body) : undefined
        });
        return { status: res.status, body: await res.json().catch(() => null) };
    };
    return { server, call };
}

test.describe('P5.9 Stella HTTP API', () => {
    let ctx;
    let root;
    let source;
    let previousRoot;
    let server;
    let call;
    let workspaceId;
    let projectId;
    let chat;
    let control;
    let taskId;

    test.beforeEach(async () => {
        ctx = makeTempDb('p59api');
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'comet-p59-api-')));
        source = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'comet-p59-apisrc-')));
        previousRoot = process.env.WORKSPACE_ROOT;
        process.env.WORKSPACE_ROOT = root;
        initRepo(source);
        const repo = new WorkspaceRepoService({ db: ctx.db, logger: { warn() {} } });
        const provisioned = await repo.provisionProject({ ownerId: OWNER, name: 'API' });
        workspaceId = provisioned.workspaceId;
        projectId = provisioned.projectId;
        fs.writeFileSync(path.join(provisioned.rootPath, 'README.md'), 'api original\n');
        const wsService = new WorkspaceService(new SqliteWorkspaceStore(ctx.db));
        chat = new StellaChatService({
            db: ctx.db,
            workspaces: wsService,
            dispatch: { dispatchTask: async () => ({ status: 'queued' }) },
            logger: { warn() {} }
        });
        control = new TaskControlService({
            db: ctx.db,
            dispatch: { dispatchTask: async () => ({ status: 'queued' }) },
            logger: { warn() {} }
        });
        ({ server, call } = await startApp(ctx.db, { stella: chat, control }));
        const task = withUnitOfWork((repos) => repos.tasks.createRich({
            taskId: `task_${crypto.randomBytes(12).toString('hex')}`,
            projectId,
            ownerId: OWNER,
            workspaceId,
            title: 'api task',
            goal: 'api task',
            status: 'pending',
            metadata: { runtime: 'fake_runtime', taskType: 'general' }
        }), { db: ctx.db });
        taskId = task.taskId;
    });

    test.afterEach(async () => {
        if (server) await new Promise((resolve) => server.close(resolve));
        if (previousRoot === undefined) delete process.env.WORKSPACE_ROOT;
        else process.env.WORKSPACE_ROOT = previousRoot;
        ctx.cleanup();
        try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows lock */ }
        try { fs.rmSync(source, { recursive: true, force: true }); } catch { /* windows lock */ }
    });

    test('1. chat creates a Task, conversation history is owner scoped over HTTP', async () => {
        const first = await call('POST', '/api/stella/chat', {
            message: '建立任務：修正 README',
            workspaceId
        });
        assert.strictEqual(first.status, 200, JSON.stringify(first.body));
        const conversationId = first.body.conversation.conversationId;
        // P5.18: Auto mode dispatches on creation, so the reply links the Task
        // and reports the dispatch attempt instead of asking for a second click.
        assert.match(first.body.reply.text, /派遣模式：Auto/);
        assert.ok(first.body.reply.actions.some((a) => a.type === 'open_task'));

        const list = await call('GET', '/api/stella/conversations');
        assert.strictEqual(list.status, 200);
        assert.strictEqual(list.body.conversations.length, 1);

        const messages = await call('GET', `/api/stella/conversations/${conversationId}/messages`);
        assert.strictEqual(messages.status, 200);
        assert.strictEqual(messages.body.messages.length, 2);

        const foreign = await call('GET', `/api/stella/conversations/${conversationId}/messages`, null, OTHER);
        assert.strictEqual(foreign.status, 404);
        const foreignChat = await call('POST', '/api/stella/chat', {
            message: '你好', conversationId, workspaceId
        }, OTHER);
        assert.strictEqual(foreignChat.status, 404);
    });

    test('2. chat rejects empty messages and invalid limits', async () => {
        assert.strictEqual((await call('POST', '/api/stella/chat', { message: '' })).status, 400);
        assert.strictEqual((await call('GET', '/api/stella/conversations?limit=0')).status, 400);
        assert.strictEqual((await call('GET', '/api/stella/conversations?limit=abc')).status, 400);
    });

    test('3. task control endpoints pause, resume and cancel with owner isolation', async () => {
        const paused = await call('POST', `/api/tasks/${taskId}/pause`, {});
        assert.strictEqual(paused.status, 200, JSON.stringify(paused.body));
        assert.strictEqual(paused.body.task.status, 'paused');
        const resumed = await call('POST', `/api/tasks/${taskId}/resume`, {});
        assert.strictEqual(resumed.status, 200);
        assert.strictEqual(resumed.body.task.status, 'running');
        const foreign = await call('POST', `/api/tasks/${taskId}/cancel`, {}, OTHER);
        assert.strictEqual(foreign.status, 404);
        const cancelled = await call('POST', `/api/tasks/${taskId}/cancel`, {});
        assert.strictEqual(cancelled.status, 200);
        assert.strictEqual(cancelled.body.task.status, 'cancelled');
        assert.strictEqual((await call('POST', `/api/tasks/${taskId}/pause`, {})).status, 409);
    });

    test('4. workspace resolve returns an isolated workspace and diff/artifact reads work', async () => {
        const resolved = await call('POST', '/api/workspaces/resolve', { repositoryPath: source });
        assert.strictEqual(resolved.status, 200, JSON.stringify(resolved.body));
        assert.ok(resolved.body.workspaceId.startsWith('ws_'));
        assert.strictEqual(resolved.body.repository.clean, true);
        const again = await call('POST', '/api/workspaces/resolve', { repositoryPath: source });
        assert.strictEqual(again.body.workspaceId, resolved.body.workspaceId);
        assert.strictEqual(again.body.matched, true);

        const repoDir = path.join(resolved.body.rootPath, 'repo');
        fs.writeFileSync(path.join(repoDir, 'README.md'), 'api changed\n');
        const boundTask = withUnitOfWork((repos) => repos.tasks.createRich({
            taskId: `task_${crypto.randomBytes(12).toString('hex')}`,
            projectId: resolved.body.projectId,
            ownerId: OWNER,
            workspaceId: resolved.body.workspaceId,
            title: 'bound',
            goal: 'bound',
            status: 'pending',
            metadata: { runtime: 'fake_runtime', taskType: 'coding' }
        }), { db: ctx.db });
        const file = await call('GET', `/api/tasks/${boundTask.taskId}/diff/file?path=README.md`);
        assert.strictEqual(file.status, 200, JSON.stringify(file.body));
        assert.strictEqual(file.body.original, 'original\n');
        assert.strictEqual(file.body.modified, 'api changed\n');
        assert.strictEqual((await call('GET', `/api/tasks/${boundTask.taskId}/diff/file?path=../x`)).status, 400);

        const diff = await call('GET', `/api/tasks/${boundTask.taskId}/diff`);
        assert.strictEqual(diff.status, 200);
        assert.ok(diff.body.artifact && diff.body.artifact.artifactId);
        const artifact = await call('GET', `/api/tasks/${boundTask.taskId}/artifacts/${diff.body.artifact.artifactId}/content`);
        assert.strictEqual(artifact.status, 200, JSON.stringify(artifact.body));
        assert.match(artifact.body.content, /\+api changed/);
        const foreign = await call('GET', `/api/tasks/${boundTask.taskId}/artifacts/${diff.body.artifact.artifactId}/content`, null, OTHER);
        assert.strictEqual(foreign.status, 404);
    });

    test('6. chat -> bound workspace -> coding proposal -> approve -> tests -> diff -> finalize', async () => {
        const proposalService = require('../src/services/changeProposalService');
        const { WorkspaceService } = require('../src/services/workspaceService');
        const { SqliteWorkspaceStore } = require('../src/services/sqliteStorageAdapters');
        const resolved = await call('POST', '/api/workspaces/resolve', { repositoryPath: source, name: 'Flow' });
        assert.strictEqual(resolved.status, 200);
        const boundWorkspace = resolved.body.workspaceId;
        const chatOut = await call('POST', '/api/stella/chat', {
            message: '建立任務：更新 README 的說明',
            workspaceId: boundWorkspace
        });
        assert.strictEqual(chatOut.status, 200);
        const taskId2 = chatOut.body.reply.actions.find((a) => a.type === 'open_task').taskId;

        const prepared = await call('POST', `/api/tasks/${taskId2}/coding/prepare`, {});
        assert.strictEqual(prepared.status, 200, JSON.stringify(prepared.body));
        assert.match(prepared.body.branch, /^comet\/task-/);

        const changes = await call('POST', `/api/tasks/${taskId2}/coding/changes`, {
            changes: [{ path: 'README.md', content: 'flow changed\n' }, { path: 'test/flow.test.js', content: "const test = require('node:test');\ntest('flow', () => {});\n" }]
        });
        assert.strictEqual(changes.status, 201, JSON.stringify(changes.body));
        const review = await call('GET', '/api/change-proposals?status=pending');
        assert.ok(review.body.proposals.some((p) => p.proposalId === changes.body.proposalId));

        const applied = await proposalService.applyProposal({
            proposalId: changes.body.proposalId,
            owner: OWNER,
            workspaceService: new WorkspaceService(new SqliteWorkspaceStore(ctx.db))
        });
        assert.strictEqual(applied.status, 'applied');

        const tests = await call('POST', `/api/tasks/${taskId2}/coding/tests`, { testTarget: 'test/flow.test.js' });
        assert.strictEqual(tests.status, 200, JSON.stringify(tests.body));
        assert.strictEqual(tests.body.ok, true, tests.body.output);

        const diff = await call('GET', `/api/tasks/${taskId2}/diff`);
        assert.strictEqual(diff.status, 200);
        assert.match(diff.body.diff, /\+flow changed/);
        assert.ok(diff.body.artifact);

        const file = await call('GET', `/api/tasks/${taskId2}/diff/file?path=README.md`);
        assert.strictEqual(file.body.modified, 'flow changed\n');
        const artifact = await call('GET', `/api/tasks/${taskId2}/artifacts/${diff.body.artifact.artifactId}/content`);
        assert.match(artifact.body.content, /\+flow changed/);

        const finalized = await call('POST', `/api/tasks/${taskId2}/coding/finalize`, {});
        assert.strictEqual(finalized.status, 200, JSON.stringify(finalized.body));
        assert.ok(finalized.body.checkpoint && finalized.body.handoff);
        const handoffs = await call('GET', `/api/handoffs?taskId=${taskId2}`);
        assert.strictEqual(handoffs.body.handoffs.length, 1);
    });

    test('5. proposal review queue is owner scoped', async () => {
        const proposalService = require('../src/services/changeProposalService');
        await proposalService.propose({
            workspaceId,
            owner: OWNER,
            workspaceService: new WorkspaceService(new SqliteWorkspaceStore(ctx.db)),
            changes: [{ path: 'README.md', content: 'queued\n' }]
        });
        const mine = await call('GET', '/api/change-proposals?status=pending');
        assert.strictEqual(mine.status, 200);
        assert.strictEqual(mine.body.proposals.length, 1);
        const theirs = await call('GET', '/api/change-proposals?status=pending', null, OTHER);
        assert.strictEqual(theirs.status, 200);
        assert.deepStrictEqual(theirs.body.proposals, []);
        proposalService._clearForTests();
    });
});
