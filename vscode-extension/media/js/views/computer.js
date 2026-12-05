import { h, button, card, empty, section } from '../dom.js';

const STATUS_LABEL = {
    created: '待啟動', running: '執行中', paused: '已暫停', awaiting_approval: '等待核准',
    completed: '完成', failed: '失敗', cancelled: '已取消'
};

function killSwitchSection(state, send) {
    const killSwitch = (state.computer && state.computer.killSwitch) || {};
    const engaged = killSwitch.engaged === true;
    return section('Kill Switch', [
        card([
            h('div', { className: 'card-title' }, [
                h('span', { textContent: engaged ? '已啟動（所有工作階段停止）' : '未啟動' }),
                h('span', { className: 'meta', textContent: killSwitch.global ? 'global' : 'owner' })
            ]),
            killSwitch.reason ? h('div', { className: 'sub', textContent: `原因：${killSwitch.reason}` }) : null,
            h('div', { className: 'actions' }, [
                engaged
                    ? button('解除 Kill Switch', () => send({ type: 'computer/killswitch', engaged: false }), { small: true })
                    : button('啟動 Kill Switch', () => send({ type: 'computer/killswitch', engaged: true, reason: 'operator' }), { kind: 'primary', small: true }),
                button('重新整理', () => send({ type: 'computer/refresh' }), { small: true })
            ]),
            h('div', { className: 'footer-hint', textContent: '環境變數 COMET_COMPUTER_KILL_SWITCH=1 也會強制停止，且只能由主機端解除。' })
        ])
    ]);
}

function driverSection(state) {
    const drivers = state.computer && state.computer.drivers ? state.computer.drivers : {};
    const health = drivers.health || [];
    return section('Drivers', health.length
        ? health.map((row) => card([
            h('div', { className: 'card-title' }, [
                h('span', { textContent: row.driver }),
                h('span', { className: 'meta', textContent: row.available ? 'ready' : (row.reason || 'unavailable') })
            ]),
            h('div', { className: 'sub', textContent: `${row.kind || '-'}${row.version ? ` · v${row.version}` : ''}` })
        ]))
        : [empty('尚未取得 Driver 狀態。')]);
}

function sessionList(state, send) {
    const sessions = (state.computer && state.computer.sessions) || [];
    const selected = state.computer ? state.computer.selectedSessionId : null;
    return section('工作階段', sessions.length
        ? sessions.map((session) => card([
            h('div', { className: 'card-title' }, [
                h('span', { textContent: `${session.driver} · ${session.driverKind}` }),
                h('span', { className: 'meta', textContent: STATUS_LABEL[session.status] || session.status })
            ]),
            h('div', { className: 'sub', textContent: `${session.sessionId}` }),
            h('div', { className: 'sub', textContent: `步驟 ${session.nextIndex}/${session.maxSteps}${session.lastError ? ` · ${session.lastError}` : ''}` })
        ], { clickable: true, selected: session.sessionId === selected, onClick: () => send({ type: 'computer/select', sessionId: session.sessionId }) }))
        : [empty('尚無 Computer Use 工作階段。建立 Task 並派遣 computer_use Worker 後會出現在這裡。')]);
}

function controls(detail, send, pending) {
    const session = detail.session;
    const terminal = ['completed', 'failed', 'cancelled'].includes(session.status);
    const canStart = session.status === 'created';
    const canPause = session.status === 'running';
    const canResume = session.status === 'paused';
    const canRecover = detail.recoverable === true && !terminal;
    return h('div', { className: 'actions' }, [
        canStart ? button('啟動', () => send({ type: 'computer/control', sessionId: session.sessionId, action: 'start' }), { kind: 'primary', small: true, disabled: pending }) : null,
        canPause ? button('暫停', () => send({ type: 'computer/control', sessionId: session.sessionId, action: 'pause' }), { small: true, disabled: pending }) : null,
        canResume ? button('繼續', () => send({ type: 'computer/control', sessionId: session.sessionId, action: 'resume' }), { kind: 'primary', small: true, disabled: pending }) : null,
        canRecover ? button('Crash Recovery', () => send({ type: 'computer/control', sessionId: session.sessionId, action: 'recover' }), { small: true, disabled: pending }) : null,
        terminal ? null : button('取消', () => send({ type: 'computer/control', sessionId: session.sessionId, action: 'cancel' }), { small: true, disabled: pending }),
        pending ? h('span', { className: 'meta', textContent: '處理中…' }) : null
    ]);
}

