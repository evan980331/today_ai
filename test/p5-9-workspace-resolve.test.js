// P5.9 workspace binding + native diff + artifact content.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { makeTempDb } = require('./helpers/p15TestDb');
const { WorkspaceRepoService } = require('../src/services/workspaceRepoService');
const { ArtifactPresentationService } = require('../src/services/gateway/artifactService');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');

const OWNER = 'owner_p59_bind';
const OTHER = 'owner_p59_other';

function git(args, cwd) {
    return execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' });
}

function initRepo(root) {
    git(['init', '--initial-branch=main', '.'], root);
    fs.writeFileSync(path.join(root, 'README.md'), 'original\n');
    fs.writeFileSync(path.join(root, '.env'), 'SECRET=1\n');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'node ok.js' } }));
    fs.writeFileSync(path.join(root, 'ok.js'), 'process.exit(0);\n');
    git(['add', 'README.md', 'package.json', 'ok.js'], root);
    git(['-c', 'user.email=test@example.com', '-c', 'user.name=Comet', 'commit', '-m', 'init'], root);
}

test.describe('P5.9 workspace binding and review reads', () => {
    let ctx;
    let workspaceRoot;
    let source;
    let previousRoot;
    let service;
    let workspaceId;
    let projectId;
    let taskId;

    test.beforeEach(async () => {
        ctx = makeTempDb('p59bind');
        workspaceRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'comet-p59-ws-')));
        source = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'comet-p59-src-')));
        previousRoot = process.env.WORKSPACE_ROOT;
        process.env.WORKSPACE_ROOT = workspaceRoot;
        initRepo(source);
        service = new WorkspaceRepoService({ db: ctx.db, logger: { warn() {} } });
    });

    test.afterEach(() => {
        if (previousRoot === undefined) delete process.env.WORKSPACE_ROOT;
        else process.env.WORKSPACE_ROOT = previousRoot;
        ctx.cleanup();
        try { fs.rmSync(workspaceRoot, { recursive: true, force: true }); } catch { /* windows lock */ }
        try { fs.rmSync(source, { recursive: true, force: true }); } catch { /* windows lock */ }
    });

    test('1. resolve binds a folder to a new isolated workspace and reuses it', async () => {
        const first = await service.resolveLocalRepository({ ownerId: OWNER, sourcePath: source, name: 'Opened Repo' });
        assert.strictEqual(first.matched, false);
        assert.strictEqual(first.created, true);
        assert.ok(first.workspaceId.startsWith('ws_'));
        assert.strictEqual(first.repository.clean, true);
        assert.notStrictEqual(fs.realpathSync(first.rootPath), source);

        const second = await service.resolveLocalRepository({ ownerId: OWNER, sourcePath: source });
        assert.strictEqual(second.matched, true);
        assert.strictEqual(second.created, false);
        assert.strictEqual(second.workspaceId, first.workspaceId);
        const rows = withUnitOfWork((repos) => repos.workspaces.listByOwner(OWNER), { db: ctx.db });
        assert.strictEqual(rows.length, 1);
    });

    test('2. resolve rejects non-Git folders and relative paths', async () => {
        const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'comet-plain-'));
        try {
            await assert.rejects(
                () => service.resolveLocalRepository({ ownerId: OWNER, sourcePath: plain }),
                (error) => error.status === 400 && error.code === 'REPO_SOURCE_INVALID'
            );
            await assert.rejects(
                () => service.resolveLocalRepository({ ownerId: OWNER, sourcePath: 'relative/path' }),
                (error) => error.status === 400
            );
        } finally {
            fs.rmSync(plain, { recursive: true, force: true });
        }
    });

    test('3. native diff returns baseline and working contents, and blocks secrets/traversal', async () => {
        const bound = await service.resolveLocalRepository({ ownerId: OWNER, sourcePath: source });
        workspaceId = bound.workspaceId;
        projectId = bound.projectId;
        const task = withUnitOfWork((repos) => repos.tasks.createRich({
            taskId: `task_${crypto.randomBytes(12).toString('hex')}`,
            projectId,
            ownerId: OWNER,
            workspaceId,
            title: 'diff',
            goal: 'diff',
            status: 'pending',
            metadata: { runtime: 'fake_runtime', taskType: 'coding' }
        }), { db: ctx.db });
        taskId = task.taskId;
        const repoDir = path.join(bound.rootPath, 'repo');
        fs.writeFileSync(path.join(repoDir, 'README.md'), 'changed in workspace\n');
        fs.writeFileSync(path.join(repoDir, 'NEW.md'), 'brand new\n');

        const readme = await service.fileDiff({ ownerId: OWNER, taskId, filePath: 'README.md' });
        assert.strictEqual(readme.original, 'original\n');
        assert.strictEqual(readme.modified, 'changed in workspace\n');
        assert.strictEqual(readme.language, 'markdown');
        const added = await service.fileDiff({ ownerId: OWNER, taskId, filePath: 'NEW.md' });
        assert.strictEqual(added.original, '');
        assert.strictEqual(added.modified, 'brand new\n');

        await assert.rejects(
            () => service.fileDiff({ ownerId: OWNER, taskId, filePath: '../escape.txt' }),
            (error) => error.status === 400
        );
        await assert.rejects(
            () => service.fileDiff({ ownerId: OWNER, taskId, filePath: '.env' }),
            (error) => error.status === 403
        );
        await assert.rejects(
            () => service.fileDiff({ ownerId: OTHER, taskId, filePath: 'README.md' }),
            (error) => error.status === 404
        );
    });

    test('4. diff artifacts are readable as text only by the owner', async () => {
        const bound = await service.resolveLocalRepository({ ownerId: OWNER, sourcePath: source });
        const task = withUnitOfWork((repos) => repos.tasks.createRich({
            taskId: `task_${crypto.randomBytes(12).toString('hex')}`,
            projectId: bound.projectId,
            ownerId: OWNER,
            workspaceId: bound.workspaceId,
            title: 'artifact',
            goal: 'artifact',
            status: 'pending',
            metadata: { runtime: 'fake_runtime', taskType: 'coding' }
        }), { db: ctx.db });
        fs.writeFileSync(path.join(bound.rootPath, 'repo', 'README.md'), 'artifact change\n');
        const diff = await service.collectDiff({ ownerId: OWNER, taskId: task.taskId });
        assert.ok(diff.artifact && diff.artifact.artifactId);
        const artifacts = new ArtifactPresentationService({ db: ctx.db });
        const content = artifacts.readArtifact({
            artifactId: diff.artifact.artifactId,
            ownerId: OWNER,
            taskId: task.taskId
        });
        assert.match(content.content, /\+artifact change/);
        assert.strictEqual(content.relPath, diff.artifact.relPath);
        assert.throws(
            () => artifacts.readArtifact({ artifactId: diff.artifact.artifactId, ownerId: OTHER, taskId: task.taskId }),
            (error) => error.status === 404
        );
        assert.throws(
            () => artifacts.readArtifact({ artifactId: diff.artifact.artifactId, ownerId: OWNER, taskId: 'task_ffffffffffffffffffffffff' }),
            (error) => error.status === 404
        );
    });
});
