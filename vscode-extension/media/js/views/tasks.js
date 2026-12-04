import { h, button, card, empty, section } from '../dom.js';

// Ordered so the lifecycle reads top-to-bottom and "never dispatched" can never
// be confused with "queued" or "running".
const FILTERS = [
    ['all', '全部'],
    ['draft', '待派遣'],
    ['queued', '排隊中'],
    ['running', '執行中'],
    ['approval', '等待審核'],
    ['paused', '已暫停'],
    ['completed', '已完成'],
    ['failed', '失敗'],
    ['cancelled', '取消']
];

function pill(task) {
    return h('span', {
        className: `pill stage-${task.stage || 'unknown'}`,
        textContent: task.stageLabel || task.stage || '未知'
    });
}

function metaLine(label, value) {
    if (!value) return null;
    return h('div', { className: 'detail-row' }, [
        h('span', { className: 'detail-label', textContent: label }),
        h('span', { className: 'detail-value', textContent: String(value) })
    ]);
}

function timeLabel(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    const diff = Date.now() - date.getTime();
    if (diff < 60_000) return '剛剛';
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分鐘前`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小時前`;
    return date.toLocaleString();
}

function taskCard(task, selected, send) {
    const lines = [];
    lines.push(h('div', { className: 'task-head' }, [
        pill(task),
        h('span', { className: 'task-time', textContent: timeLabel(task.updatedAt) })
    ]));
    lines.push(h('div', { className: 'task-title', textContent: task.title || task.taskId }));
    if (task.workerName) {
        lines.push(h('div', { className: 'task-line' }, [
            h('span', { className: 'task-key', textContent: 'Worker' }),
            h('span', { textContent: `${task.workerName}${task.model ? ` · ${task.model}` : ''}` })
        ]));
    } else if (task.stage === 'draft') {
        lines.push(h('div', { className: 'task-line warn' }, [
            h('span', { className: 'task-key', textContent: 'Worker' }),
            h('span', { textContent: '尚未派遣 Worker' })
        ]));
    }
    if (task.selectionLabel) {
        lines.push(h('div', { className: 'task-line muted' }, [
            h('span', { className: 'task-key', textContent: '選擇' }),
            h('span', { textContent: task.selectionLabel })
        ]));
    }
    const facts = [
        task.queue ? `Queue ${task.queue.status}` : null,
        task.run ? `Run ${task.run.status}` : null,
        task.checkpoint ? `Checkpoint ${task.checkpoint.status}` : null,
        task.dispatch ? `派遣 ${task.dispatch.label}` : null
    ].filter(Boolean);
    if (facts.length) lines.push(h('div', { className: 'task-facts', textContent: facts.join(' · ') }));
    lines.push(h('div', { className: 'task-id', textContent: task.taskId }));
    return card(lines, {
        selected,
        clickable: true,
        onClick: () => send({ type: 'task/select', taskId: task.taskId })
    });
}