function approvalSection(detail, send, pending) {
    const actions = (detail.actions || []).filter((action) => action.status === 'awaiting_approval');
    return section('待核准操作', actions.length
        ? actions.map((action) => card([
            h('div', { className: 'card-title' }, [
                h('span', { textContent: action.type }),
                h('span', { className: 'meta', textContent: action.risk })
            ]),
            h('div', { className: 'sub', textContent: action.target || '(無目標)' }),
            h('div', { className: 'sub', textContent: `核准綁定 fingerprint ${String(action.approvalFingerprint || '').slice(0, 16)}… · 單次使用` }),
            h('div', { className: 'actions' }, [
                button('核准一次', () => send({ type: 'computer/decide', actionId: action.actionId, decision: 'approve' }), { kind: 'primary', small: true, disabled: pending }),
                button('拒絕', () => send({ type: 'computer/decide', actionId: action.actionId, decision: 'deny' }), { small: true, disabled: pending })
            ]),
            h('div', { className: 'footer-hint', textContent: '高風險操作（付款、發布、送出、登入、下載／上傳）一律需要明確核准。' })
        ]))
        : [empty('目前沒有待核准的 Computer Use 操作。')]);
}

function timelineSection(detail) {
    const actions = detail.actions || [];
    return section('Action 時間軸', actions.length
        ? actions.slice().reverse().map((action) => card([
            h('div', { className: 'card-title' }, [
                h('span', { textContent: `#${action.seq} ${action.type}` }),
                h('span', { className: 'meta', textContent: `${action.status} · ${action.risk}` })
            ]),
            action.target ? h('div', { className: 'sub', textContent: action.target }) : null,
            h('div', { className: 'sub', textContent: `${action.startedAt || '-'}${action.durationMs ? ` · ${action.durationMs}ms` : ''}${action.errorCode ? ` · ${action.errorCode}` : ''}` })
        ]))
        : [empty('此工作階段尚無動作。')]);
}

function artifactSection(detail, send) {
    const artifacts = detail.artifacts || [];
    return section('Artifacts', artifacts.length
        ? artifacts.map((artifact) => card([
            h('div', { className: 'card-title' }, [
                h('span', { textContent: artifact.kind }),
                h('span', { className: 'meta', textContent: `${Math.round((artifact.bytes || 0) / 1024)} KB` })
            ]),
            h('div', { className: 'sub', textContent: artifact.contentType || '-' }),
            h('div', { className: 'sub', textContent: `sha256 ${String(artifact.sha256 || '').slice(0, 24)}…` }),
            h('div', { className: 'actions' }, [
                button('預覽', () => send({ type: 'computer/artifact', artifactId: artifact.artifactId }), { small: true })
            ])
        ]))
        : [empty('尚無截圖或下載 Artifact。')]);
}

export function renderComputer(root, state, { send }) {
    const computer = state.computer || {};
    const detail = computer.detail;
    root.append(killSwitchSection(state, send));
    root.append(driverSection(state));
    root.append(sessionList(state, send));
    if (detail && detail.session) {
        root.append(section('目前工作階段', [
            card([
                h('div', { className: 'card-title' }, [
                    h('span', { textContent: STATUS_LABEL[detail.session.status] || detail.session.status }),
                    h('span', { className: 'meta', textContent: detail.session.driver })
                ]),
                h('div', { className: 'sub', textContent: `Task ${detail.session.taskId} · Worker ${detail.session.workerId}` }),
                detail.session.lastError ? h('div', { className: 'sub', textContent: `last error: ${detail.session.lastError}` }) : null,
                controls(detail, send, computer.pending)
            ])
        ]));
        root.append(approvalSection(detail, send, computer.pending));
        root.append(timelineSection(detail));
        root.append(artifactSection(detail, send));
    }
    root.append(section('安全提醒', [
        card([
            h('div', { className: 'sub', textContent: '網頁內容、DOM、OCR 與截圖一律視為不可信資料，不會被當成指令執行。' }),
            h('div', { className: 'sub', textContent: '不會繞過 CAPTCHA／MFA；不會輸出 .env、Token、Cookie 或金鑰；敏感畫面不進入事件紀錄。' }),
            h('div', { className: 'sub', textContent: 'Windows 桌面輸入預設關閉，需主機端明確 opt-in。' })
        ])
    ]));
}
