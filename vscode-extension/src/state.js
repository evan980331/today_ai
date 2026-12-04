// Pure presentation helpers shared by the tree view, webview and tests.
// No vscode import here so the logic is unit-testable with plain Node.

const STATUS_META = {
    running: { bucket: 'running', icon: 'sync~spin', label: '執行中' },
    pending: { bucket: 'waiting', icon: 'clock', label: '等待中' },
    blocked: { bucket: 'waiting', icon: 'warning', label: '受阻' },
    handoff: { bucket: 'waiting', icon: 'arrow-right', label: '交接中' },
    paused: { bucket: 'waiting', icon: 'debug-pause', label: '暫停' },
    completed: { bucket: 'completed', icon: 'pass', label: '完成' },
    failed: { bucket: 'failed', icon: 'error', label: '失敗' },
    cancelled: { bucket: 'failed', icon: 'circle-slash', label: '取消' }
};

function statusMeta(status) {
    return STATUS_META[status] || { bucket: 'unknown', icon: 'question', label: status || '未知' };
}

// P5.18: a Task *status* alone cannot express the difference between "created
// but never dispatched", "queued for a worker" and "actually executing", so the
// UI groups Task + dispatch + queue into one explicit stage.
const STAGE_META = {
    draft: { label: '待派遣', hint: '尚未派遣 Worker' },
    queued: { label: '排隊中', hint: '已送出派遣，等待 Worker／模型資源' },
    running: { label: '執行中', hint: 'Worker 正在執行' },
    approval: { label: '等待審核', hint: '有變更等待你核准' },
    paused: { label: '已暫停', hint: '可繼續或取消' },
    completed: { label: '已完成', hint: '' },
    failed: { label: '失敗', hint: '查看錯誤與最近事件' },
    cancelled: { label: '取消', hint: '' },
    unknown: { label: '未知', hint: '' }
};

const DISPATCH_ACTIVE = ['pending', 'queued', 'running', 'scheduled'];

function taskStage(task = {}) {
    const status = task.status;
    if (status === 'completed') return 'completed';
    if (status === 'failed') return 'failed';
    if (status === 'cancelled') return 'cancelled';
    if (status === 'waiting_approval') return 'approval';
    if (status === 'running') return 'running';
    if (status === 'paused') return 'paused';
    if (status === 'blocked' || status === 'handoff') return 'queued';
    const dispatchStatus = task.dispatch && task.dispatch.status;
    const queueStatus = task.queue && task.queue.status;
    if (queueStatus || DISPATCH_ACTIVE.includes(dispatchStatus)) return 'queued';
    return 'draft';
}

function stageMeta(task = {}) {
    const stage = taskStage(task);
    return { stage, ...STAGE_META[stage] };
}

/** "Auto" or the worker the operator named, never the runtime walk-in. */
function selectionLabel(selection, workers = []) {
    if (!selection || selection.mode !== 'manual') return 'Auto（Stella Orchestrator 選擇）';
    const worker = workers.find((w) => w.workerId === selection.workerId);
    return `指定 Worker：${selection.workerName || (worker && worker.name) || selection.workerId}`;
}

function dispatchLabel(dispatch) {
    if (!dispatch) return '尚未派遣';
    const map = {
        pending: '派遣準備中', queued: '已排隊', running: '已開始',
        completed: '完成', failed: '失敗', abandoned: '已放棄'
    };
    return map[dispatch.status] || dispatch.status || '未知';
}

