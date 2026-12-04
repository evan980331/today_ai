import { h, button, card, empty, section } from '../dom.js';

export function renderMore(root, state, { send }) {
    const more = state.more || {};
    const workspace = state.workspace;
    const settings = more.settings || {};

    root.append(section('Workspace', [
        workspace ? card([
            h('div', { className: 'card-title' }, [
                h('span', { textContent: workspace.name }),
                h('span', { className: 'meta', textContent: workspace.workspaceId })
            ]),
            h('div', { className: 'sub', textContent: workspace.rootPath || '' }),
            h('div', { className: 'sub', textContent: workspace.branch ? `branch ${workspace.branch} · ${workspace.clean ? 'clean' : `${workspace.changed} changes`}` : '尚未附掛 Git Repo' }),
            h('div', { className: 'actions' }, [
                button('使用目前的 Repository', () => send({ type: 'workspace/bind' }), { small: true })
            ])
        ]) : empty('尚未綁定 Workspace。開啟一個 Repository 或在下方選擇。'),
        h('select', {
            title: '切換 Workspace',
            onchange: (event) => {
                if (event.target.value) send({ type: 'workspace/switch', workspaceId: event.target.value });
            }
        }, [
            h('option', { value: '', textContent: '切換 Workspace…' }),
            ...(state.workspaces || []).map((ws) => h('option', {
                value: ws.workspaceId,
                textContent: ws.name,
                selected: workspace && workspace.workspaceId === ws.workspaceId
            }))
        ])
    ]));

    root.append(section('Workers', (more.workers || []).length
        ? more.workers.map((worker) => card([
            h('div', { className: 'card-title' }, [
                h('span', { textContent: worker.name || worker.workerId }),
                h('span', { className: 'meta', textContent: worker.status || '' })
            ]),
            h('div', { className: 'sub', textContent: `${worker.runtime || '-'} v${worker.version || '-'} · ${(worker.taskTypes || []).join(', ') || 'general'}` })
        ]))
        : [empty('尚無註冊的 Worker。派遣 Task 時 Orchestrator 會建立預設 Worker。')]));

    root.append(section('Memory', [
        h('div', { className: 'row' }, [
            h('input', {
                id: 'comet-memory-query',
                placeholder: '搜尋專案記憶…',
                onkeydown: (event) => {
                    if (event.key === 'Enter') {
                        const value = event.target.value.trim();
                        if (value) send({ type: 'memory/search', query: value });
                    }
                }
            }),
            button('搜尋', () => {
                const input = root.querySelector('#comet-memory-query');
                const value = input && input.value.trim();
                if (value) send({ type: 'memory/search', query: value });
            }, { kind: 'primary', small: true })
        ]),
        ...((more.memories || []).length
            ? more.memories.slice(0, 10).map((memory) => card([
                h('div', { className: 'card-title' }, [
                    h('span', { textContent: memory.title || memory.memoryId || 'memory' }),
                    h('span', { className: 'meta', textContent: memory.kind || memory.type || '' })
                ]),
                h('div', { className: 'sub', textContent: String(memory.content || '').slice(0, 220) })
            ]))
            : [h('div', { className: 'sub muted', textContent: '尚無記憶資料。' })])
    ]));

    root.append(section('Checkpoints', (more.checkpoints || []).length
        ? more.checkpoints.slice(0, 8).map((checkpoint) => card([
            h('div', { className: 'card-title' }, [
                h('span', { textContent: checkpoint.checkpointId }),
                h('span', { className: 'meta', textContent: `${checkpoint.status} v${checkpoint.version}` })
            ]),
            h('div', { className: 'sub', textContent: checkpoint.taskId ? `Task ${checkpoint.taskId}` : '' }),
            h('div', { className: 'actions' }, [
                button('恢復', () => send({ type: 'checkpoint/action', checkpointId: checkpoint.checkpointId, action: 'resume' }), { small: true }),
                button('取消', () => send({ type: 'checkpoint/action', checkpointId: checkpoint.checkpointId, action: 'cancel' }), { small: true })
            ])
        ]))
        : [empty('尚無 Checkpoint。')]));

    const sync = state.sync || {};
    const syncStatus = sync.status || null;
    const outbox = syncStatus ? syncStatus.outbox || {} : {};
    const provider = syncStatus ? syncStatus.provider || {} : {};
    const backups = Array.isArray(sync.backups) ? sync.backups : [];
    const conflicts = Array.isArray(sync.conflicts) ? sync.conflicts : [];
    root.append(section('同步與備份', [
        syncStatus ? card([
            h('div', { className: 'card-title' }, [
                h('span', { textContent: provider.configured ? `Neon 同步（${provider.name || 'neon'}）` : '僅本機（Neon 未設定）' }),
                h('span', { className: 'meta', textContent: provider.enabled ? '自動同步' : '手動同步' })
            ]),
            h('div', { className: 'sub', textContent: `待同步 ${outbox.pending || 0} · 處理中 ${outbox.processing || 0} · 失敗 ${outbox.failed || 0} · 已同步 ${outbox.synced || 0}` }),
            h('div', { className: 'sub', textContent: `最後成功：${syncStatus.lastSuccessAt || '尚未同步'}${syncStatus.lastError ? ` · 錯誤：${String(syncStatus.lastError).slice(0, 160)}` : ''}` }),
            syncStatus.openConflicts ? h('div', { className: 'sub', textContent: `待處理衝突：${syncStatus.openConflicts}` }) : null,
            h('div', { className: 'actions' }, [
                button(sync.pending ? '處理中…' : '立即同步', () => send({ type: 'sync/run' }), {
                    kind: 'primary', small: true, disabled: !provider.configured || sync.pending
                }),
                button('重試失敗', () => send({ type: 'sync/retry' }), { small: true, disabled: !outbox.failed }),
                button('重新整理', () => send({ type: 'sync/refresh' }), { small: true, disabled: sync.pending })
            ])
        ]) : empty('尚未取得同步狀態。'),
        ...(conflicts.length ? conflicts.slice(0, 3).map((conflict) => card([
            h('div', { className: 'card-title' }, [
                h('span', { textContent: conflict.entityId }),
                h('span', { className: 'meta', textContent: conflict.reason })
            ]),
            h('div', { className: 'sub', textContent: `本機 v${conflict.localVersion} · 遠端 v${conflict.remoteVersion ?? '-'}；本機資料不會被覆蓋。` }),
            h('div', { className: 'actions' }, [
                button('以本機為準重送', () => send({ type: 'sync/resolve', conflictId: conflict.conflictId, resolution: 'local_wins' }), { small: true })
            ])
        ])) : []),
        (syncStatus ? syncStatus.backups : null) ? h('div', { className: 'sub', textContent: `最近備份：${(syncStatus.backups.latest && syncStatus.backups.latest.name) || '無'} · 保留 ${syncStatus.backups.count}／${syncStatus.backups.retention}${syncStatus.backups.lastFailure ? ` · 上次失敗：${String(syncStatus.backups.lastFailure.error).slice(0, 120)}` : ''}` }) : null,
        h('div', { className: 'actions' }, [
            button('立即備份', () => send({ type: 'backup/create' }), { kind: 'primary', small: true, disabled: sync.pending })
        ]),
        ...(backups.length ? backups.slice(0, 3).map((backup) => card([
            h('div', { className: 'card-title' }, [
                h('span', { textContent: backup.name }),
                h('span', { className: 'meta', textContent: `${backup.integrity || '未驗證'} · ${Math.round((backup.sizeBytes || 0) / 1024)} KB` })
            ]),
            h('div', { className: 'sub', textContent: backup.createdAt || '' }),
            h('div', { className: 'actions' }, [
                button('驗證', () => send({ type: 'backup/verify', name: backup.name }), { small: true }),
                button('還原', () => send({ type: 'backup/restore', name: backup.name }), { small: true })
            ])
        ])) : [h('div', { className: 'sub muted', textContent: '尚無備份。' })])
    ]));

    root.append(section('Settings', [
        h('label', { className: 'field' }, [
            h('span', { textContent: 'Core URL' }),
            h('input', { id: 'comet-core-url', value: settings.coreUrl || '' })
        ]),
        h('label', { className: 'field' }, [
            h('span', { textContent: '自動更新間隔（秒，0 關閉）' }),
            h('input', { id: 'comet-refresh', type: 'number', value: String(settings.refreshIntervalSeconds || 0) })
        ]),
        h('label', { className: 'field' }, [
            h('span', { textContent: 'Task 數量上限' }),
            h('input', { id: 'comet-limit', type: 'number', value: String(settings.taskLimit || 20) })
        ]),
        h('label', { className: 'check' }, [
            h('input', { id: 'comet-autobind', type: 'checkbox', checked: settings.autoBindRepository !== false }),
            h('span', { textContent: '開啟 Repository 時自動綁定 Workspace' })
        ]),
        h('div', { className: 'row' }, [
            button('一般字體', () => send({ type: 'settings/update', patch: { fontSize: 'normal' } }), {
                kind: settings.fontSize === 'large' ? 'secondary' : 'primary', small: true
            }),
            button('大型字體', () => send({ type: 'settings/update', patch: { fontSize: 'large' } }), {
                kind: settings.fontSize === 'large' ? 'primary' : 'secondary', small: true
            })
        ]),
        h('div', { className: 'row' }, [
            button('儲存設定', () => {
                const coreUrl = root.querySelector('#comet-core-url');
                const refresh = root.querySelector('#comet-refresh');
                const limit = root.querySelector('#comet-limit');
                const autobind = root.querySelector('#comet-autobind');
                send({
                    type: 'settings/update',
                    patch: {
                        ...(coreUrl && coreUrl.value ? { coreUrl: coreUrl.value.trim() } : {}),
                        refreshIntervalSeconds: Number(refresh ? refresh.value : 0),
                        taskLimit: Number(limit ? limit.value : 20),
                        autoBindRepository: !!(autobind && autobind.checked),
                        fontSize: settings.fontSize === 'large' ? 'large' : 'normal'
                    }
                });
            }, { kind: 'primary', small: true }),
            button('登出', () => send({ type: 'logout' }), { small: true })
        ])
    ]));

    root.append(h('div', { className: 'footer-hint', textContent: 'Stella 只透過 Core HTTP API 操作；不讀寫 SQLite、不執行 Git／Worker、不保存密碼。' }));
}
