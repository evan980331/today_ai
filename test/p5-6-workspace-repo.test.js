// P5.6 coding workspace: provision, git attach, boundary rejection, task
// branch, reviewable proposal, diff/test artifacts, checkpoint and handoff.
// Uses a real temporary Git repository and the Fake Runtime path only.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { makeTempDb } = require('./helpers/p15TestDb');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');
const { WorkspaceRepoService, validateRepoUrl, isInside } = require('../src/services/workspaceRepoService');
const proposalService = require('../src/services/changeProposalService');

const OWNER = 'owner_p56';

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

test.describe('P5.6 workspace + coding worker', () => {
    let ctx;
    let root;
    let previousRoot;

    test.beforeEach(() => {
        ctx = makeTempDb('p56');
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'comet-ws-')));
        previousRoot = process.env.WORKSPACE_ROOT;
        process.env.WORKSPACE_ROOT = root;
    });

    test.afterEach(() => {
        if (previousRoot === undefined) delete process.env.WORKSPACE_ROOT;
        else process.env.WORKSPACE_ROOT = previousRoot;
        ctx.cleanup();
        try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows lock */ }
    });

    function service() {
        return new WorkspaceRepoService({ db: ctx.db, logger: { warn() {}, error() {} } });
    }

    function seedTask(workspaceId, projectId, metadata = {}) {
        return withUnitOfWork((repos) => repos.tasks.createRich({
            taskId: `task_${crypto.randomBytes(12).toString('hex')}`,
            projectId,
            ownerId: OWNER,
            workspaceId,
            title: 'coding task',
            goal: 'coding task',
            status: 'pending',
            metadata: { prompt: 'coding task', runtime: 'fake_runtime', taskType: 'coding', ...metadata }
        }), { db: ctx.db });
    }

    test('1. provisionProject creates an owner-scoped project, workspace and directory', async () => {
        const out = await service().provisionProject({ ownerId: OWNER, name: 'Comet Coding' });
        assert.ok(out.projectId.startsWith('proj_'));
        assert.ok(out.workspaceId.startsWith('ws_'));
        assert.ok(fs.existsSync(out.rootPath));
        assert.ok(isInside(root, out.rootPath));
        const row = withUnitOfWork((repos) => repos.workspaces.getById(out.workspaceId), { db: ctx.db });
        assert.strictEqual(row.ownerId, OWNER);
        assert.strictEqual(row.projectId, out.projectId);
    });

    test('2. attach rejects paths outside the workspace and non-git directories', async () => {
        const svc = service();
        const { workspaceId } = await svc.provisionProject({ ownerId: OWNER });
        const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'comet-outside-')));
        try {
            await assert.rejects(
                svc.attachRepository({ ownerId: OWNER, workspaceId, repositoryPath: outside }),
                (error) => error.code === 'REPO_OUTSIDE_WORKSPACE'
            );
            await assert.rejects(
                svc.attachRepository({ ownerId: OWNER, workspaceId, repositoryPath: '../escape' }),
                (error) => error.code === 'REPO_OUTSIDE_WORKSPACE'
            );
            await assert.rejects(
                svc.attachRepository({ ownerId: OWNER, workspaceId, repositoryPath: '.' }),
                (error) => error.code === 'REPO_NOT_GIT'
            );
        } finally {
            fs.rmSync(outside, { recursive: true, force: true });
        }
    });

    test('3. attach + precheck create the task branch and a pre-run checkpoint', async () => {
        const svc = service();
        const { workspaceId, projectId } = await svc.provisionProject({ ownerId: OWNER });
        const wsRoot = withUnitOfWork((repos) => repos.workspaces.getById(workspaceId), { db: ctx.db }).rootPath;
        initRepo(wsRoot);
        const attached = await svc.attachRepository({ ownerId: OWNER, workspaceId, repositoryPath: '.' });
        assert.strictEqual(attached.branch, 'main');
        assert.strictEqual(attached.subdir, '.');

        const task = seedTask(workspaceId, projectId);
        const prepared = await svc.prepareCodingTask({ ownerId: OWNER, taskId: task.taskId });
        assert.match(prepared.branch, /^comet\/task-/);
        assert.strictEqual(prepared.subdir, '.');
        assert.ok(prepared.checkpointId);
        const branch = git(['branch', '--show-current'], wsRoot).trim();
        assert.strictEqual(branch, prepared.branch);
        const event = ctx.db.prepare(
            "SELECT COUNT(*) c FROM task_events WHERE task_id = ? AND event_type = 'coding_worker_precheck'"
        ).get(task.taskId);
        assert.strictEqual(event.c, 1);
    });

    test('4. precheck refuses a dirty working tree', async () => {
        const svc = service();
        const { workspaceId, projectId } = await svc.provisionProject({ ownerId: OWNER });
        const wsRoot = withUnitOfWork((repos) => repos.workspaces.getById(workspaceId), { db: ctx.db }).rootPath;
        initRepo(wsRoot);
        await svc.attachRepository({ ownerId: OWNER, workspaceId, repositoryPath: '.' });
        fs.writeFileSync(path.join(wsRoot, 'dirty.txt'), 'uncommitted\n');
        const task = seedTask(workspaceId, projectId);
        await assert.rejects(
            svc.prepareCodingTask({ ownerId: OWNER, taskId: task.taskId }),
            (error) => error.code === 'WORKSPACE_DIRTY'
        );
    });

    test('5. proposed changes become a reviewable proposal; approval writes the file', async () => {
        const svc = service();
        const { workspaceId, projectId } = await svc.provisionProject({ ownerId: OWNER });
        const wsRoot = withUnitOfWork((repos) => repos.workspaces.getById(workspaceId), { db: ctx.db }).rootPath;
        initRepo(wsRoot);
        await svc.attachRepository({ ownerId: OWNER, workspaceId, repositoryPath: '.' });
        const task = seedTask(workspaceId, projectId);

        const submitted = await svc.submitChanges({
            ownerId: OWNER,
            taskId: task.taskId,
            changes: [{ path: 'README.md', content: 'changed\n' }]
        });
        assert.ok(submitted.proposalId.startsWith('prop_'));
        assert.strictEqual(submitted.files[0].path, 'README.md');
        assert.match(submitted.diff, /-original/);
        assert.match(submitted.diff, /\+changed/);
        assert.ok(submitted.artifact);
        assert.strictEqual(fs.readFileSync(path.join(wsRoot, 'README.md'), 'utf8'), 'original\n');

        const applied = await proposalService.applyProposal({
            proposalId: submitted.proposalId,
            owner: OWNER,
            workspaceService: svc.workspaceService
        });
        assert.strictEqual(applied.status, 'applied');
        assert.strictEqual(fs.readFileSync(path.join(wsRoot, 'README.md'), 'utf8'), 'changed\n');

        const collected = await svc.collectDiff({ ownerId: OWNER, taskId: task.taskId });
        assert.ok(collected.entries.some((e) => e.path === 'README.md'));
        assert.match(collected.diff, /\+changed/);
        assert.ok(collected.artifact);
    });

    test('6. proposal submission cannot escape the workspace', async () => {
        const svc = service();
        const { workspaceId, projectId } = await svc.provisionProject({ ownerId: OWNER });
        const wsRoot = withUnitOfWork((repos) => repos.workspaces.getById(workspaceId), { db: ctx.db }).rootPath;
        initRepo(wsRoot);
        await svc.attachRepository({ ownerId: OWNER, workspaceId, repositoryPath: '.' });
        const task = seedTask(workspaceId, projectId);
        await assert.rejects(
            svc.submitChanges({ ownerId: OWNER, taskId: task.taskId, changes: [{ path: '../escape.txt', content: 'x' }] }),
            (error) => error.code === 'INVALID_PATH'
        );
        await assert.rejects(
            svc.submitChanges({ ownerId: OWNER, taskId: task.taskId, changes: [{ path: '.env', content: 'SECRET=1' }] }),
            (error) => error.code === 'INVALID_PATH'
        );
    });

    test('7. test run + finalize persist artifacts, checkpoint and handoff', async () => {
        const svc = service();
        const { workspaceId, projectId } = await svc.provisionProject({ ownerId: OWNER });
        const wsRoot = withUnitOfWork((repos) => repos.workspaces.getById(workspaceId), { db: ctx.db }).rootPath;
        initRepo(wsRoot);
        await svc.attachRepository({ ownerId: OWNER, workspaceId, repositoryPath: '.' });
        const task = seedTask(workspaceId, projectId);
        await svc.prepareCodingTask({ ownerId: OWNER, taskId: task.taskId });
        const submitted = await svc.submitChanges({
            ownerId: OWNER, taskId: task.taskId, changes: [{ path: 'README.md', content: 'final\n' }]
        });
        await proposalService.applyProposal({
            proposalId: submitted.proposalId, owner: OWNER, workspaceService: svc.workspaceService
        });

        const testRun = await svc.runTests({ ownerId: OWNER, taskId: task.taskId });
        assert.strictEqual(testRun.ok, true);
        assert.ok(testRun.artifact);

        const finalized = await svc.finalizeTask({ ownerId: OWNER, taskId: task.taskId });
        assert.ok(finalized.checkpoint && finalized.checkpoint.checkpointId);
        assert.ok(finalized.handoff && finalized.handoff.handoffId);
        assert.strictEqual(finalized.branch, `comet/task-${task.taskId.replace(/^task_/, '').slice(0, 16)}`);
        const artifacts = ctx.db.prepare('SELECT rel_path, purpose FROM gateway_artifacts WHERE task_id = ?').all(task.taskId);
        assert.ok(artifacts.some((a) => a.purpose === 'coding_test_result'));
        assert.ok(artifacts.some((a) => a.purpose === 'coding_git_diff'));
        const events = ctx.db.prepare('SELECT event_type FROM task_events WHERE task_id = ?').all(task.taskId).map((e) => e.event_type);
        assert.ok(events.includes('coding_tests_run'));
        assert.ok(events.includes('coding_task_finalized'));
    });

    test('9. local clone creates an isolated repo from a source checkout and rejects unsafe sources', async () => {
        const svc = service();
        const { workspaceId } = await svc.provisionProject({ ownerId: OWNER });
        const wsRoot = withUnitOfWork((repos) => repos.workspaces.getById(workspaceId), { db: ctx.db }).rootPath;
        const source = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'comet-src-')));
        const plain = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'comet-plain-')));
        try {
            initRepo(source);
            fs.writeFileSync(path.join(source, 'README.md'), 'source-dirty\n');
            const cloned = await svc.cloneLocalRepository({
                ownerId: OWNER, workspaceId, sourcePath: source, directory: 'repo'
            });
            assert.strictEqual(cloned.cloned, true);
            assert.strictEqual(cloned.subdir, 'repo');
            assert.strictEqual(cloned.source, 'local');
            // The clone sees committed HEAD, and the source checkout is untouched.
            // (trim() keeps the check line-ending agnostic: git may apply autocrlf.)
            assert.strictEqual(fs.readFileSync(path.join(wsRoot, 'repo', 'README.md'), 'utf8').trim(), 'original');
            assert.strictEqual(fs.readFileSync(path.join(source, 'README.md'), 'utf8').trim(), 'source-dirty');
            const status = await svc.repositoryStatus({ ownerId: OWNER, workspaceId });
            assert.strictEqual(status.clean, true);
            assert.strictEqual(status.entries.length, 0);

            await assert.rejects(
                svc.cloneLocalRepository({ ownerId: OWNER, workspaceId, sourcePath: source, directory: 'repo' }),
                (error) => error.code === 'REPO_TARGET_NOT_EMPTY'
            );
            await assert.rejects(
                svc.cloneLocalRepository({ ownerId: OWNER, workspaceId, sourcePath: plain, directory: 'other' }),
                (error) => error.code === 'REPO_SOURCE_INVALID'
            );
            await assert.rejects(
                svc.cloneLocalRepository({ ownerId: OWNER, workspaceId, sourcePath: 'relative/path', directory: 'other' }),
                (error) => error.code === 'REPO_SOURCE_INVALID'
            );
        } finally {
            fs.rmSync(source, { recursive: true, force: true });
            fs.rmSync(plain, { recursive: true, force: true });
        }
    });

    test('10. scoped test target runs one test file and rejects unsafe targets', async () => {
        const svc = service();
        const { workspaceId, projectId } = await svc.provisionProject({ ownerId: OWNER });
        const wsRoot = withUnitOfWork((repos) => repos.workspaces.getById(workspaceId), { db: ctx.db }).rootPath;
        initRepo(wsRoot);
        await svc.attachRepository({ ownerId: OWNER, workspaceId, repositoryPath: '.' });
        const task = seedTask(workspaceId, projectId);
        await svc.prepareCodingTask({ ownerId: OWNER, taskId: task.taskId });
        const submitted = await svc.submitChanges({
            ownerId: OWNER,
            taskId: task.taskId,
            changes: [{
                path: 'test/sample.test.js',
                content: "const test = require('node:test');\nconst assert = require('node:assert');\ntest('ok', () => assert.strictEqual(1, 1));\n"
            }]
        });
        await proposalService.applyProposal({
            proposalId: submitted.proposalId, owner: OWNER, workspaceService: svc.workspaceService
        });

        const scoped = await svc.runTests({ ownerId: OWNER, taskId: task.taskId, testTarget: 'test/sample.test.js' });
        assert.strictEqual(scoped.ok, true, scoped.output);
        assert.strictEqual(scoped.testTarget, 'test/sample.test.js');

        await assert.rejects(
            svc.runTests({ ownerId: OWNER, taskId: task.taskId, testTarget: '../escape.test.js' }),
            (error) => error.code === 'TEST_TARGET_INVALID'
        );
        await assert.rejects(
            svc.runTests({ ownerId: OWNER, taskId: task.taskId, testTarget: 'test/missing.test.js' }),
            (error) => error.code === 'TEST_TARGET_INVALID'
        );
    });

    test('8. repository url and subdirectory validation reject unsafe input', () => {
        assert.throws(() => validateRepoUrl('file:///etc/passwd'), (e) => e.code === 'REPO_URL_INVALID');
        assert.throws(() => validateRepoUrl('-upload-pack=evil'), (e) => e.code === 'REPO_URL_INVALID');
        assert.throws(() => validateRepoUrl('https://example.com/x.git;rm -rf /'), (e) => e.code === 'REPO_URL_INVALID');
        assert.strictEqual(validateRepoUrl('https://github.com/example/repo.git'), 'https://github.com/example/repo.git');
        assert.strictEqual(validateRepoUrl('git@github.com:example/repo.git'), 'git@github.com:example/repo.git');
    });
});
