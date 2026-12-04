// Presentation-model tests: status buckets, tree children and webview safety.
const test = require('node:test');
const assert = require('node:assert');
const {
    summarizeTask, taskChildren, proposalsFromSnapshot, renderTaskWebview, escapeHtml, statusMeta,
    filterTasks, proposalStats, taskActions, taskDetail
} = require('../src/state');

const SNAPSHOT = {
    taskId: 'task_demo',
    title: '<b>Fix bug</b>',
    status: 'running',
    workerId: 'worker_1',
    workerVersion: 2,
    modelProfile: 'fake:fake-model',
    run: { runId: 'run_1', status: 'running', attempt: 1 },
    session: { sessionId: 'sess_1', status: 'active' },
    queue: { status: 'leased', attempts: 1, maxAttempts: 3 },
    checkpoint: { checkpointId: 'cp_1', status: 'running', version: 1 },
    handoff: { handoffId: 'h_1', status: 'pending', reason: 'review' },
    artifacts: [{ artifactId: 'art_1', relPath: '.comet/artifacts/task_demo/a.diff', sizeBytes: 12 }],
    events: [
        { type: 'coding_change_proposal', at: '2026-01-01T00:00:00Z', payload: { proposalId: 'prop_1', files: ['README.md'] } },
        { type: 'coding_change_proposal', at: '2026-01-01T00:00:01Z', payload: { proposalId: 'prop_1', files: ['README.md'] } },
        { type: 'coding_tests_run', at: '2026-01-01T00:00:02Z', payload: { ok: true } }
    ]
};

test.describe('Stella task presentation', () => {
    test('1. status buckets distinguish running, waiting, completed and failed', () => {
        assert.strictEqual(statusMeta('running').bucket, 'running');
        assert.strictEqual(statusMeta('pending').bucket, 'waiting');
        assert.strictEqual(statusMeta('blocked').bucket, 'waiting');
        assert.strictEqual(statusMeta('completed').bucket, 'completed');
        assert.strictEqual(statusMeta('failed').bucket, 'failed');
        assert.strictEqual(statusMeta('mystery').bucket, 'unknown');
    });

    test('2. summarizeTask keeps the task id and a bounded label', () => {
        const out = summarizeTask({ taskId: 'task_1', title: 'x'.repeat(200), status: 'pending', workspaceId: 'ws_1' });
        assert.strictEqual(out.taskId, 'task_1');
        assert.ok(out.label.length <= 70);
        assert.match(out.description, /等待中/);
    });

    test('3. tree children expose run, session, checkpoint, handoff, artifacts and proposals', () => {
        const kinds = taskChildren(SNAPSHOT).map((c) => c.kind);
        for (const expected of ['info', 'checkpoint', 'handoff', 'artifacts', 'actions', 'proposal']) {
            assert.ok(kinds.includes(expected), `missing ${expected}`);
        }
        const proposal = taskChildren(SNAPSHOT).find((c) => c.kind === 'proposal');
        assert.strictEqual(proposal.proposalId, 'prop_1');
    });

    test('4. proposals are de-duplicated across repeated events', () => {
        const proposals = proposalsFromSnapshot(SNAPSHOT);
        assert.strictEqual(proposals.length, 1);
        assert.deepStrictEqual(proposals[0].files, ['README.md']);
    });

    test('5. webview escapes user content and includes approve/reject controls', () => {
        const html = renderTaskWebview(SNAPSHOT, { coreUrl: 'http://127.0.0.1:3000' });
        assert.ok(!html.includes('<b>Fix bug</b>'), 'raw HTML title must be escaped');
        assert.ok(html.includes('&lt;b&gt;Fix bug&lt;/b&gt;'));
        assert.ok(html.includes('data-approve="prop_1"'));
        assert.ok(html.includes('data-reject="prop_1"'));
        assert.ok(html.includes('fake:fake-model'));
        assert.strictEqual(escapeHtml(`"'&<>`), '&quot;&#39;&amp;&lt;&gt;');
    });

    test('6. an empty snapshot still renders without throwing', () => {
        const html = renderTaskWebview({}, {});
        assert.match(html, /沒有 Artifact/);
        assert.match(html, /沒有事件|沒有 Change Proposal/);
    });

    test('7. task filters use status buckets and a bounded query', () => {
        const tasks = [
            { taskId: 'task_1', title: 'Fix login', status: 'running' },
            { taskId: 'task_2', title: 'Add docs', status: 'completed' },
            { taskId: 'task_3', title: 'Blocked one', status: 'blocked' }
        ];
        assert.strictEqual(filterTasks(tasks, { filter: 'running' }).length, 1);
        assert.strictEqual(filterTasks(tasks, { filter: 'completed' }).length, 1);
        assert.strictEqual(filterTasks(tasks, { filter: 'waiting' }).length, 1);
        assert.strictEqual(filterTasks(tasks, { filter: 'all', query: 'docs' }).length, 1);
        assert.strictEqual(filterTasks(tasks, { filter: 'all', query: 'missing' }).length, 0);
    });

    test('8. proposal stats count added/removed lines', () => {
        const stats = proposalStats({
            changes: [
                { diff: '--- a\n+++ b\n-old\n+new\n+more\n' },
                { diff: '+++ b\n+one\n' }
            ]
        });
        assert.strictEqual(stats.additions, 3);
        assert.strictEqual(stats.deletions, 1);
        assert.strictEqual(stats.files, 2);
    });

    test('9. task actions follow the status and detail is bounded', () => {
        assert.deepStrictEqual(taskActions('running'), { dispatch: false, pause: true, resume: false, cancel: true });
        assert.deepStrictEqual(taskActions('paused'), { dispatch: true, pause: false, resume: true, cancel: true });
        assert.deepStrictEqual(taskActions('completed'), { dispatch: false, pause: false, resume: false, cancel: false });
        const detail = taskDetail(SNAPSHOT);
        assert.strictEqual(detail.statusLabel, '執行中');
        assert.strictEqual(detail.artifacts.length, 1);
        assert.strictEqual(detail.events.length, 3);
        assert.strictEqual(taskDetail({ status: 'failed' }).statusLabel, '失敗');
    });
});
