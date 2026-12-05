import { h, button, card, empty, section } from '../dom.js';

const STATUS_LABEL = {
    ok: '正常', stale: '資料過期', unavailable: '無可用資料', unsupported: '不支援',
    error: '採集失敗', never_run: '尚未採集'
};

const SOURCE_LABEL = {
    official_api: '官方 API', local_file: '本機檔案', app_ui_readonly: 'App 畫面（唯讀）',
    computer_use: 'Computer Use（唯讀）', manual_import: '手動匯出', fake: 'Fake 測試資料'
};

const CONFIDENCE_LABEL = { high: '高', medium: '中', low: '低', unknown: '未知' };

function formatDuration(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
    if (ms <= 0) return '已到期';
    const totalMinutes = Math.floor(ms / 60000);
    const days = Math.floor(totalMinutes / (60 * 24));
    const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
    const minutes = totalMinutes % 60;
    if (days > 0) return `${days} 天 ${hours} 小時`;
    if (hours > 0) return `${hours} 小時 ${minutes} 分`;
    return `${minutes} 分`;
}

function formatValue(value, unit) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
    const rounded = Math.round(value * 100) / 100;
    return `${rounded}${unit && unit !== 'unknown' ? ` ${unit}` : ''}`;
}

function formatTime(iso) {
    if (!iso) return '—';
    const time = Date.parse(iso);
    if (!Number.isFinite(time)) return '—';
    return new Date(time).toLocaleString();
}

function quotaCard(quota) {
    const percent = typeof quota.usagePercent === 'number' ? `${Math.round(quota.usagePercent)}%` : null;
    return card([
        h('div', { className: 'card-title' }, [
            h('span', { textContent: `${quota.modelId} · ${quota.quotaLabel || quota.quotaType}` }),
            h('span', { className: 'meta', textContent: STATUS_LABEL[quota.status] || quota.status })
        ]),
        h('div', { className: 'sub', textContent: `已用 ${formatValue(quota.usageValue, quota.usageUnit)}${percent ? `（${percent}）` : ''}` }),
        h('div', { className: 'sub', textContent: `剩餘 ${formatValue(quota.remainingValue, quota.remainingUnit || quota.usageUnit)}` }),
        h('div', { className: 'sub', textContent: `下次重置 ${formatTime(quota.resetAt)} · 倒數 ${formatDuration(quota.resetInMs)}` }),
        h('div', { className: 'sub', textContent: `來源 ${SOURCE_LABEL[quota.sourceType] || quota.sourceType || '—'} · 可信度 ${CONFIDENCE_LABEL[quota.confidence] || quota.confidence || '—'} · 觀測 ${formatTime(quota.observedAt)}` })
    ]);
}

function providerCard(provider, send, pending) {
    const quotas = provider.quotas || [];
    return card([
        h('div', { className: 'card-title' }, [
            h('span', { textContent: provider.label || provider.providerId }),
            h('span', { className: 'meta', textContent: STATUS_LABEL[provider.status] || provider.status })
        ]),
        h('div', { className: 'sub', textContent: `唯讀 · ${provider.sourceType ? (SOURCE_LABEL[provider.sourceType] || provider.sourceType) : '尚未取得來源'}` }),
        h('div', { className: 'sub', textContent: `最後採集 ${formatTime(provider.lastCollectedAt)}${provider.enabled === false ? ' · 已停用' : ''}` }),
        ...(provider.warnings || []).map((warning) => h('div', { className: 'sub', textContent: `⚠ ${warning}` })),
        quotas.length ? h('div', { className: 'usage-quotas' }, quotas.map(quotaCard)) : empty('此 App 尚無可讀取的用量資料。'),
        h('div', { className: 'actions' }, [
            button('重新採集', () => send({ type: 'usage/refresh', providerId: provider.providerId }), { small: true, disabled: pending }),
            provider.enabled === false
                ? button('啟用', () => send({ type: 'usage/provider', providerId: provider.providerId, enabled: true }), { small: true, disabled: pending })
                : button('停用', () => send({ type: 'usage/provider', providerId: provider.providerId, enabled: false }), { small: true, disabled: pending })
        ]),
        provider.catalogVerified === false
            ? h('div', { className: 'footer-hint', textContent: '模型清單為已知產品規則，尚未由實際 App 畫面確認。' })
            : null
    ]);
}

