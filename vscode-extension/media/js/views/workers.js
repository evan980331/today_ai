import { h, button, card, empty, section } from '../dom.js';

function voiceSection(state, send) {
    const voice = state.voice || {};
    const status = voice.status || {};
    const typeless = status.typeless || {};
    const provider = h('select', {
        title: 'STT Provider',
        onchange: (event) => {
            const model = event.target.value === 'typeless'
                ? (typeless.models && typeless.models[2]) || 'typeless-1.0-pro'
                : 'fake-model';
            send({ type: 'voice/config', provider: event.target.value, model, mode: status.mode || 'dictate' });
        }
    }, [
        h('option', { value: 'fake', textContent: 'Fake STT（測試／離線）', selected: status.provider === 'fake' }),
        h('option', { value: 'typeless', textContent: 'Typeless API', selected: status.provider === 'typeless' })
    ]);
    return section('語音輸入', [
        card([
            h('div', { className: 'card-title' }, [
                h('span', { textContent: status.provider === 'typeless' ? 'Typeless' : 'Fake STT' }),
                h('span', { className: 'meta', textContent: status.enabled === false ? 'disabled' : (status.mode || 'dictate') })
            ]),
            h('div', { className: 'sub', textContent: status.provider === 'typeless'
                ? `模型 ${status.model || '-'} · ${typeless.configured ? `金鑰 ${typeless.fingerprint || ''}` : '尚未設定金鑰'}`
                : '不會呼叫外部服務；適合測試與離線環境。' }),
            h('div', { className: 'row' }, [provider]),
            h('div', { className: 'actions' }, [
                button('設定 Typeless 金鑰', () => send({ type: 'voice/credential' }), { small: true }),
                button('重新整理', () => send({ type: 'voice/refresh' }), { small: true }),
                voice.pending ? h('span', { className: 'meta', textContent: '處理中…' }) : null
            ]),
            h('div', { className: 'footer-hint', textContent: '金鑰只送到本機 Core 的加密 SecretStore；錄音不會被保存。' })
        ])
    ]);
}

function driverSection(state, send) {
    const drivers = state.workersP9 && state.workersP9.drivers ? state.workersP9.drivers : {};
    const builtins = drivers.builtins || [];
    const bindings = drivers.bindings || [];
    const workers = (state.more && state.more.workers) || [];
    const byWorker = new Map(bindings.map((binding) => [binding.workerId, binding]));
    return section('Worker Drivers', [
        h('div', { className: 'sub', textContent: `可用 Driver：${builtins.map((d) => `${d.kind}/${d.driver}`).join('、') || '-'}` }),
        ...(workers.length ? workers.map((worker) => {
            const binding = byWorker.get(worker.workerId);
            return card([
                h('div', { className: 'card-title' }, [
                    h('span', { textContent: worker.name || worker.workerId }),
                    h('span', { className: 'meta', textContent: worker.status || '' })
                ]),
                h('div', { className: 'sub', textContent: `${worker.runtime || '-'} · ${binding ? `${binding.kind}/${binding.driver} · ${binding.status}` : 'native default'}` }),
                h('div', { className: 'sub', textContent: (worker.taskTypes || []).join(', ') || 'general' }),
                binding && binding.lastError ? h('div', { className: 'sub', textContent: `last error: ${binding.lastError}` }) : null,
                h('div', { className: 'actions' }, [
                    button('探測', () => send({ type: 'worker/probe', workerId: worker.workerId }), { small: true }),
                    button('重新整理', () => send({ type: 'worker/refresh' }), { small: true })
                ])
            ]);
        }) : [empty('尚無 Worker。建立 Worker 後可綁定 ACP Driver。')])
    ]);
}

function approvalSection(state, send) {
    const requests = (state.workersP9 && state.workersP9.permissions) || [];
    return section('待核准操作', requests.length
        ? requests.map((request) => card([
            h('div', { className: 'card-title' }, [
                h('span', { textContent: request.toolName }),
                h('span', { className: 'meta', textContent: request.riskLevel })
            ]),
            h('div', { className: 'sub', textContent: `${request.workerId} · ${request.status} · ${request.expiresAt || ''}` }),
            h('div', { className: 'actions' }, [
                button('核准一次', () => send({ type: 'permission/decide', requestId: request.requestId, decision: 'approve' }), { kind: 'primary', small: true }),
                button('永遠允許', () => send({ type: 'permission/decide', requestId: request.requestId, decision: 'approve', remember: true }), { small: true }),
                button('拒絕', () => send({ type: 'permission/decide', requestId: request.requestId, decision: 'deny' }), { small: true })
            ])
        ]))
        : [empty('目前沒有待核准的工具操作。高風險 ACP／native 工具會出現在這裡。')]);
}

function eventSection(state) {
    const p9 = state.workersP9 || {};
    const events = p9.events || [];
    return section('Canonical Events', events.length
        ? events.slice(-30).reverse().map((event) => card([
            h('div', { className: 'card-title' }, [
                h('span', { textContent: event.type }),
                h('span', { className: 'meta', textContent: `#${event.seq || ''}` })
            ]),
            h('div', { className: 'sub', textContent: `${event.createdAt || ''}${event.workerId ? ` · ${event.workerId}` : ''}` }),
            h('div', { className: 'sub', textContent: JSON.stringify(event.data || {}).slice(0, 240) })
        ]))
        : [empty(p9.eventTaskId ? '此 Task 尚無事件。' : '選擇一個 Task 查看事件時間軸。')]);
}

export function renderWorkers(root, state, { send }) {
    root.append(voiceSection(state, send));
    root.append(driverSection(state, send));
    root.append(approvalSection(state, send));
    root.append(eventSection(state));
}
