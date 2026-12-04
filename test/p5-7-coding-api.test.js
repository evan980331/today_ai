// P5.7 coding API contract: the exact HTTP surface the VS Code extension uses.
// Runs a real Express app + temp SQLite + temp Git repository; no network, no
// model, no production database. Auth is stubbed at the middleware boundary so
// owner scoping is still exercised (the owner always comes from req.user).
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
const codingRouter = require('../src/routes/coding');
const changeProposalsRouter = require('../src/routes/changeProposals');
const proposalService = require('../src/services/changeProposalService');
require('../src/services/tools/nativeTools').registerNativeTools();

const OWNER = 'owner_p57_api';
const OTHER = 'owner_p57_other';

function git(args, cwd) {
    return execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' });
}

function initRepo(root) {
    git(['init', '--initial-branch=main', '.'], root);
    fs.mkdirSync(path.join(root, 'test'), { recursive: true });
    fs.writeFileSync(path.join(root, 'README.md'), 'original\n');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
        name: 'fixture', scripts: { test: 'node --test test/*.test.js' }
    }));
    fs.writeFileSync(path.join(root, 'test', 'ok.test.js'), [
        "const test = require('node:test');",
        "const assert = require('node:assert');",
        "test('fixture ok', () => assert.strictEqual(1, 1));",
        ''
    ].join('\n'));
    git(['add', '.'], root);
    git(['-c', 'user.email=test@example.com', '-c', 'user.name=Comet', 'commit', '-m', 'init'], root);
}

async function startApp(db) {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        req.user = { username: (req.headers['x-owner'] || OWNER) };
        next();
    });
    app.set('sqliteDb', db);
    app.use('/api', changeProposalsRouter);
    app.use('/api', codingRouter);
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const call = async (method, p, body, ownerHeader) => {
        const res = await fetch(`http://127.0.0.1:${port}${p}`, {
            method,
            headers: {
                accept: 'application/json',
                ...(body ? { 'content-type': 'application/json' } : {}),
                ...(ownerHeader ? { 'x-owner': ownerHeader } : {})
            },
            body: body ? JSON.stringify(body) : undefined
        });
        return { status: res.status, body: await res.json().catch(() => null) };
    };
    return { server, call };
}