function historySection(history) {
    if (!history) return section('七天歷史', [empty('尚未載入歷史。')]);
    const aggregates = (history.aggregates || []).slice().reverse().slice(0, 40);
    const resets = (history.resets || []).slice(0, 10);
    const failures = (history.failures || []).slice(0, 10);
    return section('七天歷史', [
        card([
            h('div', { className: 'card-title' }, [h('span', { textContent: '每日使用量（依單位分開）' })]),
            aggregates.length
                ? h('div', { className: 'usage-history' }, aggregates.map((row) => h('div', { className: 'sub', textContent:
                    `${row.day} · ${row.providerId}/${row.modelId} · ${row.quotaType} · 最高 ${formatValue(row.maxUsageValue, row.usageUnit)} · 樣本 ${row.samples}` })))
                : h('div', { className: 'sub', textContent: '尚無每日彙總。' })
        ]),
        card([
            h('div', { className: 'card-title' }, [h('span', { textContent: '重置事件' })]),
            resets.length
                ? h('div', {}, resets.map((row) => h('div', { className: 'sub', textContent:
                    `${formatTime(row.detectedAt)} · ${row.providerId}/${row.modelId} · ${row.quotaType} 進入新週期` })))
                : h('div', { className: 'sub', textContent: '七天內沒有偵測到重置。' })
        ]),
        card([
            h('div', { className: 'card-title' }, [h('span', { textContent: '採集失敗紀錄' })]),
            failures.length
                ? h('div', {}, failures.map((row) => h('div', { className: 'sub', textContent:
                    `${formatTime(row.startedAt)} · ${row.providerId} · ${row.errorCode || row.status}` })))
                : h('div', { className: 'sub', textContent: '七天內沒有採集失敗。' })
        ])
    ]);
}

export function renderUsage(root, state, { send }) {
    const usage = state.usage || {};
    const overview = usage.overview;
    const providers = overview && Array.isArray(overview.providers) ? overview.providers : [];

    root.append(section('用量總覽', [
        card([
            h('div', { className: 'card-title' }, [
                h('span', { textContent: 'Claude Code · Antigravity · Freebuff' }),
                h('span', { className: 'meta', textContent: overview ? formatTime(overview.generatedAt) : '未載入' })
            ]),
            h('div', { className: 'sub', textContent: '只讀取用量，不操作 App、不發送訊息、不變更帳戶。' }),
            h('div', { className: 'sub', textContent: `保留 ${overview ? overview.retentionDays : 7} 天；不同 App、模型與週期分開呈現，絕不相加。` }),
            h('div', { className: 'actions' }, [
                button('全部重新採集', () => send({ type: 'usage/refresh' }), { kind: 'primary', small: true, disabled: usage.pending }),
                usage.pending ? h('span', { className: 'meta', textContent: '採集中…' }) : null
            ])
        ])
    ]));

    root.append(section('各 App 狀態', providers.length
        ? providers.map((provider) => providerCard(provider, send, usage.pending))
        : [empty('尚未取得任何 Provider 狀態。請確認 Core 已啟動並登入。')]));

    root.append(historySection(usage.history));

    root.append(section('資料來源與限制', [
        card([
            h('div', { className: 'sub', textContent: '目前只支援本機匯出的用量 JSON；沒有匯出檔時顯示 unavailable，不會生成假數據。' }),
            h('div', { className: 'sub', textContent: '不會讀取密碼、Cookie、Token 或瀏覽器登入資料，也不會繞過任何 App 權限。' }),
            h('div', { className: 'sub', textContent: 'Fake 測試資料一律標示 fake，不會混入正式用量。' })
        ])
    ]));
}