function detailView(detail, send) {
    const actions = detail.actions || {};
    const controls = [
        actions.dispatch ? button('派遣', () => send({ type: 'task/action', taskId: detail.taskId, action: 'dispatch' }), { kind: 'primary', small: true }) : null,
        actions.pause ? button('暫停', () => send({ type: 'task/action', taskId: detail.taskId, action: 'pause' }), { small: true }) : null,
        actions.resume ? button('繼續', () => send({ type: 'task/action', taskId: detail.taskId, action: 'resume' }), { kind: 'primary', small: true }) : null,
        actions.cancel ? button('取消', () => send({ type: 'task/action', taskId: detail.taskId, action: 'cancel' }), { kind: 'danger', small: true }) : null,
        button('Diff', () => send({ type: 'diff/open', taskId: detail.taskId, path: null }), { small: true }),
        button('更新', () => send({ type: 'task/select', taskId: detail.taskId }), { small: true })
    ].filter(Boolean);

    const rows = [
        metaLine('Task', detail.taskId),
        metaLine('狀態', `${detail.stageLabel || detail.statusLabel}（${detail.status}）`),
        metaLine('原始選擇', detail.selectionLabel),
        metaLine('實際 Worker', detail.worker ? `${detail.worker}${detail.workerName ? ` · ${detail.workerName}` : ''}` : null),
        metaLine('Model', detail.model),
        metaLine('派遣', detail.dispatchLabel),
        metaLine('Run', detail.run ? `${detail.run.id} · ${detail.run.status} · attempt ${detail.run.attempt}` : null),
        metaLine('Session', detail.session ? `${detail.session.id} · ${detail.session.status}` : null),
        metaLine('Queue', detail.queue ? `${detail.queue.status} · ${detail.queue.attempts}/${detail.queue.maxAttempts}` : null),
        metaLine('Checkpoint', detail.checkpoint ? `${detail.checkpoint.id} · ${detail.checkpoint.status}` : null),
        metaLine('Handoff', detail.handoff ? `${detail.handoff.id} · ${detail.handoff.status}` : null)
    ].filter(Boolean);

    return section(`Task 詳情 · ${detail.stageLabel || detail.statusLabel}`, [
        card([
            h('div', { className: 'detail-head' }, [
                h('div', { className: 'detail-title', textContent: detail.title }),
                pill(detail)
            ]),
            ...rows,
            h('div', { className: 'actions' }, controls)
        ])
    ]);
}

export function renderTasks(root, state, { send }) {
    const tasks = state.tasks || { items: [], filter: 'all', query: '' };
    const items = tasks.items || [];
    const detail = tasks.detail;

    const search = h('input', {
        className: 'task-search',
        type: 'search',
        placeholder: '搜尋任務標題、ID 或 Worker…',
        value: tasks.query || '',
        oninput: (event) => send({ type: 'task/search', query: event.target.value })
    });
    const filterChips = h('div', { className: 'chips' }, FILTERS.map(([value, label]) => {
        const active = (tasks.filter || 'all') === value;
        return button(label, () => send({ type: 'task/filter', filter: value }), {
            kind: active ? 'primary' : 'secondary', small: true
        });
    }));
    root.append(section('任務', [search, filterChips]));

    const filter = tasks.filter || 'all';
    const query = String(tasks.query || '').trim().toLowerCase();
    const visible = items.filter((task) => {
        if (filter !== 'all' && task.stage !== filter) return false;
        if (!query) return true;
        return `${task.title || ''} ${task.taskId || ''} ${task.workerName || ''}`.toLowerCase().includes(query);
    });

    if (!items.length) {
        root.append(empty('尚無任務。在 Chat 描述要做的事，Stella 會建立並派遣。'));
    } else if (!visible.length) {
        root.append(empty('沒有符合篩選條件的任務。'));
    } else {
        root.append(h('div', { className: 'task-count', textContent: `${visible.length} / ${items.length} 個任務` }));
        for (const task of visible) root.append(taskCard(task, tasks.selectedTaskId === task.taskId, send));
    }

    if (!detail) return;
    root.append(detailView(detail, send));

    const events = Array.isArray(detail.events) ? detail.events : [];
    if (events.length) {
        root.append(section('最近事件', [h('div', { className: 'events' }, events.slice(0, 10).map((event) => h('div', {
            className: 'event'
        }, [
            h('span', { className: 'event-time', textContent: timeLabel(event.at) }),
            h('span', { className: 'event-type', textContent: event.type })
        ])))]));
    }

    if (detail.artifacts && detail.artifacts.length) {
        root.append(section(`Artifacts (${detail.artifacts.length})`, detail.artifacts.map((artifact) => card([
            h('div', { className: 'card-title' }, [
                h('span', { textContent: artifact.relPath }),
                h('span', { className: 'meta', textContent: `${artifact.sizeBytes} bytes` })
            ]),
            h('div', { className: 'actions' }, [
                button('開啟', () => send({ type: 'artifact/open', taskId: detail.taskId, artifactId: artifact.artifactId }), { small: true })
            ])
        ]))));
    }
}
