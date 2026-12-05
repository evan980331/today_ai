// Shared P10 fixture: a temp DB migrated to the current schema, one owner with a
// project/Task/Worker allowed to use `computer_use`, an isolated artifact
// directory, and a fully wired Computer Use service graph (fake drivers only).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeTempDb } = require('./p15TestDb');
const { repositoriesFor } = require('../../src/db/sqliteUnitOfWork');
const { WorkerRegistry } = require('../../src/services/worker/workerRegistry');
const { createComputerServices } = require('../../src/services/computer');

const OWNER = 'owner_p10';
const OTHER = 'owner_p10_other';
const POLICY = { ladder: [{ provider: 'local', model: 'p10-test-model' }], fallback: 'deny' };

function makeP10Env(label = 'p10') {
    const ctx = makeTempDb(label);
    const artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), `${label}-artifacts-`));
    const repos = repositoriesFor(ctx.db);
    const project = repos.projects.ensure({ projectId: `proj_${label}_0001`, name: 'P10' });
    const task = repos.tasks.createRich({
        projectId: project.projectId, ownerId: OWNER, title: 'p10 task', goal: 'run a computer plan',
        workflowStatus: 'running'
    });
    const workers = new WorkerRegistry({ db: ctx.db });
    const worker = workers.register({
        ownerId: OWNER,
        name: `p10-worker-${Math.random().toString(16).slice(2, 8)}`,
        runtime: 'computer_use',
        taskTypes: ['general', 'computer'],
        toolPermissions: ['computer_use'],
        modelPolicy: POLICY
    });
    const services = createComputerServices({ db: ctx.db, artifactsBaseDir: artifactsDir, logger: null });
    const broker = services.guard._broker();

    function makeTask(metadata = {}) {
        return repos.tasks.createRich({
            projectId: project.projectId, ownerId: OWNER,
            title: 'p10 child task', goal: 'computer plan', workflowStatus: 'running', metadata
        });
    }

    return {
        ctx, repos, project, task, workers, worker, services, broker,
        artifactsDir, owner: OWNER, other: OTHER,
        makeTask,
        cleanup() {
            ctx.cleanup();
            try { fs.rmSync(artifactsDir, { recursive: true, force: true }); } catch { /* windows lock */ }
        }
    };
}

module.exports = { makeP10Env, OWNER, OTHER, POLICY };
