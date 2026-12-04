/**
 * Full Offline Integration and End-to-End Acceptance Test (P1 Batch 4)
 *
 * Requirements:
 * 1. NO DATABASE_URL, NO Neon connection, NO external APIs.
 * 2. In-memory / temporary isolated SQLite database.
 * 3. Step-by-step verification of:
 *    - Create Project
 *    - Create Workspace
 *    - Create Task
 *    - Create TaskRun
 *    - Create Session
 *    - Attach TaskRun to Session (M:N)
 *    - Append TaskEvent
 *    - Create Checkpoint
 *    - CAS Update Checkpoint
 *    - Enqueue Sync Outbox
 *    - Simulate Service Restart / Crash
 *    - Read all persisted data back
 *    - Verify interrupted Task detection & safe recovery
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const { openDatabase } = require('../src/db/sqliteDb');
const { runMigrations } = require('../src/db/sqliteMigrator');
const {
    ProjectRepository,
    WorkspaceRepository,
    TaskRepository,
    TaskRunRepository,
    TaskEventRepository,
    SessionRepository,
    CheckpointRepository,
    SyncOutboxRepository
} = require('../src/db/sqliteRepositories');
const { recoverInterruptedSqliteTasks } = require('../src/services/sqliteRecoveryService');

describe('P1 Full Offline Acceptance Test (Zero Neon Dependency)', () => {
    it('should complete the entire 15-step offline lifecycle and recover across restarts', () => {
        // Ensure DATABASE_URL is not set for this test
        const originalDbUrl = process.env.DATABASE_URL;
        delete process.env.DATABASE_URL;

        const tempDir = path.join(process.cwd(), '.test_temp_sqlite');
        const dbPath = path.join(tempDir, 'offline_acceptance.db');

        if (fs.existsSync(tempDir)) {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }

        try {
            // STEP 1: Initialize isolated SQLite Database
            let db = openDatabase(dbPath);
            runMigrations(db);

            const projRepo = new ProjectRepository(db);
            const wsRepo = new WorkspaceRepository(db);
            const taskRepo = new TaskRepository(db);
            const runRepo = new TaskRunRepository(db);
            const eventRepo = new TaskEventRepository(db);
            const sessRepo = new SessionRepository(db);
            const cpRepo = new CheckpointRepository(db);
            const outboxRepo = new SyncOutboxRepository(db);

            // STEP 2: Create Project
            const project = projRepo.create({
                name: 'Admission AI Platform',
                description: 'University admission and student enrollment automation',
                settings: { crawlerEnabled: true, maxConcurrentWorkers: 2 }
            });
            assert.ok(project.projectId.startsWith('proj_'));
            assert.strictEqual(project.name, 'Admission AI Platform');
            assert.strictEqual(project.settings.crawlerEnabled, true);

            // STEP 3: Create Workspace
            const workspace = wsRepo.create({
                projectId: project.projectId,
                name: 'admission-crawler-local',
                rootPath: 'D:\\projects\\admission-ai',
                gitRepository: 'https://github.com/evan980331/admission-ai',
                gitBranch: 'main',
                workspaceType: 'local'
            });
            assert.ok(workspace.workspaceId.startsWith('ws_'));
            assert.strictEqual(workspace.projectId, project.projectId);
            assert.strictEqual(workspace.gitBranch, 'main');

            // STEP 4: Create Task
            const task = taskRepo.create({
                projectId: project.projectId,
                workspaceId: workspace.workspaceId,
                ownerId: 'operator_evan',
                title: 'Fix crawler quota parsing',
                goal: 'Ensure exam_quota is captured and pagination terminates cleanly',
                priority: 'high',
                metadata: { issueId: 'ISSUE-42' }
            });
            assert.ok(task.taskId.startsWith('task_'));
            assert.strictEqual(task.status, 'pending');
            assert.strictEqual(task.priority, 'high');

            // Transition task to running
            taskRepo.updateStatus(task.taskId, 'running');

            // STEP 5: Create TaskRun (Attempt 1)
            const run1 = runRepo.create({
                taskId: task.taskId,
                workspaceId: workspace.workspaceId,
                workerId: 'worker_research',
                gitCommitHash: '6318b20'
            });
            assert.ok(run1.runId.startsWith('run_'));
            assert.strictEqual(run1.attemptNumber, 1);
            assert.strictEqual(run1.status, 'running');

            // STEP 6: Create Interactive Session
            const session = sessRepo.create({
                projectId: project.projectId,
                workspaceId: workspace.workspaceId
            });
            assert.ok(session.sessionId.startsWith('sess_'));
            assert.strictEqual(session.status, 'active');

            // STEP 7: Attach TaskRun to Session (M:N)
            sessRepo.attachRun(session.sessionId, run1.runId, 'attached');
            const attachedRuns = sessRepo.getRunsForSession(session.sessionId);
            assert.strictEqual(attachedRuns.length, 1);
            assert.strictEqual(attachedRuns[0].run_id, run1.runId);

            // STEP 8: Write TaskEvent (Append-only audit trail)
            const event1 = eventRepo.append({
                taskId: task.taskId,
                runId: run1.runId,
                eventType: 'tool_execution',
                payload: { tool: 'filesystem_read', target: 'src/crawler.js', line: 42 }
            });
            assert.ok(event1.eventId > 0);
            assert.strictEqual(event1.eventType, 'tool_execution');

            // STEP 9: Create Checkpoint
            const checkpoint = cpRepo.create({
                taskId: task.taskId,
                runId: run1.runId,
                sessionId: session.sessionId,
                status: 'running',
                state: { phase: 'inspection', filesChecked: ['src/crawler.js'] }
            });
            assert.ok(checkpoint.checkpointId.startsWith('checkpoint_'));
            assert.strictEqual(checkpoint.version, 1);
            assert.strictEqual(checkpoint.status, 'running');

            // STEP 10: Update Checkpoint via CAS
            const casResult = cpRepo.updateCas(checkpoint.checkpointId, {
                status: 'running',
                state: { phase: 'analysis_complete', identifiedBug: 'missing exam_quota field' }
            }, 1);
            assert.ok(casResult.record);
            assert.strictEqual(casResult.record.version, 2);
            assert.strictEqual(casResult.record.state.phase, 'analysis_complete');

            // STEP 11: Enqueue Sync Outbox
            const outbox = outboxRepo.enqueue({
                entityType: 'checkpoint',
                entityId: checkpoint.checkpointId,
                operation: 'UPDATE',
                payload: { version: 2 }
            });
            assert.strictEqual(outbox.status, 'pending');

            // STEP 12: Simulate Service Shutdown (Close DB connection)
            db.close();
            assert.strictEqual(db.open, false, 'Database connection successfully closed');

            // STEP 13: Simulate Service Restart (Reopen DB connection)
            db = openDatabase(dbPath);
            assert.strictEqual(db.open, true, 'Database reopened across restart');

            const newProjRepo = new ProjectRepository(db);
            const newWsRepo = new WorkspaceRepository(db);
            const newTaskRepo = new TaskRepository(db);
            const newRunRepo = new TaskRunRepository(db);
            const newEventRepo = new TaskEventRepository(db);
            const newCpRepo = new CheckpointRepository(db);

            // STEP 14: Read back all persisted entities
            const restoredProject = newProjRepo.getById(project.projectId);
            assert.strictEqual(restoredProject.name, 'Admission AI Platform');

            const restoredWs = newWsRepo.getById(workspace.workspaceId);
            assert.strictEqual(restoredWs.name, 'admission-crawler-local');

            const restoredTask = newTaskRepo.getById(task.taskId);
            assert.strictEqual(restoredTask.title, 'Fix crawler quota parsing');

            const restoredEvents = newEventRepo.listByTask(task.taskId);
            assert.strictEqual(restoredEvents.length, 1);
            assert.strictEqual(restoredEvents[0].payload.target, 'src/crawler.js');

            const restoredCp = newCpRepo.getById(checkpoint.checkpointId);
            assert.strictEqual(restoredCp.version, 2);
            assert.strictEqual(restoredCp.state.identifiedBug, 'missing exam_quota field');

            // STEP 15: Run Recovery Service on interrupted running task
            const recoveryReport = recoverInterruptedSqliteTasks(db);
            assert.strictEqual(recoveryReport.scanned, 1, 'Should scan the 1 interrupted running task');
            assert.strictEqual(recoveryReport.markedBlocked, 1, 'Should mark interrupted task as blocked for safety');

            const postRecoveryTask = newTaskRepo.getById(task.taskId);
            assert.strictEqual(postRecoveryTask.status, 'blocked');
            assert.ok(postRecoveryTask.errorSummary.includes('Interrupted by server restart'));

            const postRecoveryCp = newCpRepo.getById(checkpoint.checkpointId);
            assert.strictEqual(postRecoveryCp.status, 'paused');

            db.close();
        } finally {
            // Never leave a locked handle behind: a failing assertion must not
            // surface as an opaque EPERM when the temp dir is removed.
            try { if (db && db.open) db.close(); } catch { /* already closed */ }
            if (originalDbUrl !== undefined) {
                process.env.DATABASE_URL = originalDbUrl;
            }
            if (fs.existsSync(tempDir)) {
                fs.rmSync(tempDir, { recursive: true, force: true });
            }
        }
    });
});
