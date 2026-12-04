// P5.6 Coding Worker workspace + repository service.
//
// One place that owns the Git-side contract of a coding Task:
//   provisionProject -> clone/attach repo -> pre-run Git check -> task branch
//   -> worker change proposal (existing Proposal Service) -> tests -> diff
//   -> artifact / checkpoint / handoff / task_events.
//
// It deliberately reuses the existing stack instead of a parallel executor:
//   - WorkspaceService / SQLite repositories for identity and persistence
//   - commandService + commandPolicy for every git/npm process (fixed argv,
//     workspace-contained cwd, allowlisted executables)
//   - changeProposalService for reviewable changes (no direct writes)
//   - Telegram-free; no model or runtime is invoked here.
//
// Boundary rules:
//   - a repository must live INSIDE the workspace root (git_subdir);
//   - every path is resolved and checked against the real workspace root;
//   - git/npm always run with cwd set to the repository directory.
const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');
const { cloneLocalRepository: gitCloneLocalRepository } = require('./git');
const { withUnitOfWork } = require('../db/sqliteUnitOfWork');
const { getWorkspacePath, validateWorkspaceId } = require('./workspace');
const { WorkspaceService } = require('./workspaceService');
const { SqliteWorkspaceStore } = require('./sqliteStorageAdapters');
const commandService = require('./commandService');
const proposalService = require('./changeProposalService');

const MAX_REPO_URL = 500;
const MAX_BRANCH = 100;
const DEFAULT_TIMEOUT_MS = 120000;

const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,99}$/;
const SUBDIR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const URL_RE = /^(https:\/\/|git@|ssh:\/\/|git:\/\/)/;

function repoError(status, code, message) {
    return Object.assign(new Error(message), { status, code });
}

