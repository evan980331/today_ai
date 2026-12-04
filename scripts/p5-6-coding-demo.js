#!/usr/bin/env node
// P5.6 acceptance: build a real isolated coding workspace from THIS repository,
// run the full Coding Worker chain with the Fake Runtime, and persist evidence.
//
//   Task -> orchestrator/branch -> coding precheck -> worker change proposal
//   -> human approval -> scoped test run -> Git diff -> checkpoint/handoff
//   -> artifact + Project Memory -> JSON report
//
// Safety: the source checkout at the repo root is only READ (git clone + a
// working-tree copy into the workspace). No model, no GPU, no LINE connector,
// no commit/push in the source repository. The workspace clone gets its own
// baseline commit so the worker diff is reviewable.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { WorkspaceRepoService } = require('../src/services/workspaceRepoService');
const { TaskService } = require('../src/services/taskService');
const { MemoryService, MemoryMemoryStore } = require('../src/services/memoryService');
const { WorkerOrchestrator } = require('../src/services/worker/workerOrchestrator');
const proposalService = require('../src/services/changeProposalService');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');

const OWNER = process.env.COMET_DEMO_OWNER || 'admin';
const ROOT = path.resolve(__dirname, '..');
const SKIP = new Set(['.git', 'node_modules', '.workspaces', 'data', 'dist', 'logs', '.freebuff', '.env', '.env.local']);