test.describe('P5.7 coding API (extension contract)', () => {
    let ctx;
    let root;
    let previousRoot;
    let server;
    let call;
    let svc;
    let workspaceId;
    let projectId;
    let taskId;

    test.beforeEach(async () => {
        ctx = makeTempDb('p57api');
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'comet-p57-')));
        previousRoot = process.env.WORKSPACE_ROOT;
        process.env.WORKSPACE_ROOT = root;
        svc = new WorkspaceRepoService({ db: ctx.db, logger: { warn() {} } });
        const provisioned = await svc.provisionProject({ ownerId: OWNER, name: 'Comet API' });
        workspaceId = provisioned.workspaceId;
        projectId = provisioned.projectId;
        const wsRoot = withUnitOfWork((repos) => repos.workspaces.getById(workspaceId), { db: ctx.db }).rootPath;
        initRepo(wsRoot);
        await svc.attachRepository({ ownerId: OWNER, workspaceId, repositoryPath: '.' });
        const task = withUnitOfWork((repos) => repos.tasks.createRich({
            taskId: `task_${crypto.randomBytes(12).toString('hex')}`,
            projectId,
            ownerId: OWNER,
            workspaceId,
            title: 'api contract task',
            goal: 'api contract task',
            status: 'pending',
            metadata: { runtime: 'fake_runtime', taskType: 'coding' }
        }), { db: ctx.db });
        taskId = task.taskId;
        ({ server, call } = await startApp(ctx.db));
    });

    test.afterEach(async () => {
        if (server) await new Promise((resolve) => server.close(resolve));
        if (previousRoot === undefined) delete process.env.WORKSPACE_ROOT;
        else process.env.WORKSPACE_ROOT = previousRoot;
        ctx.cleanup();
        try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows lock */ }
    });

    test('1. snapshot, repo status and diff endpoints answer for the owner', async () => {
        const snapshot = await call('GET', `/api/tasks/${taskId}/snapshot`);
        assert.strictEqual(snapshot.status, 200);
        assert.strictEqual(snapshot.body.taskId, taskId);

        const repo = await call('GET', `/api/workspaces/${workspaceId}/repo`);
        assert.strictEqual(repo.status, 200);
        assert.strictEqual(repo.body.attached, true);
        assert.strictEqual(repo.body.clean, true);

        const diff = await call('GET', `/api/tasks/${taskId}/diff`);
        assert.strictEqual(diff.status, 200);
        assert.strictEqual(diff.body.clean, true);
        assert.strictEqual(diff.body.diff, '');
    });

    test('2. another owner gets 404 for task and workspace endpoints', async () => {
        const snapshot = await call('GET', `/api/tasks/${taskId}/snapshot`, null, OTHER);
        assert.strictEqual(snapshot.status, 404);
        assert.strictEqual(snapshot.body.code, 'NOT_FOUND');
        const prepare = await call('POST', `/api/tasks/${taskId}/coding/prepare`, {}, OTHER);
        assert.strictEqual(prepare.status, 404);
        const repo = await call('GET', `/api/workspaces/${workspaceId}/repo`, null, OTHER);
        assert.strictEqual(repo.status, 404);
    });

    test('3. prepare -> proposal -> approve -> scoped tests -> diff -> finalize', async () => {
        const prepared = await call('POST', `/api/tasks/${taskId}/coding/prepare`, {});
        assert.strictEqual(prepared.status, 200);
        assert.match(prepared.body.branch, /^comet\/task-/);

        const changes = await call('POST', `/api/tasks/${taskId}/coding/changes`, {
            changes: [
                { path: 'README.md', content: 'changed by api\n' },
                { path: 'test/added.test.js', content: "const test = require('node:test');\ntest('added', () => {});\n" }
            ]
        });
        assert.strictEqual(changes.status, 201);
        assert.ok(changes.body.proposalId.startsWith('prop_'));
        assert.deepStrictEqual(changes.body.files.map((f) => f.path).sort(), ['README.md', 'test/added.test.js']);

        const wsRoot = withUnitOfWork((repos) => repos.workspaces.getById(workspaceId), { db: ctx.db }).rootPath;
        assert.strictEqual(fs.readFileSync(path.join(wsRoot, 'README.md'), 'utf8'), 'original\n');

        // The HTTP apply route lives in changeProposalsRouter, whose tool layer
        // resolves the workspace from the default store (this test uses a temp
        // DB), so approval here goes through the same proposal service function
        // with the injected workspace store.
        const readBack = await call('GET', `/api/change-proposals/${changes.body.proposalId}`);
        assert.strictEqual(readBack.status, 200, JSON.stringify(readBack.body));
        assert.strictEqual(readBack.body.status, 'pending');
        const approved = await proposalService.applyProposal({
            proposalId: changes.body.proposalId, owner: OWNER, workspaceService: svc.workspaceService
        });
        assert.strictEqual(approved.status, 'applied');
        assert.strictEqual(fs.readFileSync(path.join(wsRoot, 'README.md'), 'utf8'), 'changed by api\n');

        const tests = await call('POST', `/api/tasks/${taskId}/coding/tests`, { testTarget: 'test/added.test.js' });
        assert.strictEqual(tests.status, 200);
        assert.strictEqual(tests.body.ok, true, tests.body.output);

        const diff = await call('GET', `/api/tasks/${taskId}/diff`);
        assert.strictEqual(diff.status, 200);
        assert.ok(diff.body.entries.some((e) => e.path === 'README.md'));
        assert.match(diff.body.diff, /\+changed by api/);
        assert.match(diff.body.diff, /\+test\('added'/);
        assert.ok(diff.body.artifact && diff.body.artifact.artifactId);

        const finalized = await call('POST', `/api/tasks/${taskId}/coding/finalize`, {});
        assert.strictEqual(finalized.status, 200);
        assert.ok(finalized.body.checkpoint && finalized.body.checkpoint.checkpointId);
        assert.ok(finalized.body.handoff && finalized.body.handoff.handoffId);

        const handoffs = await call('GET', `/api/handoffs?taskId=${taskId}`);
        assert.strictEqual(handoffs.status, 200, JSON.stringify(handoffs.body));
        assert.strictEqual(handoffs.body.handoffs.length, 1);

        const artifacts = await call('GET', `/api/tasks/${taskId}/artifacts`);
        assert.strictEqual(artifacts.status, 200);
        assert.ok(artifacts.body.artifacts.length >= 3);
    });

    test('4. reject keeps the workspace unchanged and surfaces proposal errors', async () => {
        const changes = await call('POST', `/api/tasks/${taskId}/coding/changes`, {
            changes: [{ path: 'README.md', content: 'rejected\n' }]
        });
        assert.strictEqual(changes.status, 201);
        const rejected = await proposalService.rejectProposal({
            proposalId: changes.body.proposalId, owner: OWNER
        });
        assert.strictEqual(rejected.status, 'rejected');
        const wsRoot = withUnitOfWork((repos) => repos.workspaces.getById(workspaceId), { db: ctx.db }).rootPath;
        assert.strictEqual(fs.readFileSync(path.join(wsRoot, 'README.md'), 'utf8'), 'original\n');
        const again = await call('POST', `/api/change-proposals/${changes.body.proposalId}/apply`, {});
        assert.strictEqual(again.status, 400);
        assert.strictEqual(again.body.code, 'PROPOSAL_NOT_PENDING');
    });

    test('5. invalid scoped test target and missing change body are 400', async () => {
        const badTarget = await call('POST', `/api/tasks/${taskId}/coding/tests`, { testTarget: '../escape.test.js' });
        assert.strictEqual(badTarget.status, 400);
        assert.strictEqual(badTarget.body.code, 'TEST_TARGET_INVALID');

        const missing = await call('POST', `/api/tasks/${taskId}/coding/changes`, {});
        assert.strictEqual(missing.status, 400);
        assert.strictEqual(missing.body.code, 'TOOL_INVALID_INPUT');
    });

    test('6. local clone endpoint attaches an isolated repository to a new workspace', async () => {
        const source = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'comet-api-src-')));
        try {
            initRepo(source);
            const created = await svc.provisionProject({ ownerId: OWNER, name: 'Comet API clone' });
            const res = await call('POST', `/api/workspaces/${created.workspaceId}/repo/clone`, {
                sourcePath: source, directory: 'repo'
            });
            assert.strictEqual(res.status, 201);
            assert.strictEqual(res.body.cloned, true);
            assert.strictEqual(res.body.subdir, 'repo');
            const status = await call('GET', `/api/workspaces/${created.workspaceId}/repo`);
            assert.strictEqual(status.status, 200);
            assert.strictEqual(status.body.attached, true);
            assert.strictEqual(status.body.clean, true);
        } finally {
            fs.rmSync(source, { recursive: true, force: true });
        }
    });
});