function isInside(rootReal, candidate) {
    const rel = path.relative(rootReal, candidate);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function validateBranch(branch) {
    if (typeof branch !== 'string' || !BRANCH_RE.test(branch) || branch.includes('..') || branch.endsWith('/')) {
        throw repoError(400, 'REPO_BRANCH_INVALID', 'branch name is not allowed');
    }
    return branch;
}

function validateSubdir(subdir) {
    if (typeof subdir !== 'string' || !SUBDIR_RE.test(subdir) || subdir === '.' || subdir === '..') {
        throw repoError(400, 'REPO_SUBDIR_INVALID', 'repository directory must be a single safe path segment');
    }
    return subdir;
}

function validateRepoUrl(url) {
    if (typeof url !== 'string' || !url.trim() || url.length > MAX_REPO_URL) {
        throw repoError(400, 'REPO_URL_INVALID', 'repository url is required (max 500 characters)');
    }
    const value = url.trim();
    if (value.startsWith('-')) throw repoError(400, 'REPO_URL_INVALID', 'repository url must not start with "-"');
    if (!URL_RE.test(value)) {
        throw repoError(400, 'REPO_URL_INVALID', 'repository url must be https://, ssh://, git:// or git@host:path');
    }
    if (/[\s;&|`$<>"'\\]/.test(value)) {
        throw repoError(400, 'REPO_URL_INVALID', 'repository url contains forbidden characters');
    }
    return value;
}

function summarize(out = {}) {
    return {
        ok: out.ok === true,
        exitCode: out.exitCode === undefined ? null : out.exitCode,
        stdout: typeof out.stdout === 'string' ? out.stdout : '',
        stderr: typeof out.stderr === 'string' ? out.stderr : '',
        timedOut: out.timedOut === true,
        truncated: out.truncated === true,
        durationMs: out.durationMs || 0
    };
}

class WorkspaceRepoService {
    constructor({
        db = null,
        workspaceService = null,
        commands = null,
        proposals = null,
        env = process.env,
        logger = console
    } = {}) {
        this.db = db;
        // Bind the workspace store to the same database as the repositories so a
        // temp/test database never resolves a workspace from the production DB.
        this.workspaceService = workspaceService || new WorkspaceService(new SqliteWorkspaceStore(db));
        this.commands = commands || commandService;
        this.proposals = proposals || proposalService;
        this.env = env;
        this.logger = logger;
    }

    _uow(fn) {
        return withUnitOfWork(fn, { db: this.db });
    }

    async _workspace(ownerId, workspaceId) {
        if (!ownerId) throw repoError(400, 'WORKSPACE_OWNER_REQUIRED', 'ownerId is required');
        const ws = await this.workspaceService.getById(workspaceId, ownerId);
        if (!ws) throw repoError(404, 'WORKSPACE_NOT_FOUND', 'workspace not found');
        // WorkspaceService's public shape is identity-only; merge the storage row
        // so the Git fields (git_subdir / repository) are available here.
        const row = this._uow((repos) => repos.workspaces.getById(ws.workspaceId));
        return {
            ...ws,
            ...(row || {}),
            rootPath: ws.rootPath,
            repository: (row && row.gitRepository) || ws.repository || null
        };
    }

    _hasRepo(ws) {
        return !!(ws && (ws.gitSubdir || ws.repository));
    }

    async _rootReal(ws) {
        try {
            return await fs.realpath(ws.rootPath);
        } catch {
            throw repoError(400, 'WORKSPACE_MISSING', 'workspace directory is missing');
        }
    }

    async _repoDir(ws) {
        const rootReal = await this._rootReal(ws);
        const subdir = ws.gitSubdir ? validateSubdir(ws.gitSubdir) : null;
        const dir = subdir ? path.resolve(rootReal, subdir) : rootReal;
        if (!isInside(rootReal, dir)) throw repoError(400, 'REPO_OUTSIDE_WORKSPACE', 'repository directory escapes the workspace');
        return { rootReal, dir, subdir };
    }

    async _git(ws, ownerId, args, { cwd = null, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
        return summarize(await this.commands.execute({
            workspaceId: ws.workspaceId,
            owner: ownerId,
            executable: 'git',
            args,
            cwd: cwd || null,
            timeoutMs,
            workspaceService: this.workspaceService
        }));
    }

    /** Project + workspace + directory in one owner-scoped operation. */
    async provisionProject({ ownerId, projectId = null, name = 'Project Comet', workspaceName = null } = {}) {
        if (!ownerId || typeof ownerId !== 'string') throw repoError(400, 'WORKSPACE_OWNER_REQUIRED', 'ownerId is required');
        const effectiveProjectId = projectId || `proj_${crypto.randomBytes(8).toString('hex')}`;
        const workspaceId = `ws_${crypto.randomBytes(8).toString('hex')}`;
        validateWorkspaceId(workspaceId);
        const rootPath = getWorkspacePath(workspaceId);
        await fs.mkdir(rootPath, { recursive: true });
        const created = this._uow((repos) => {
            repos.projects.ensure({ projectId: effectiveProjectId, name: String(name || effectiveProjectId).slice(0, 200) });
            return repos.workspaces.create({
                workspaceId,
                projectId: effectiveProjectId,
                name: workspaceName || workspaceId,
                rootPath,
                ownerId
            });
        });
        return {
            projectId: effectiveProjectId,
            workspaceId: created.workspaceId,
            rootPath: created.rootPath,
            ownerId,
            created: true
        };
    }

    /**
     * Attach an existing repository that already lives inside the workspace.
     * An external path is rejected: the worker may only touch this workspace.
     */
    async attachRepository({ ownerId, workspaceId, repositoryPath = '.', branch = null, repositoryUrl = null, sourcePath = null } = {}) {
        const ws = await this._workspace(ownerId, workspaceId);
        const rootReal = await this._rootReal(ws);
        const candidate = path.resolve(rootReal, String(repositoryPath || '.'));
        if (!isInside(rootReal, candidate)) {
            throw repoError(400, 'REPO_OUTSIDE_WORKSPACE', 'repository path escapes the workspace');
        }
        let real;
        try {
            real = await fs.realpath(candidate);
        } catch {
            throw repoError(400, 'REPO_NOT_FOUND', 'repository path does not exist inside the workspace');
        }
        if (!isInside(rootReal, real)) {
            throw repoError(400, 'REPO_OUTSIDE_WORKSPACE', 'repository path resolves outside the workspace');
        }
        const subdir = path.relative(rootReal, real).split(path.sep).join('/') || '.';
        if (subdir !== '.') validateSubdir(subdir);
        const probe = await this._git(ws, ownerId, ['rev-parse', '--is-inside-work-tree'], {
            cwd: subdir === '.' ? null : subdir
        });
        if (!probe.ok || !/true/.test(probe.stdout)) {
            throw repoError(409, 'REPO_NOT_GIT', 'path is not a git work tree');
        }
        // The repo root, not a subdirectory, is what the worker runs in.
        const top = await this._git(ws, ownerId, ['rev-parse', '--show-toplevel'], {
            cwd: subdir === '.' ? null : subdir
        });
        if (!top.ok || !top.stdout.trim()) throw repoError(409, 'REPO_NOT_GIT', 'cannot resolve git top-level directory');
        const topReal = await fs.realpath(top.stdout.trim()).catch(() => null);
        if (!topReal || !isInside(rootReal, topReal)) {
            throw repoError(400, 'REPO_OUTSIDE_WORKSPACE', 'git top-level directory escapes the workspace');
        }
        const repoSubdir = path.relative(rootReal, topReal).split(path.sep).join('/') || '.';
        if (repoSubdir !== '.') validateSubdir(repoSubdir);
        const branchOut = await this._git(ws, ownerId, ['branch', '--show-current'], {
            cwd: repoSubdir === '.' ? null : repoSubdir
        });
        const currentBranch = branchOut.ok ? (branchOut.stdout.trim() || null) : null;
        const nextBranch = branch ? validateBranch(branch) : currentBranch;
        const existingUrl = ws.repository && typeof ws.repository === 'object' ? ws.repository.url : null;
        const existingSource = ws.repository && typeof ws.repository === 'object' ? ws.repository.sourcePath : null;
        const updated = this._uow((repos) => repos.workspaces.update(ws.workspaceId, {
            gitBranch: nextBranch,
            gitSubdir: repoSubdir === '.' ? null : repoSubdir,
            // A non-null repository object is the "repo attached" marker.
            // sourcePath remembers the local checkout a workspace was cloned
            // from, so reopening the same folder reuses the same workspace.
            repository: {
                provider: 'git',
                url: repositoryUrl || existingUrl || null,
                topLevel: repoSubdir,
                sourcePath: sourcePath || existingSource || null
            }
        }));
        return {
            workspaceId: ws.workspaceId,
            subdir: repoSubdir,
            branch: nextBranch,
            gitRepository: updated ? updated.gitRepository : null
        };
    }

    async cloneRepository({ ownerId, workspaceId, url, directory = 'repo', branch = null } = {}) {
        const ws = await this._workspace(ownerId, workspaceId);
        const repoUrl = validateRepoUrl(url);
        const subdir = validateSubdir(directory || 'repo');
        const nextBranch = branch ? validateBranch(branch) : null;
        const rootReal = await this._rootReal(ws);
        const target = path.resolve(rootReal, subdir);
        if (!isInside(rootReal, target)) throw repoError(400, 'REPO_OUTSIDE_WORKSPACE', 'clone target escapes the workspace');
        try {
            await fs.access(target);
            const entries = await fs.readdir(target);
            if (entries.length) throw repoError(409, 'REPO_TARGET_NOT_EMPTY', 'clone target directory is not empty');
        } catch (error) {
            if (error && error.code === 'REPO_TARGET_NOT_EMPTY') throw error;
            // ENOENT is expected for a fresh clone.
        }
        const args = ['clone', '--depth', '1'];
        if (nextBranch) args.push('--branch', nextBranch);
        args.push('--', repoUrl, subdir);
        const out = await this._git(ws, ownerId, args, { timeoutMs: 300000 });
        if (!out.ok) {
            throw repoError(502, 'REPO_CLONE_FAILED', `git clone failed: ${(out.stderr || out.stdout || `exit ${out.exitCode}`).slice(0, 300)}`);
        }
        const attached = await this.attachRepository({
            ownerId,
            workspaceId,
            repositoryPath: subdir,
            branch: nextBranch,
            repositoryUrl: repoUrl
        });
        return { ...attached, cloned: true };
    }

    /**
     * Clone a repository from a LOCAL path (e.g. the developer's working copy)
     * into an isolated workspace. This is an operator-initiated provisioning
     * step, so it is the one place that reads outside the workspace: the source
     * is validated to be an existing Git repository and the destination is
     * proven to be inside the workspace. All later git/npm execution still goes
     * through commandService with cwd inside the workspace.
     */
    async cloneLocalRepository({ ownerId, workspaceId, sourcePath, directory = 'repo', branch = null } = {}) {
        const ws = await this._workspace(ownerId, workspaceId);
        if (typeof sourcePath !== 'string' || !path.isAbsolute(sourcePath)) {
            throw repoError(400, 'REPO_SOURCE_INVALID', 'sourcePath must be an absolute path');
        }
        const source = path.resolve(sourcePath);
        let sourceReal;
        try {
            sourceReal = await fs.realpath(source);
            const stat = await fs.stat(sourceReal);
            if (!stat.isDirectory()) throw new Error('not a directory');
            await fs.access(path.join(sourceReal, '.git'));
        } catch {
            throw repoError(400, 'REPO_SOURCE_INVALID', 'sourcePath is not a Git repository');
        }
        if (isInside(sourceReal, await this._rootReal(ws))) {
            throw repoError(400, 'REPO_SOURCE_INVALID', 'source and destination overlap');
        }
        const subdir = validateSubdir(directory || 'repo');
        const nextBranch = branch ? validateBranch(branch) : null;
        const rootReal = await this._rootReal(ws);
        const target = path.resolve(rootReal, subdir);
        if (!isInside(rootReal, target)) throw repoError(400, 'REPO_OUTSIDE_WORKSPACE', 'clone target escapes the workspace');
        try {
            const entries = await fs.readdir(target);
            if (entries.length) throw repoError(409, 'REPO_TARGET_NOT_EMPTY', 'clone target directory is not empty');
        } catch (error) {
            if (error && error.code === 'REPO_TARGET_NOT_EMPTY') throw error;
            if (error && error.code !== 'ENOENT') throw error;
        }
        let cloneResult;
        try {
            const out = await gitCloneLocalRepository(sourceReal, target, { branch: nextBranch });
            cloneResult = { ok: true, stdout: out.stdout || '', stderr: out.stderr || '' };
        } catch (error) {
            cloneResult = { ok: false, error, stdout: error.stdout || '', stderr: error.message || '' };
        }
        if (!cloneResult.ok) {
            const detail = String(cloneResult.stderr || cloneResult.stdout || (cloneResult.error && cloneResult.error.message) || 'git clone failed');
            throw repoError(502, 'REPO_CLONE_FAILED', detail.slice(0, 300));
        }
        const attached = await this.attachRepository({
            ownerId,
            workspaceId,
            repositoryPath: subdir,
            branch: nextBranch,
            repositoryUrl: null,
            sourcePath: sourceReal
        });
        return { ...attached, cloned: true, source: 'local' };
    }

    /**
     * P5.9 Workspace auto-binding: map the folder the user opened in VS Code to
     * an isolated Core workspace. An existing workspace cloned from the same
     * source path is reused; otherwise a new workspace is provisioned and the
     * repository is cloned into it. The source checkout is only read by Git.
     */
    async resolveLocalRepository({ ownerId, sourcePath, name = null } = {}) {
        const who = ownerId;
        if (typeof who !== 'string' || !who.trim()) throw repoError(400, 'WORKSPACE_OWNER_REQUIRED', 'ownerId is required');
        if (typeof sourcePath !== 'string' || !path.isAbsolute(sourcePath)) {
            throw repoError(400, 'REPO_SOURCE_INVALID', 'sourcePath must be an absolute path');
        }
        let sourceReal;
        try {
            sourceReal = await fs.realpath(path.resolve(sourcePath));
            const stat = await fs.stat(sourceReal);
            if (!stat.isDirectory()) throw new Error('not a directory');
            await fs.access(path.join(sourceReal, '.git'));
        } catch {
            throw repoError(400, 'REPO_SOURCE_INVALID', 'sourcePath is not a Git repository');
        }
        const rows = this._uow((repos) => repos.workspaces.listByOwner(who));
        for (const row of rows) {
            if (!row || row.status === 'archived') continue;
            const repo = row.gitRepository;
            if (!repo || typeof repo !== 'object' || !repo.sourcePath) continue;
            let candidate = null;
            try { candidate = await fs.realpath(repo.sourcePath); } catch { candidate = null; }
            if (!candidate || candidate !== sourceReal) continue;
            const status = await this.repositoryStatus({ ownerId: who, workspaceId: row.workspaceId });
            return {
                matched: true,
                created: false,
                workspaceId: row.workspaceId,
                projectId: row.projectId,
                name: row.name,
                rootPath: row.rootPath,
                subdir: row.gitSubdir || '.',
                sourcePath: sourceReal,
                repository: status
            };
        }
        const displayName = String(name || path.basename(sourceReal) || 'Project Comet').slice(0, 120);
        const provisioned = await this.provisionProject({ ownerId: who, name: displayName, workspaceName: displayName });
        const attached = await this.cloneLocalRepository({
            ownerId: who,
            workspaceId: provisioned.workspaceId,
            sourcePath: sourceReal,
            directory: 'repo'
        });
        const status = await this.repositoryStatus({ ownerId: who, workspaceId: provisioned.workspaceId });
        return {
            matched: false,
            created: true,
            workspaceId: provisioned.workspaceId,
            projectId: provisioned.projectId,
            name: displayName,
            rootPath: provisioned.rootPath,
            subdir: attached.subdir,
            sourcePath: sourceReal,
            repository: status
        };
    }

    /**
     * Before/after contents for the VS Code native diff editor. The path is a
     * repository-relative file; the baseline is `git show HEAD:<path>` and the
     * current side is the working tree file. Read-only.
     */
    async fileDiff({ ownerId, taskId, filePath } = {}) {
        const task = this._uow((repos) => repos.tasks.getByOwner(taskId, ownerId));
        if (!task) throw repoError(404, 'TASK_NOT_FOUND', 'task not found');
        if (typeof filePath !== 'string' || !filePath.trim()) throw repoError(400, 'REPO_PATH_INVALID', 'filePath is required');
        const rel = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
        if (!rel || rel.startsWith('/') || rel.includes('\0')) throw repoError(400, 'REPO_PATH_INVALID', 'filePath is invalid');
        const parts = rel.split('/');
        if (parts.some((p) => !p || p === '.' || p === '..')) throw repoError(400, 'REPO_PATH_INVALID', 'filePath must be workspace-relative');
        const sensitive = [/^\.env(\..*)?$/i, /^\.git$/i, /^node_modules$/i, /^id_(rsa|ed25519|ecdsa)$/i, /\.(pem|key|p12|pfx)$/i, /^\.ssh$/i, /^\.aws$/i];
        if (parts.some((p) => sensitive.some((re) => re.test(p)))) {
            throw repoError(403, 'REPO_PATH_FORBIDDEN', 'filePath is not readable');
        }
        const MAX = 512 * 1024;
        const ws = await this._workspace(ownerId, task.workspaceId);
        const { rootReal, dir } = await this._repoDir(ws);
        const cwd = path.relative(rootReal, dir).split(path.sep).join('/') || null;
        const originalOut = await this._git(ws, ownerId, ['show', `HEAD:${rel}`], { cwd });
        const original = originalOut.ok ? originalOut.stdout : '';
        let modified = '';
        let exists = true;
        const absolute = path.resolve(dir, ...parts);
        if (!isInside(dir, absolute)) throw repoError(400, 'REPO_PATH_INVALID', 'filePath escapes the repository');
        try {
            const buf = await fs.readFile(absolute);
            if (buf.length > MAX) throw repoError(413, 'REPO_FILE_TOO_LARGE', 'file is too large to diff');
            if (buf.includes(0)) throw repoError(415, 'REPO_FILE_BINARY', 'binary files cannot be opened in the diff editor');
            modified = buf.toString('utf8');
        } catch (error) {
            if (error && error.code === 'ENOENT') { exists = false; modified = ''; }
            else throw error;
        }
        const ext = path.extname(rel).toLowerCase();
        return {
            taskId,
            path: rel,
            original,
            modified,
            exists,
            binary: false,
            language: { '.js': 'javascript', '.ts': 'typescript', '.json': 'json', '.md': 'markdown', '.css': 'css', '.html': 'html', '.yml': 'yaml', '.yaml': 'yaml', '.py': 'python' }[ext] || 'plaintext'
        };
    }

    _event(taskId, eventType, payload) {
        if (!taskId) return null;
        try {
            return this._uow((repos) => repos.events.append({ taskId, eventType, payload }));
        } catch (error) {
            if (this.logger && this.logger.warn) this.logger.warn('[WorkspaceRepo] event failed:', error && error.message);
            return null;
        }
    }

    /** Git status of the repository inside the workspace. */
    async repositoryStatus({ ownerId, workspaceId } = {}) {
        const ws = await this._workspace(ownerId, workspaceId);
        if (!this._hasRepo(ws)) {
            throw repoError(409, 'REPO_NOT_ATTACHED', 'workspace has no attached repository');
        }
        const { dir } = await this._repoDir(ws);
        const cwd = path.relative(await this._rootReal(ws), dir).split(path.sep).join('/') || null;
        const out = await this._git(ws, ownerId, ['status', '--short', '--branch'], { cwd });
        if (!out.ok) throw repoError(502, 'REPO_STATUS_FAILED', out.stderr || 'git status failed');
        const lines = out.stdout.split('\n').filter((line) => line.trim());
        let branch = null;
        const entries = [];
        for (const line of lines) {
            if (line.startsWith('## ')) {
                branch = line.slice(3).split('...')[0].trim() || null;
                continue;
            }
            entries.push({ code: line.slice(0, 2).trim(), path: line.slice(3).trim() });
        }
        return { workspaceId: ws.workspaceId, branch, clean: entries.length === 0, entries };
    }

    /**
     * Worker execution preconditions: repo attached, Git readable, working tree
     * clean, and a task branch. Records a pre-run checkpoint and task event.
     */
    async prepareCodingTask({ ownerId, taskId } = {}) {
        if (!taskId) throw repoError(400, 'TASK_REQUIRED', 'taskId is required');
        const task = this._uow((repos) => repos.tasks.getByOwner(taskId, ownerId));
        if (!task) throw repoError(404, 'TASK_NOT_FOUND', 'task not found');
        if (!task.workspaceId) throw repoError(409, 'TASK_WORKSPACE_MISSING', 'task has no workspace');
        const ws = await this._workspace(ownerId, task.workspaceId);
        if (!this._hasRepo(ws)) {
            throw repoError(409, 'REPO_NOT_ATTACHED', 'workspace has no attached repository');
        }
        const status = await this.repositoryStatus({ ownerId, workspaceId: ws.workspaceId });
        if (!status.clean) {
            throw repoError(409, 'WORKSPACE_DIRTY', `working tree has ${status.entries.length} uncommitted change(s); commit or discard before dispatch`);
        }
        const { rootReal, dir } = await this._repoDir(ws);
        const cwd = path.relative(rootReal, dir).split(path.sep).join('/') || null;
        const branchName = `comet/task-${String(taskId).replace(/^task_/, '').slice(0, 16)}`;
        validateBranch(branchName);
        let branch = status.branch;
        if (!branch || branch !== branchName) {
            const switchOut = await this._git(ws, ownerId, ['switch', '-c', branchName], { cwd });
            if (!switchOut.ok) {
                // Branch may already exist from an earlier attempt: reuse it.
                const reuse = await this._git(ws, ownerId, ['switch', branchName], { cwd });
                if (!reuse.ok) {
                    throw repoError(409, 'REPO_BRANCH_FAILED', (switchOut.stderr || reuse.stderr || 'cannot create task branch').slice(0, 300));
                }
            }
            branch = branchName;
            this._uow((repos) => repos.workspaces.update(ws.workspaceId, { gitBranch: branchName }));
        }
        let checkpoint = null;
        try {
            checkpoint = this._uow((repos) => repos.agentCheckpoints.create({
                ownerId,
                taskId,
                sessionId: task.metadata && task.metadata.sessionId ? task.metadata.sessionId : null,
                workspaceId: ws.workspaceId,
                status: 'running',
                state: {
                    phase: 'coding_pre_run',
                    branch,
                    subdir: ws.gitSubdir || '.',
                    gitStatus: 'clean',
                    preparedAt: new Date().toISOString()
                }
            }));
        } catch (error) {
            if (this.logger && this.logger.warn) this.logger.warn('[WorkspaceRepo] checkpoint failed:', error && error.message);
        }
        this._event(taskId, 'coding_worker_precheck', {
            workspaceId: ws.workspaceId, branch, subdir: ws.gitSubdir || '.',
            checkpointId: checkpoint ? checkpoint.checkpointId : null
        });
        return {
            taskId,
            workspaceId: ws.workspaceId,
            branch,
            subdir: ws.gitSubdir || '.',
            rootPath: ws.rootPath,
            checkpointId: checkpoint ? checkpoint.checkpointId : null
        };
    }

    /**
     * Turn a worker's proposed file changes into a reviewable Change Proposal.
     * Nothing is written: approval applies it through changeProposalService.
     */
    async submitChanges({ ownerId, taskId, changes = null } = {}) {
        if (!taskId) throw repoError(400, 'TASK_REQUIRED', 'taskId is required');
        const task = this._uow((repos) => repos.tasks.getByOwner(taskId, ownerId));
        if (!task) throw repoError(404, 'TASK_NOT_FOUND', 'task not found');
        if (!task.workspaceId) throw repoError(409, 'TASK_WORKSPACE_MISSING', 'task has no workspace');
        const ws = await this._workspace(ownerId, task.workspaceId);
        if (!this._hasRepo(ws)) {
            throw repoError(409, 'REPO_NOT_ATTACHED', 'workspace has no attached repository');
        }
        // Proposal paths are workspace-root relative while the worker thinks in
        // repository-relative paths: prefix the attached repo's subdirectory.
        const prefix = ws.gitSubdir ? `${ws.gitSubdir}/` : '';
        const scopedChanges = Array.isArray(changes)
            ? changes.map((c) => (c && typeof c.path === 'string' ? { ...c, path: `${prefix}${c.path}` } : c))
            : changes;
        const proposal = await this.proposals.propose({
            workspaceId: task.workspaceId,
            owner: ownerId,
            changes: scopedChanges,
            workspaceService: this.workspaceService
        });
        const diff = proposal.changes.map((c) => c.diff).join('\n');
        const artifact = await this._writeArtifact({
            task,
            ownerId,
            name: `${proposal.proposalId}.diff`,
            content: diff,
            purpose: 'coding_change_proposal'
        });
        this._event(taskId, 'coding_change_proposal', {
            proposalId: proposal.proposalId,
            files: proposal.changes.map((c) => c.path),
            artifactId: artifact ? artifact.artifactId : null
        });
        return {
            taskId,
            proposalId: proposal.proposalId,
            // Report repository-relative paths back to the worker/caller.
            files: proposal.changes.map((c) => ({
                path: prefix && c.path.startsWith(prefix) ? c.path.slice(prefix.length) : c.path,
                operation: c.operation
            })),
            diff,
            artifact
        };
    }

    /** Diff + status after the changes were applied to the workspace. */
    async collectDiff({ ownerId, taskId } = {}) {
        const task = this._uow((repos) => repos.tasks.getByOwner(taskId, ownerId));
        if (!task) throw repoError(404, 'TASK_NOT_FOUND', 'task not found');
        const ws = await this._workspace(ownerId, task.workspaceId);
        const { rootReal, dir } = await this._repoDir(ws);
        const cwd = path.relative(rootReal, dir).split(path.sep).join('/') || null;
        const status = await this.repositoryStatus({ ownerId, workspaceId: ws.workspaceId });
        // Newly approved files are untracked, and plain `git diff` would show
        // nothing for them. Mark them intent-to-add (index only, no staging of
        // content) so the review diff contains the full new file.
        const untracked = status.entries.filter((e) => e.code === '??').map((e) => e.path);
        if (untracked.length) {
            await this._git(ws, ownerId, ['add', '--intent-to-add', '--', ...untracked.slice(0, 100)], { cwd });
        }
        const unstaged = await this._git(ws, ownerId, ['diff'], { cwd });
        const staged = await this._git(ws, ownerId, ['diff', '--cached'], { cwd });
        const diff = [staged.stdout, unstaged.stdout].filter(Boolean).join('\n');
        const artifact = diff
            ? await this._writeArtifact({
                task,
                ownerId,
                name: `${taskId}.diff.patch`,
                content: diff,
                purpose: 'coding_git_diff'
            })
            : null;
        this._event(taskId, 'coding_git_diff', {
            files: status.entries.map((e) => e.path),
            bytes: Buffer.byteLength(diff, 'utf8'),
            artifactId: artifact ? artifact.artifactId : null
        });
        return { taskId, branch: status.branch, clean: status.clean, entries: status.entries, diff, artifact };
    }

    /**
     * Run the repository's own test command. Default is the whole `npm test`;
     * an optional single `test/<name>.test.js` target runs a scoped suite for
     * faster worker feedback. The target is validated (single segment, .test.js,
     * must exist inside the repository) and still runs through commandService.
     */
    async runTests({ ownerId, taskId, timeoutMs = 300000, testTarget = null } = {}) {
        const task = this._uow((repos) => repos.tasks.getByOwner(taskId, ownerId));
        if (!task) throw repoError(404, 'TASK_NOT_FOUND', 'task not found');
        const ws = await this._workspace(ownerId, task.workspaceId);
        const { rootReal, dir } = await this._repoDir(ws);
        const cwd = path.relative(rootReal, dir).split(path.sep).join('/') || null;
        let executable = 'npm';
        let args = ['test'];
        if (testTarget) {
            if (typeof testTarget !== 'string' || !/^test\/[A-Za-z0-9][A-Za-z0-9._-]*\.test\.js$/.test(testTarget)) {
                throw repoError(400, 'TEST_TARGET_INVALID', 'testTarget must be test/<name>.test.js');
            }
            const abs = path.resolve(dir, testTarget);
            if (!isInside(dir, abs)) throw repoError(400, 'TEST_TARGET_INVALID', 'test target escapes the repository');
            try {
                await fs.access(abs);
            } catch {
                throw repoError(400, 'TEST_TARGET_INVALID', 'test target does not exist in the repository');
            }
            executable = 'node';
            args = ['--test', testTarget];
        }
        const out = summarize(await this.commands.execute({
            workspaceId: ws.workspaceId,
            owner: ownerId,
            executable,
            args,
            cwd,
            timeoutMs,
            workspaceService: this.workspaceService
        }));
        const output = `${out.stdout}\n${out.stderr}`.trim();
        const artifact = await this._writeArtifact({
            task,
            ownerId,
            name: `${taskId}.test-output.txt`,
            content: output || '(no output)',
            purpose: 'coding_test_result'
        });
        this._event(taskId, 'coding_tests_run', {
            ok: out.ok,
            exitCode: out.exitCode,
            timedOut: out.timedOut,
            testTarget,
            artifactId: artifact ? artifact.artifactId : null
        });
        return { taskId, ok: out.ok, exitCode: out.exitCode, timedOut: out.timedOut, testTarget, output, artifact };
    }

    /** Final record: diff artifact, checkpoint, handoff package and task event. */
    async finalizeTask({ ownerId, taskId, fromWorkerId = 'coding-worker' } = {}) {
        const task = this._uow((repos) => repos.tasks.getByOwner(taskId, ownerId));
        if (!task) throw repoError(404, 'TASK_NOT_FOUND', 'task not found');
        const diff = await this.collectDiff({ ownerId, taskId });
        let checkpoint = null;
        let handoff = null;
        try {
            this._uow((repos) => {
                checkpoint = repos.agentCheckpoints.create({
                    ownerId,
                    taskId,
                    workspaceId: task.workspaceId,
                    status: 'completed',
                    state: {
                        phase: 'coding_finalize',
                        branch: diff.branch,
                        files: diff.entries.map((e) => e.path),
                        diffArtifactId: diff.artifact ? diff.artifact.artifactId : null,
                        clean: diff.clean
                    }
                });
                handoff = repos.engine.handoffs.create({
                    taskId,
                    fromWorkerId,
                    direction: 'worker_to_orchestrator',
                    reason: 'coding_changes_ready_for_review',
                    packageData: {
                        workspaceId: task.workspaceId,
                        branch: diff.branch,
                        files: diff.entries.map((e) => e.path),
                        diffArtifactId: diff.artifact ? diff.artifact.artifactId : null
                    }
                });
                repos.events.append({
                    taskId,
                    eventType: 'coding_task_finalized',
                    payload: {
                        branch: diff.branch,
                        checkpointId: checkpoint ? checkpoint.checkpointId : null,
                        handoffId: handoff ? handoff.handoffId : null
                    }
                });
            });
        } catch (error) {
            if (this.logger && this.logger.warn) this.logger.warn('[WorkspaceRepo] finalize persistence failed:', error && error.message);
        }
        return { taskId, branch: diff.branch, files: diff.entries, diff: diff.diff, artifact: diff.artifact, checkpoint, handoff };
    }

    async _writeArtifact({ task, ownerId, name, content, purpose }) {
        try {
            const ws = this._uow((repos) => repos.workspaces.getById(task.workspaceId));
            if (!ws) return null;
            const relPath = `.comet/artifacts/${task.taskId}/${name}`;
            const rootReal = await fs.realpath(ws.rootPath);
            const abs = path.resolve(rootReal, relPath);
            if (!isInside(rootReal, abs)) throw repoError(400, 'ARTIFACT_OUTSIDE_WORKSPACE', 'artifact path escapes the workspace');
            await fs.mkdir(path.dirname(abs), { recursive: true });
            await fs.writeFile(abs, String(content || ''), 'utf8');
            const sizeBytes = Buffer.byteLength(String(content || ''), 'utf8');
            return this._uow((repos) => repos.gatewayArtifacts.upsert({
                taskId: task.taskId,
                ownerId,
                projectId: task.projectId,
                workspaceId: task.workspaceId,
                relPath,
                sizeBytes,
                mimeType: 'text/plain',
                purpose
            }));
        } catch (error) {
            if (this.logger && this.logger.warn) this.logger.warn('[WorkspaceRepo] artifact write failed:', error && error.message);
            return null;
        }
    }
}

module.exports = {
    WorkspaceRepoService,
    validateRepoUrl,
    validateBranch,
    validateSubdir,
    isInside
};
