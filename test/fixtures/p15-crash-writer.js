// Simulates an abrupt process termination in the middle of a TaskRun.
//
// Writes a Task/TaskRun/Session/Checkpoint, then exits with a non-zero code
// WITHOUT closing the database or running any shutdown hook. The parent test
// process reopens the file and exercises recovery/resume.
const fs = require('fs');
const { openDatabase } = require('../../src/db/sqliteDb');
const { runMigrations } = require('../../src/db/sqliteMigrator');
const { repositoriesFor } = require('../../src/db/sqliteUnitOfWork');

const dbPath = process.argv[2];
const ownerId = process.argv[3] || 'owner_p15_crash';

const db = openDatabase(dbPath);
runMigrations(db);
const repos = repositoriesFor(db);

const project = repos.projects.ensure({ projectId: 'proj_crash00000001', name: 'Crash project' });
const workspace = repos.workspaces.ensure({
    workspaceId: 'ws_crash000000001',
    projectId: project.projectId,
    name: 'crash workspace',
    rootPath: process.argv[4] || process.cwd(),
    ownerId,
    sessionId: 'sess-crash'
});
const task = repos.tasks.createRich({
    taskId: `task_${'e'.repeat(24)}`,
    projectId: project.projectId,
    workspaceId: workspace.workspaceId,
    ownerId,
    title: 'Interrupted task',
    goal: 'survive a hard crash'
});
repos.tasks.updateCas({ taskId: task.taskId, ownerId, expected: { expectedStatus: 'pending' }, patch: { status: 'running' } });

const session = repos.sessions.ensure({ projectId: project.projectId, workspaceId: workspace.workspaceId });
const run = repos.runs.create({ taskId: task.taskId, workspaceId: workspace.workspaceId, workerId: 'crash_worker' });
repos.sessions.attachRun(session.sessionId, run.runId);

const checkpoint = repos.agentCheckpoints.create({
    checkpointId: 'checkpoint_crash_01',
    ownerId,
    taskId: task.taskId,
    runId: run.runId,
    sessionId: session.sessionId,
    workspaceId: workspace.workspaceId,
    status: 'running',
    state: { step: 3, partialOutput: 'half a plan' }
});
repos.events.append({ taskId: task.taskId, runId: run.runId, eventType: 'task_run_progress', payload: { step: 3 } });

// writeSync: process.exit() truncates queued pipe writes.
fs.writeSync(1, JSON.stringify({
    taskId: task.taskId,
    runId: run.runId,
    sessionId: session.sessionId,
    checkpointId: checkpoint.checkpointId
}) + '\n');
process.exit(1);