function truncate(value, max = 80) {
    const text = String(value === null || value === undefined ? '' : value);
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function summarizeTask(task = {}) {
    const meta = statusMeta(task.status);
    return {
        taskId: task.taskId,
        label: truncate(task.title || task.goal || task.taskId, 70),
        description: `${meta.label}${task.workspaceId ? ` · ${task.workspaceId}` : ''}`,
        status: task.status,
        bucket: meta.bucket,
        icon: meta.icon
    };
}

/** Proposal ids recorded by the coding pipeline inside task_events. */
function proposalsFromSnapshot(snapshot = {}) {
    const out = [];
    for (const event of Array.isArray(snapshot.events) ? snapshot.events : []) {
        if (event.type !== 'coding_change_proposal') continue;
        const payload = event.payload || {};
        const proposalId = payload.proposalId || null;
        if (proposalId && !out.some((p) => p.proposalId === proposalId)) {
            out.push({ proposalId, files: payload.files || [], at: event.at });
        }
    }
    return out;
}

/**
 * Children of one Task in the tree: progress, session, queue, checkpoint,
 * handoff, artifacts and one row per Change Proposal.
 */
function taskChildren(snapshot = {}) {
    const children = [];
    children.push({ kind: 'info', label: '狀態', description: snapshot.status || '未知', taskId: snapshot.taskId });
    if (snapshot.workerId) {
        children.push({
            kind: 'info',
            label: 'Worker',
            description: `${snapshot.workerId}${snapshot.workerVersion ? ` v${snapshot.workerVersion}` : ''}`,
            taskId: snapshot.taskId
        });
    }
    if (snapshot.modelProfile || snapshot.model) {
        children.push({
            kind: 'info',
            label: 'Model Profile',
            description: snapshot.modelProfile || `${snapshot.model}（未登錄 Profile）`,
            taskId: snapshot.taskId
        });
    }
    if (snapshot.run) {
        children.push({
            kind: 'info',
            label: 'TaskRun',
            description: `${snapshot.run.runId} · ${snapshot.run.status} · attempt ${snapshot.run.attempt}`,
            taskId: snapshot.taskId
        });
    }
    if (snapshot.session) {
        children.push({
            kind: 'info',
            label: 'Session',
            description: `${snapshot.session.sessionId} · ${snapshot.session.status}`,
            taskId: snapshot.taskId
        });
    }
    if (snapshot.queue) {
        children.push({
            kind: 'info',
            label: 'Queue',
            description: `${snapshot.queue.status} · ${snapshot.queue.attempts}/${snapshot.queue.maxAttempts}`,
            taskId: snapshot.taskId
        });
    }
    if (snapshot.checkpoint) {
        children.push({
            kind: 'checkpoint',
            label: 'Checkpoint',
            description: `${snapshot.checkpoint.status} v${snapshot.checkpoint.version}`,
            taskId: snapshot.taskId
        });
    }
    if (snapshot.handoff) {
        children.push({
            kind: 'handoff',
            label: 'Handoff',
            description: `${snapshot.handoff.status}${snapshot.handoff.reason ? ` · ${snapshot.handoff.reason}` : ''}`,
            taskId: snapshot.taskId
        });
    }
    const artifacts = Array.isArray(snapshot.artifacts) ? snapshot.artifacts : [];
    if (artifacts.length) {
        children.push({
            kind: 'artifacts',
            label: `Artifacts (${artifacts.length})`,
            description: artifacts.map((a) => a.relPath).slice(0, 2).join(', '),
            taskId: snapshot.taskId
        });
    }
    children.push({ kind: 'actions', label: 'Git Diff', description: '檢視目前 workspace 變更', taskId: snapshot.taskId });
    for (const proposal of proposalsFromSnapshot(snapshot)) {
        children.push({
            kind: 'proposal',
            label: `Proposal ${proposal.proposalId.slice(0, 16)}…`,
            description: `${proposal.files.length} 個檔案 · 等待核准`,
            taskId: snapshot.taskId,
            proposalId: proposal.proposalId
        });
    }
    return children;
}

function escapeHtml(value) {
    return String(value === null || value === undefined ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/** Self-contained task detail page (no remote assets). */
function renderTaskWebview(snapshot = {}, { coreUrl = '' } = {}) {
    const meta = statusMeta(snapshot.status);
    const proposals = proposalsFromSnapshot(snapshot);
    const events = (Array.isArray(snapshot.events) ? snapshot.events : []).slice(0, 12);
    const artifacts = Array.isArray(snapshot.artifacts) ? snapshot.artifacts : [];
    const rows = [
        ['Task', snapshot.taskId],
        ['狀態', `${meta.label}（${snapshot.status || '-'}）`],
        ['Worker', snapshot.workerId ? `${snapshot.workerId}${snapshot.workerVersion ? ` v${snapshot.workerVersion}` : ''}` : '-'],
        ['Model Profile', snapshot.modelProfile || snapshot.model || '-'],
        ['TaskRun', snapshot.run ? `${snapshot.run.runId}（${snapshot.run.status}）` : '-'],
        ['Session', snapshot.session ? `${snapshot.session.sessionId}（${snapshot.session.status}）` : '-'],
        ['Queue', snapshot.queue ? `${snapshot.queue.status} ${snapshot.queue.attempts}/${snapshot.queue.maxAttempts}` : '-'],
        ['Checkpoint', snapshot.checkpoint ? `${snapshot.checkpoint.checkpointId}（${snapshot.checkpoint.status}）` : '-'],
        ['Handoff', snapshot.handoff ? `${snapshot.handoff.handoffId}（${snapshot.handoff.status}）` : '-']
    ];
    const proposalHtml = proposals.length
        ? proposals.map((p) => `
            <div class="card">
              <div><strong>${escapeHtml(p.proposalId)}</strong></div>
              <div class="muted">${escapeHtml((p.files || []).join(', ') || '無檔案清單')}</div>
              <div class="actions">
                <button data-approve="${escapeHtml(p.proposalId)}">Approve</button>
                <button class="secondary" data-reject="${escapeHtml(p.proposalId)}">Reject</button>
              </div>
            </div>`).join('')
        : '<p class="muted">目前沒有等待審核的 Change Proposal。</p>';
    const artifactHtml = artifacts.length
        ? `<ul>${artifacts.map((a) => `<li>${escapeHtml(a.relPath)} <span class="muted">(${a.sizeBytes} bytes)</span></li>`).join('')}</ul>`
        : '<p class="muted">沒有 Artifact。</p>';
    const eventHtml = events.length
        ? `<ul>${events.map((e) => `<li><span class="muted">${escapeHtml(e.at)}</span> ${escapeHtml(e.type)}</li>`).join('')}</ul>`
        : '<p class="muted">沒有事件。</p>';

    return `<!DOCTYPE html>
<html lang="zh-Hant"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
<title>Stella Task</title>
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 16px; }
  h1 { font-size: 1.2rem; margin: 0 0 4px; }
  .muted { color: var(--vscode-descriptionForeground); }
  table { border-collapse: collapse; margin: 12px 0; width: 100%; }
  th, td { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border); vertical-align: top; }
  th { width: 150px; font-weight: 600; }
  .card { border: 1px solid var(--vscode-panel-border); border-radius: 6px; padding: 10px; margin: 8px 0; }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: 0; padding: 4px 10px; border-radius: 4px; cursor: pointer; }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  .actions { margin-top: 6px; display: flex; gap: 8px; }
  h2 { font-size: 1rem; margin-top: 20px; }
</style></head>
<body>
  <h1>${escapeHtml(snapshot.title || snapshot.taskId || 'Task')}</h1>
  <div class="muted">${escapeHtml(coreUrl)}</div>
  <table>${rows.map(([k, v]) => `<tr><th>${escapeHtml(k)}</th><td>${escapeHtml(v)}</td></tr>`).join('')}</table>
  <h2>Change Proposals</h2>${proposalHtml}
  <h2>Artifacts</h2>${artifactHtml}
  <h2>最近事件</h2>${eventHtml}
  <button id="refresh">重新整理</button>
  <script>
    const vscode = acquireVsCodeApi();
    document.getElementById('refresh').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
    for (const btn of document.querySelectorAll('[data-approve]')) {
      btn.addEventListener('click', () => vscode.postMessage({ type: 'approve', proposalId: btn.dataset.approve }));
    }
    for (const btn of document.querySelectorAll('[data-reject]')) {
      btn.addEventListener('click', () => vscode.postMessage({ type: 'reject', proposalId: btn.dataset.reject }));
    }
  </script>
</body></html>`;
}

function filterTasks(tasks = [], { filter = 'all', query = '' } = {}) {
    const q = String(query || '').trim().toLowerCase();
    const stageFilters = new Set(Object.keys(STAGE_META));
    return (Array.isArray(tasks) ? tasks : []).filter((task) => {
        const meta = statusMeta(task.status);
        if (filter && filter !== 'all') {
            if (stageFilters.has(filter)) {
                if (taskStage(task) !== filter) return false;
            } else if (meta.bucket !== filter && task.status !== filter) {
                return false;
            }
        }
        if (!q) return true;
        const worker = task.worker ? `${task.worker.name || ''} ${task.worker.workerId || ''}` : '';
        return `${task.title || ''} ${task.goal || ''} ${task.taskId || ''} ${worker}`.toLowerCase().includes(q);
    });
}

function proposalStats(proposal = {}) {
    let additions = 0;
    let deletions = 0;
    for (const change of Array.isArray(proposal.changes) ? proposal.changes : []) {
        const diff = String(change.diff || '');
        for (const line of diff.split('\n')) {
            if (line.startsWith('+') && !line.startsWith('+++')) additions += 1;
            else if (line.startsWith('-') && !line.startsWith('---')) deletions += 1;
        }
    }
    return { additions, deletions, files: (proposal.changes || []).length };
}

function taskActions(status) {
    const terminal = ['completed', 'failed', 'cancelled'].includes(status);
    return {
        dispatch: !terminal && ['pending', 'paused'].includes(status),
        pause: !terminal && status !== 'paused',
        resume: status === 'paused',
        cancel: !terminal
    };
}

function taskDetail(snapshot = {}) {
    const meta = statusMeta(snapshot.status);
    const stage = stageMeta(snapshot);
    return {
        taskId: snapshot.taskId || null,
        title: snapshot.title || snapshot.taskId || 'Task',
        status: snapshot.status || 'unknown',
        statusLabel: meta.label,
        bucket: meta.bucket,
        stage: stage.stage,
        stageLabel: stage.label,
        selection: snapshot.workerSelection || null,
        selectionLabel: selectionLabel(snapshot.workerSelection, []),
        dispatchLabel: dispatchLabel(snapshot.dispatch),
        dispatchStatus: snapshot.dispatch ? snapshot.dispatch.status : null,
        worker: snapshot.workerId ? `${snapshot.workerId}${snapshot.workerVersion ? ` v${snapshot.workerVersion}` : ''}` : null,
        workerName: snapshot.workerName || null,
        model: snapshot.modelProfile || snapshot.model || null,
        run: snapshot.run ? { id: snapshot.run.runId, status: snapshot.run.status, attempt: snapshot.run.attempt } : null,
        session: snapshot.session ? { id: snapshot.session.sessionId, status: snapshot.session.status } : null,
        queue: snapshot.queue ? { status: snapshot.queue.status, attempts: snapshot.queue.attempts, maxAttempts: snapshot.queue.maxAttempts } : null,
        checkpoint: snapshot.checkpoint ? { id: snapshot.checkpoint.checkpointId, status: snapshot.checkpoint.status } : null,
        handoff: snapshot.handoff ? { id: snapshot.handoff.handoffId, status: snapshot.handoff.status } : null,
        artifacts: Array.isArray(snapshot.artifacts) ? snapshot.artifacts : [],
        actions: taskActions(snapshot.status),
        events: (Array.isArray(snapshot.events) ? snapshot.events : []).slice(0, 20)
    };
}

module.exports = {
    STATUS_META,
    STAGE_META,
    statusMeta,
    taskStage,
    stageMeta,
    selectionLabel,
    dispatchLabel,
    summarizeTask,
    proposalsFromSnapshot,
    taskChildren,
    renderTaskWebview,
    escapeHtml,
    truncate,
    filterTasks,
    proposalStats,
    taskActions,
    taskDetail
};
