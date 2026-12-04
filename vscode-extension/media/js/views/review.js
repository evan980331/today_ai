import { h, button, card, empty } from '../dom.js';

export function renderReview(root, state, { send }) {
    const proposals = (state.review && state.review.proposals) || [];
    root.append(h('div', { className: 'section-title', textContent: '等待審核的 Change Proposal' }));
    if (!proposals.length) {
        root.append(empty('目前沒有等待審核的變更。\nWorker 提出變更後會出現在這裡。'));
        return;
    }
    for (const proposal of proposals) {
        const stats = proposal.stats || { additions: 0, deletions: 0, files: 0 };
        const files = (proposal.files || []).map((file) => h('div', {
            className: 'sub', textContent: `${file.operation || 'update'} · ${file.path}`
        }));
        root.append(card([
            h('div', { className: 'card-title' }, [
                h('span', { textContent: proposal.proposalId.slice(0, 22) + '…' }),
                h('span', { className: 'meta', textContent: proposal.status })
            ]),
            h('div', { className: 'operations' }, [
                h('b', { className: 'add', textContent: `+${stats.additions}` }),
                ' ',
                h('b', { className: 'del', textContent: `-${stats.deletions}` }),
                ` · ${stats.files} 個檔案`
            ]),
            ...files,
            h('div', { className: 'actions' }, [
                button('查看 Diff', () => send({ type: 'proposal/diff', proposalId: proposal.proposalId }), { small: true }),
                button('核准並套用', () => send({ type: 'proposal/decide', proposalId: proposal.proposalId, decision: 'approve' }), { kind: 'primary', small: true }),
                button('拒絕', () => send({ type: 'proposal/decide', proposalId: proposal.proposalId, decision: 'reject' }), { small: true })
            ])
        ]));
    }
    root.append(h('div', { className: 'footer-hint', textContent: '核准會經 Core 的 Proposal Service 套用，只寫入該 Workspace，並保留原有安全檢查與審核紀錄。' }));
}
