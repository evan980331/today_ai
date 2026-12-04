// LINE Bridge — PostgreSQL 整合測試（M2 §四）
//
// 仅在 LINE_BRIDGE_TEST_DATABASE_URL 明確指向「隔離測試資料庫」時執行。
// 若未設定，測試明確標記為未執行（不假裝通過），且絕不寫入正式 Neon。
//
// 驗證：
//   - 建立 → 原子領取
//   - 兩個 Connector 併發領取不取得同一列
//   - 租約更新與過期恢復
//   - 重複 webhookEventId 去重
//   - 任務完成與 Push 狀態轉移
//   - 舊 Connector 遲到回報被拒絕

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

const TEST_DB_URL = process.env.LINE_BRIDGE_TEST_DATABASE_URL || '';
const HAS_TEST_DB = !!TEST_DB_URL && TEST_DB_URL.includes('test');

// 若無隔離測試資料庫，明確標記為未執行。
if (!HAS_TEST_DB) {
    describe('PostgreSQL 整合測試（未執行）', () => {
        // 明確標記為未驗證（skipped，非 passed）：未對任何資料庫寫入，也未假裝通過。
        it.skip('需要隔離的 LINE_BRIDGE_TEST_DATABASE_URL 才會執行', () => {
            assert.fail('不應執行：未設定測試資料庫');
        });
    });
} else {
    const { neon } = require('@neondatabase/serverless');
    const db = require('../src/db/db');

    // 指向隔離測試資料庫
    const testSql = neon(TEST_DB_URL);
    db._setSqlForTest(testSql);

    const connectorA = 'pg-conn-a';
    const connectorB = 'pg-conn-b';

    async function cleanup() {
        await testSql`DELETE FROM line_messages`;
        await testSql`DELETE FROM line_connectors`;
    }

    before(async () => {
        await cleanup();
        await db.initDb();
    });

    after(async () => {
        await cleanup();
    });

    describe('PostgreSQL 整合測試（真實 SQL 路徑）', () => {
        it('建立 → 原子領取：只有一個 Connector 取得該列', async () => {
            await cleanup();
            const created = await db.createLineMessage({
                id: 'pg-lm-1', webhookEventId: 'pg-evt-1', lineUserId: 'Uallowed1',
                content: 'hello', replyToken: 'rt-1'
            });
            assert.ok(created);
            assert.equal(created.executionStatus, 'pending');

            const claimed = await db.claimLineMessage({ connectorId: connectorA, now: Date.now(), leaseMs: 60000 });
            assert.ok(claimed);
            assert.equal(claimed.executionStatus, 'processing');
            assert.equal(claimed.connectorId, connectorA);

            // 同一列不得被第二個 Connector 取得
            const second = await db.claimLineMessage({ connectorId: connectorB, now: Date.now(), leaseMs: 60000 });
            assert.equal(second, null, '第二個 Connector 不得取得相同列');
        });

        it('兩個 Connector 併發領取不同列：不會取得同一列', async () => {
            await cleanup();
            await db.createLineMessage({ id: 'pg-lm-a', webhookEventId: 'pg-evt-a', lineUserId: 'Uallowed1', content: 'a', replyToken: 'rt-a' });
            await db.createLineMessage({ id: 'pg-lm-b', webhookEventId: 'pg-evt-b', lineUserId: 'Uallowed1', content: 'b', replyToken: 'rt-b' });

            const [ra, rb] = await Promise.all([
                db.claimLineMessage({ connectorId: connectorA, now: Date.now(), leaseMs: 60000 }),
                db.claimLineMessage({ connectorId: connectorB, now: Date.now(), leaseMs: 60000 }),
            ]);
            assert.ok(ra && rb, '兩個 Connector 都應取得任務');
            assert.notEqual(ra.id, rb.id, '不得取得同一列');
            assert.notEqual(ra.connectorId, rb.connectorId);
        });

        it('租約更新：僅持有者可延長', async () => {
            await cleanup();
            await db.createLineMessage({ id: 'pg-lm-l', webhookEventId: 'pg-evt-l', lineUserId: 'Uallowed1', content: 'l', replyToken: 'rt-l' });
            const claimed = await db.claimLineMessage({ connectorId: connectorA, now: Date.now(), leaseMs: 60000 });
            const before = claimed.leaseExpiresAt;

            const renewed = await db.renewLineLease({ id: claimed.id, connectorId: connectorA, leaseMs: 120000, now: Date.now() });
            assert.ok(renewed);
            assert.ok(new Date(renewed.leaseExpiresAt).getTime() > new Date(before).getTime());

            // 非持有者不得續租
            const stolen = await db.renewLineLease({ id: claimed.id, connectorId: connectorB, leaseMs: 120000, now: Date.now() });
            assert.equal(stolen, null, '非持有者不得續租');
        });

        it('租約過期後可被其他 Connector 恢復', async () => {
            await cleanup();
            await db.createLineMessage({ id: 'pg-lm-r', webhookEventId: 'pg-evt-r', lineUserId: 'Uallowed1', content: 'r', replyToken: 'rt-r' });
            const claimed = await db.claimLineMessage({ connectorId: connectorA, now: Date.now(), leaseMs: 50 });
            await new Promise((r) => setTimeout(r, 80));
            const reclaimed = await db.claimLineMessage({ connectorId: connectorB, now: Date.now(), leaseMs: 60000 });
            assert.ok(reclaimed, '租約過期後應可恢復');
            assert.equal(reclaimed.id, claimed.id);
            assert.equal(reclaimed.connectorId, connectorB);

            // 舊 Connector 遲到回報被拒絕
            const stale = await db.releaseLineMessage({
                id: claimed.id, connectorId: connectorA, executionStatus: 'completed',
                resultText: 'stale', now: Date.now()
            });
            assert.equal(stale, null, '舊 Connector 不得覆蓋新結果');
        });

        it('重複 webhookEventId 去重', async () => {
            await cleanup();
            const first = await db.createLineMessage({ id: 'pg-lm-d1', webhookEventId: 'pg-evt-dup', lineUserId: 'Uallowed1', content: 'x', replyToken: 'rt' });
            const second = await db.createLineMessage({ id: 'pg-lm-d2', webhookEventId: 'pg-evt-dup', lineUserId: 'Uallowed1', content: 'x', replyToken: 'rt' });
            assert.ok(first);
            assert.equal(second, null, '重複事件不得建立重複任務');
            const rows = await db.listLineMessages({});
            assert.equal(rows.length, 1);
        });

        it('任務完成與 Push 狀態轉移', async () => {
            await cleanup();
            await db.createLineMessage({ id: 'pg-lm-c', webhookEventId: 'pg-evt-c', lineUserId: 'Uallowed1', content: 'c', replyToken: 'rt-c' });
            const claimed = await db.claimLineMessage({ connectorId: connectorA, now: Date.now(), leaseMs: 60000 });

            // Agent 完成
            const done = await db.releaseLineMessage({
                id: claimed.id, connectorId: connectorA, executionStatus: 'completed',
                resultText: '結果', now: Date.now()
            });
            assert.ok(done);
            assert.equal(done.executionStatus, 'completed');
            assert.equal(done.deliveryStatus, 'pending');

            // Push 成功
            const sent = await db.markLinePushSent({ id: claimed.id, connectorId: connectorA, now: Date.now() });
            assert.ok(sent);
            assert.equal(sent.deliveryStatus, 'sent');

            // Push 失敗 → 可重試
            await db.createLineMessage({ id: 'pg-lm-pf', webhookEventId: 'pg-evt-pf', lineUserId: 'Uallowed1', content: 'pf', replyToken: 'rt-pf' });
            const claimed2 = await db.claimLineMessage({ connectorId: connectorA, now: Date.now(), leaseMs: 60000 });
            await db.releaseLineMessage({ id: claimed2.id, connectorId: connectorA, executionStatus: 'completed', resultText: 'r2', now: Date.now() });
            const failed = await db.markLinePushFailed({ id: claimed2.id, connectorId: connectorA, errorSummary: 'LINE 500', now: Date.now() });
            assert.ok(failed);
            assert.equal(failed.deliveryStatus, 'failed');
            assert.equal(failed.executionStatus, 'completed', 'Push 失敗不得誤認為 Agent 失敗');
            assert.equal(failed.resultText, 'r2', '結果必須保留');
        });
    });
}