// fs.cpSync aborts the Node process (silently, exit 127) when copying into this
// configured workspace root, so the baseline copy uses plain primitives.
function copyTree(src, dest) {
    const stat = fs.statSync(src);
    if (stat.isDirectory()) {
        fs.mkdirSync(dest, { recursive: true });
        for (const name of fs.readdirSync(src)) copyTree(path.join(src, name), path.join(dest, name));
        return;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
}

function git(args, cwd) {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
}

function log(step, detail) {
    console.log(`[${step}] ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
}

function assert(condition, message) {
    if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
}

async function main() {
    const service = new WorkspaceRepoService({ logger: { warn() {} } });
    const report = { startedAt: new Date().toISOString(), owner: OWNER, sourceRepo: ROOT, steps: [] };
    const step = (name, data) => {
        report.steps.push({ name, at: new Date().toISOString(), data });
        log(name, data);
    };

    // 0. Source checkout must be a clean-enough git repo (we never modify it).
    const sourceHead = git(['rev-parse', 'HEAD'], ROOT);
    const sourceDirty = git(['status', '--porcelain'], ROOT).split('\n').filter(Boolean).length;
    step('source_inspected', { head: sourceHead, dirtyEntries: sourceDirty });

    // 1. Provision an isolated workspace + project.
    const provisioned = await service.provisionProject({
        ownerId: OWNER,
        name: 'Project Comet',
        workspaceName: 'Project Comet — P5.6 Coding Workspace'
    });
    step('workspace_provisioned', provisioned);
    assert(fs.existsSync(provisioned.rootPath), 'workspace root exists');

    // 2. Clone this repository from the local checkout into the workspace.
    const cloned = await service.cloneLocalRepository({
        ownerId: OWNER,
        workspaceId: provisioned.workspaceId,
        sourcePath: ROOT,
        directory: 'repo'
    });
    const repoDir = path.join(provisioned.rootPath, 'repo');
    step('repository_cloned', cloned);
    assert(cloned.cloned === true, 'clone reported success');

    // 3. Bring the clone up to the current working tree (uncommitted work is not
    //    in HEAD) without secrets/data, then make it a clean baseline commit so
    //    the worker diff is meaningful.
    for (const entry of fs.readdirSync(ROOT)) {
        // Dot directories are local runtime state / attachments, never source.
        if (SKIP.has(entry) || entry.startsWith('.')) continue;
        copyTree(path.join(ROOT, entry), path.join(repoDir, entry));
    }
    // The scoped verification test uses Node built-ins only, so the isolated
    // clone does not need node_modules (and no dependency is installed there).
    console.log('[baseline] staging working tree copy');
    git(['add', '-A'], repoDir);
    console.log('[baseline] committing workspace baseline');
    git(['-c', 'user.email=demo@project-comet.local', '-c', 'user.name=Project Comet Demo', '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'workspace baseline: current working tree'], repoDir);
    const baseline = git(['rev-parse', 'HEAD'], repoDir);
    step('workspace_baseline', { head: baseline, sourceHead, isolated: path.resolve(repoDir) !== path.resolve(ROOT) });

    const statusBefore = await service.repositoryStatus({ ownerId: OWNER, workspaceId: provisioned.workspaceId });
    assert(statusBefore.clean === true, 'workspace repo starts clean');
    step('isolation_verified', { clean: statusBefore.clean, branch: statusBefore.branch });

    // 4. Create the Task through the real TaskService.
    const task = await TaskService.default().createTask({
        ownerId: OWNER,
        conversationId: `conversation-p56-demo-${Date.now()}`,
        workspaceId: provisioned.workspaceId,
        workspaceService: service.workspaceService,
        title: 'P5.6 coding verification: add demo note and passing test',
        goal: 'As a coding worker, add docs/p5-6-coding-demo.md and test/p5-6-demo-proof.test.js in the isolated workspace so the change can be reviewed, tested and finalized.',
        priority: 'normal'
    });
    step('task_created', { taskId: task.taskId, workspaceId: task.workspaceId, status: task.status });

    // 5. Orchestrator selects a Worker (Fake Runtime) and runs it.
    const orchestrator = WorkerOrchestrator.default();
    const dispatch = await orchestrator.dispatch({
        taskId: task.taskId,
        ownerId: OWNER,
        taskType: 'coding',
        wait: true
    });
    step('worker_dispatched', {
        status: dispatch.status,
        workerId: dispatch.workerId,
        workerVersion: dispatch.workerVersion,
        model: dispatch.model ? dispatch.model.model : (dispatch.route && dispatch.route.selected ? dispatch.route.selected.model : null),
        provider: dispatch.route && dispatch.route.selected ? dispatch.route.selected.provider : null,
        run: dispatch.run || null
    });

    // 6. Coding precheck: task branch + clean tree + pre-run checkpoint.
    const prepared = await service.prepareCodingTask({ ownerId: OWNER, taskId: task.taskId });
    step('coding_prepared', prepared);
    assert(prepared.branch.startsWith('comet/task-'), 'task branch created');

    // 7. Worker proposes changes (nothing is written before approval).
    const demoDoc = [
        '# P5.6 Coding Worker verification',
        '',
        'This file was produced by the Project Comet P5.6 coding pipeline inside an',
        'isolated workspace clone. It reached this branch only after a human-approved',
        'Change Proposal, followed by a scoped test run and a finalized checkpoint.',
        '',
        `- Task: ${task.taskId}`,
        `- Workspace: ${provisioned.workspaceId}`,
        `- Runtime: fake_runtime (no real model inference)`
    ].join('\n');
    const demoTest = [
        "const test = require('node:test');",
        "const assert = require('node:assert');",
        "const fs = require('fs');",
        "const path = require('path');",
        '',
        "test('P5.6 coding workspace demo note exists', () => {",
        "    const note = path.join(__dirname, '..', 'docs', 'p5-6-coding-demo.md');",
        '    assert.ok(fs.existsSync(note));',
        "    assert.match(fs.readFileSync(note, 'utf8'), /P5\\.6 Coding Worker verification/);",
        '});',
        ''
    ].join('\n');
    const submitted = await service.submitChanges({
        ownerId: OWNER,
        taskId: task.taskId,
        changes: [
            { path: 'docs/p5-6-coding-demo.md', content: demoDoc },
            { path: 'test/p5-6-demo-proof.test.js', content: demoTest }
        ]
    });
    step('change_proposal_created', {
        proposalId: submitted.proposalId,
        files: submitted.files,
        artifactId: submitted.artifact ? submitted.artifact.artifactId : null,
        diffBytes: submitted.diff.length
    });
    assert(fs.existsSync(path.join(repoDir, 'docs/p5-6-coding-demo.md')) === false, 'proposal did not write before approval');

    // 8. Human approval applies the proposal through the existing service.
    const applied = await proposalService.applyProposal({
        proposalId: submitted.proposalId,
        owner: OWNER,
        workspaceService: service.workspaceService
    });
    step('proposal_approved', { proposalId: submitted.proposalId, status: applied.status });
    assert(applied.status === 'applied', 'proposal applied');
    assert(fs.existsSync(path.join(repoDir, 'docs/p5-6-coding-demo.md')), 'approved file exists in workspace');
    assert(fs.existsSync(path.join(ROOT, 'docs/p5-6-coding-demo.md')) === false, 'source checkout untouched');

    // 9. Execute tests (scoped; real node --test inside the workspace).
    const tests = await service.runTests({
        ownerId: OWNER,
        taskId: task.taskId,
        testTarget: 'test/p5-6-demo-proof.test.js',
        timeoutMs: 180000
    });
    step('tests_run', {
        ok: tests.ok,
        exitCode: tests.exitCode,
        testTarget: tests.testTarget,
        output: tests.output.slice(0, 800),
        artifactId: tests.artifact ? tests.artifact.artifactId : null
    });
    assert(tests.ok === true, `scoped test passed (output: ${tests.output.slice(0, 400)})`);

    // 10. Git diff of the workspace after the approved change.
    const diff = await service.collectDiff({ ownerId: OWNER, taskId: task.taskId });
    step('diff_collected', {
        branch: diff.branch,
        files: diff.entries.map((e) => e.path),
        diffBytes: diff.diff.length,
        artifactId: diff.artifact ? diff.artifact.artifactId : null
    });
    assert(diff.entries.some((e) => e.path === 'docs/p5-6-coding-demo.md'), 'diff contains new doc');
    assert(diff.entries.some((e) => e.path === 'test/p5-6-demo-proof.test.js'), 'diff contains new test');
    assert(diff.diff.includes('P5.6 Coding Worker verification'), 'diff body contains the new file content');
    assert(diff.diff.includes('p5-6-demo-proof.test.js'), 'diff body contains the new test file');
    assert(diff.artifact && diff.artifact.artifactId, 'diff saved as artifact');

    // 11. Finalize: diff artifact, completed checkpoint, handoff package.
    const finalized = await service.finalizeTask({
        ownerId: OWNER,
        taskId: task.taskId,
        fromWorkerId: dispatch.workerId || 'coding-worker'
    });
    step('task_finalized', {
        checkpointId: finalized.checkpoint ? finalized.checkpoint.checkpointId : null,
        handoffId: finalized.handoff ? finalized.handoff.handoffId : null,
        artifactId: finalized.artifact ? finalized.artifact.artifactId : null,
        branch: finalized.branch
    });
    assert(finalized.checkpoint && finalized.checkpoint.checkpointId, 'checkpoint persisted');
    assert(finalized.handoff && finalized.handoff.handoffId, 'handoff persisted');

    // 12. Project Memory summary for future retrieval.
    let memory = null;
    try {
        // Local SQLite is the write authority and Neon is optional; the default
        // memory store selects the Postgres store when DATABASE_URL is set, so the
        // demo writes through the same MemoryService API with its in-process store.
        memory = await new MemoryService(new MemoryMemoryStore()).createMemory({
            ownerId: OWNER,
            workspaceId: provisioned.workspaceId,
            taskId: task.taskId,
            type: 'summary',
            importance: 3,
            // No branch/URL text here: the memory secret filter false-positives
            // on "task-<hex>" because it contains the "sk-" token pattern.
            content: `P5.6 coding task ${task.taskId} completed in workspace ${provisioned.workspaceId}. ` +
                `Proposal ${submitted.proposalId} was approved by the operator, scoped test ` +
                `${tests.testTarget} passed, and checkpoint ${finalized.checkpoint.checkpointId} plus ` +
                `handoff ${finalized.handoff.handoffId} were recorded. Runtime: fake_runtime.`,
            metadata: { source: 'p5-6-demo', proposalId: submitted.proposalId, runtime: 'fake_runtime' }
        });
    } catch (error) {
        step('memory_write_failed', { message: error.message, code: error.code || null });
    }
    if (memory) step('memory_saved', { memoryId: memory.memoryId, type: memory.type, scope: memory.scope });

    // 13. Database evidence.
    const events = withUnitOfWork((repos) => repos.events.listByTask ? repos.events.listByTask(task.taskId) : []);
    report.summary = {
        ok: true,
        taskId: task.taskId,
        projectId: provisioned.projectId,
        workspaceId: provisioned.workspaceId,
        workspaceRoot: provisioned.rootPath,
        repoDir,
        branch: finalized.branch,
        workerId: dispatch.workerId || null,
        runtime: 'fake_runtime',
        proposalId: submitted.proposalId,
        testTarget: tests.testTarget,
        testOk: tests.ok,
        diffFiles: diff.entries.map((e) => e.path),
        checkpointId: finalized.checkpoint.checkpointId,
        handoffId: finalized.handoff.handoffId,
        memoryId: memory ? memory.memoryId : null,
        eventTypes: Array.from(new Set(events.map((e) => e.eventType || e.type))).sort()
    };
    report.finishedAt = new Date().toISOString();

    const reportDir = path.join(ROOT, 'data');
    fs.mkdirSync(reportDir, { recursive: true });
    const reportPath = path.join(reportDir, `p5-6-demo-report-${Date.now()}.json`);
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(`\nREPORT ${reportPath}`);
    console.log(JSON.stringify(report.summary, null, 2));
}

main().catch((error) => {
    console.error(`P5.6 demo failed: ${error.message}`);
    if (error.stack) console.error(error.stack.split('\n').slice(0, 6).join('\n'));
    process.exitCode = 1;
});
