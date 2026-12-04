/**
 * SQLite Foundation Unit and Integration Tests (P1 Batch 1)
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const { openDatabase } = require('../src/db/sqliteDb');
const { runMigrations, getAppliedMigrations } = require('../src/db/sqliteMigrator');

describe('P1 SQLite Foundation & Migrations', () => {
    let db;

    beforeEach(() => {
        db = openDatabase(':memory:');
    });

    afterEach(() => {
        if (db && db.open) {
            db.close();
        }
    });

    it('1. should enable WAL and foreign keys by default', () => {
        const fk = db.pragma('foreign_keys', { simple: true });
        assert.strictEqual(fk, 1, 'foreign_keys should be ON (1)');

        // Memory database returns 'memory' for journal_mode; file db returns 'wal'
        const jm = db.pragma('journal_mode', { simple: true });
        assert.ok(['wal', 'memory'].includes(jm), 'journal_mode should be wal or memory');
    });

    it('2. should run migrations 001–014 and create all core tables', () => {
        const applied = runMigrations(db);
        // Each phase adds one additive migration; no table is dropped and no
        // existing row is rewritten. The count grows on purpose.
        assert.strictEqual(applied.length, 14);
        assert.strictEqual(applied[0].version, 1);
        assert.strictEqual(applied[0].name, 'p1_core_schema');
        assert.strictEqual(applied[1].version, 2);
        assert.strictEqual(applied[1].name, 'p1_5_integration');
        assert.strictEqual(applied[2].version, 3);
        assert.strictEqual(applied[2].name, 'p2_execution_engine');
        assert.strictEqual(applied[3].version, 4);
        assert.strictEqual(applied[3].name, 'p3_memory');
        assert.strictEqual(applied[4].version, 5);
        assert.strictEqual(applied[4].name, 'p4_worker_registry');
        assert.strictEqual(applied[5].version, 6);
        assert.strictEqual(applied[5].name, 'p5_gateway');
        assert.strictEqual(applied[6].version, 7);
        assert.strictEqual(applied[6].name, 'p5_gateway_runtime');
        assert.strictEqual(applied[7].version, 8);
        assert.strictEqual(applied[7].name, 'p5_message_trace');
        assert.strictEqual(applied[8].version, 9);
        assert.strictEqual(applied[8].name, 'p5_6_workspace_repo');
        assert.strictEqual(applied[9].version, 10);
        assert.strictEqual(applied[9].name, 'p5_9_stella_chat');
        assert.strictEqual(applied[10].version, 11);
        assert.strictEqual(applied[10].name, 'p6_knowledge');
        assert.strictEqual(applied[12].version, 13);
        assert.strictEqual(applied[12].name, 'p8_mcp');
        assert.strictEqual(applied[13].version, 14);
        assert.strictEqual(applied[13].name, 'p9_ecosystem');
        assert.strictEqual(applied[11].name, 'p7_sync_backup');

        const tables = db.prepare(`
            SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'
        `).all().map(r => r.name);

        const expectedTables = [
            'schema_migrations',
            'projects',
            'workspaces',
            'tasks',
            'task_runs',
            'task_dependencies',
            'task_events',
            'sessions',
            'task_run_sessions',
            'checkpoints',
            'sync_outbox',
            'sync_metadata',
            'agent_checkpoints',
            // P2 execution engine (migration 003)
            'session_snapshots',
            'handoffs',
            'task_queue',
            'resource_leases',
            // P3 project memory (migration 004)
            'memory_entries',
            'memory_conflicts',
            // P4 worker registry (migration 005)
            'workers',
            'worker_versions',
            'worker_dispatches',
            // P5.4.2 outbound delivery trace (migration 008)
            'gateway_message_deliveries',
            // P5.9 Stella conversations (migration 010)
            'stella_conversations',
            'stella_messages'
        ];

        for (const t of expectedTables) {
            assert.ok(tables.includes(t), `Table ${t} should exist in schema`);
        }
    });

    it('3. should be idempotent and not re-apply existing migrations', () => {
        runMigrations(db);
        const secondRun = runMigrations(db);
        assert.strictEqual(secondRun.length, 0, 'Second migration run should apply 0 migrations');

        const appliedSet = getAppliedMigrations(db);
        assert.ok(appliedSet.has(1));
    });

    it('4. should enforce foreign key integrity on workspaces and tasks', () => {
        runMigrations(db);

        // Inserting workspace with non-existent project_id should fail
        assert.throws(() => {
            db.prepare(`
                INSERT INTO workspaces (workspace_id, project_id, name, root_path)
                VALUES ('ws_1', 'proj_non_existent', 'Main', 'D:\\workspaces\\ws_1')
            `).run();
        }, /FOREIGN KEY constraint failed/);

        // Insert valid project then valid workspace
        db.prepare(`
            INSERT INTO projects (project_id, name) VALUES ('proj_1', 'Today AI Project')
        `).run();

        const wsResult = db.prepare(`
            INSERT INTO workspaces (workspace_id, project_id, name, root_path)
            VALUES ('ws_1', 'proj_1', 'Main', 'D:\\workspaces\\ws_1')
        `).run();
        assert.strictEqual(wsResult.changes, 1);
    });

    it('5. should reject task dependency self-referencing (CHECK constraint)', () => {
        runMigrations(db);

        db.prepare(`INSERT INTO projects (project_id, name) VALUES ('proj_1', 'P1')`).run();
        db.prepare(`
            INSERT INTO tasks (task_id, project_id, owner_id, title, goal)
            VALUES ('task_1', 'proj_1', 'user1', 'Title', 'Goal')
        `).run();

        assert.throws(() => {
            db.prepare(`
                INSERT INTO task_dependencies (task_id, depends_on_task_id)
                VALUES ('task_1', 'task_1')
            `).run();
        }, /CHECK constraint failed/);
    });

    it('6. should enforce UNIQUE (task_id, attempt_number) on task_runs', () => {
        runMigrations(db);

        db.prepare(`INSERT INTO projects (project_id, name) VALUES ('proj_1', 'P1')`).run();
        db.prepare(`
            INSERT INTO tasks (task_id, project_id, owner_id, title, goal)
            VALUES ('task_1', 'proj_1', 'user1', 'Title', 'Goal')
        `).run();

        db.prepare(`
            INSERT INTO task_runs (run_id, task_id, attempt_number)
            VALUES ('run_1', 'task_1', 1)
        `).run();

        assert.throws(() => {
            db.prepare(`
                INSERT INTO task_runs (run_id, task_id, attempt_number)
                VALUES ('run_2', 'task_1', 1)
            `).run();
        }, /UNIQUE constraint failed/);
    });

    it('7. should perform CAS optimistic update on checkpoints and detect conflicts', () => {
        runMigrations(db);

        db.prepare(`INSERT INTO projects (project_id, name) VALUES ('proj_1', 'P1')`).run();
        db.prepare(`
            INSERT INTO tasks (task_id, project_id, owner_id, title, goal)
            VALUES ('task_1', 'proj_1', 'user1', 'Title', 'Goal')
        `).run();

        db.prepare(`
            INSERT INTO checkpoints (checkpoint_id, task_id, version, status, state_payload_json)
            VALUES ('cp_1', 'task_1', 1, 'running', '{"step": 1}')
        `).run();

        // 1. Successful CAS update with version=1
        const updateStmt = db.prepare(`
            UPDATE checkpoints
            SET state_payload_json = ?, version = version + 1, updated_at = (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
            WHERE checkpoint_id = ? AND version = ?
        `);

        const res1 = updateStmt.run('{"step": 2}', 'cp_1', 1);
        assert.strictEqual(res1.changes, 1, 'CAS update should succeed when expected version matches');

        // Verify version is now 2
        const cpRow = db.prepare('SELECT version, state_payload_json FROM checkpoints WHERE checkpoint_id = ?').get('cp_1');
        assert.strictEqual(cpRow.version, 2);
        assert.strictEqual(cpRow.state_payload_json, '{"step": 2}');

        // 2. Conflicting CAS update using stale version=1
        const res2 = updateStmt.run('{"step": 3}', 'cp_1', 1);
        assert.strictEqual(res2.changes, 0, 'CAS update should return 0 changes on version conflict');
    });

    it('8. should roll back migration on syntax or constraint failure', () => {
        const badDir = path.join(__dirname, 'fixtures', 'bad_migration');
        fs.mkdirSync(badDir, { recursive: true });
        fs.writeFileSync(path.join(badDir, '001_bad.sql'), 'INVALID SQL SYNTAX HERE;');

        try {
            assert.throws(() => {
                runMigrations(db, badDir);
            }, /Migration 001_bad\.sql failed/);

            const applied = getAppliedMigrations(db);
            assert.strictEqual(applied.has(1), false, 'Failed migration should not be registered as applied');
        } finally {
            fs.rmSync(badDir, { recursive: true, force: true });
        }
    });
});
