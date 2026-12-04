// P2: Task / TaskRun / Session state machine (legal, illegal, terminal, mapping).
const test = require('node:test');
const assert = require('node:assert');
const {
    TASK_STATES, RUN_STATES, SESSION_STATES,
    assertTaskTransition, assertRunTransition, assertSessionTransition,
    canTransition, nextTaskStates, taskIsTerminal, taskIsRetryable,
    outcomeToTaskStatus, outcomeToRunStatus, TASK_TRANSITIONS
} = require('../src/services/engine/taskStateMachine');

test.describe('P2 state machine', () => {
    test('1. every declared Task state is reachable from pending or running', () => {
        assert.deepStrictEqual(TASK_STATES, [
            'pending', 'running', 'waiting_approval', 'paused', 'blocked',
            'handoff', 'completed', 'failed', 'cancelled'
        ]);
        for (const state of TASK_STATES) {
            assert.ok(Array.isArray(TASK_TRANSITIONS[state]), `missing transitions for ${state}`);
        }
    });

    test('2. legal Task transitions are accepted', () => {
        const legal = [
            ['pending', 'running'], ['running', 'waiting_approval'], ['waiting_approval', 'running'],
            ['running', 'paused'], ['paused', 'running'], ['running', 'blocked'], ['blocked', 'running'],
            ['running', 'handoff'], ['pending', 'handoff'], ['handoff', 'running'], ['running', 'completed'],
            ['running', 'failed'], ['blocked', 'cancelled'], ['paused', 'failed']
        ];
        for (const [from, to] of legal) {
            assert.strictEqual(assertTaskTransition(from, to), to, `${from} -> ${to} should be legal`);
        }
    });

    test('3. illegal Task transitions throw CONFLICT before any write', () => {
        const illegal = [
            ['completed', 'running'], ['failed', 'running'], ['cancelled', 'running'],
            ['pending', 'completed'], ['waiting_approval', 'completed'],
            ['handoff', 'completed']
        ];
        for (const [from, to] of illegal) {
            assert.throws(() => assertTaskTransition(from, to), (err) => {
                assert.strictEqual(err.code, 'CONFLICT');
                assert.strictEqual(err.status, 409);
                return true;
            }, `${from} -> ${to} must be rejected`);
        }
    });

    test('4. terminal Task states have no outgoing edges', () => {
        for (const state of ['completed', 'failed', 'cancelled']) {
            assert.deepStrictEqual(nextTaskStates(state), []);
            assert.ok(taskIsTerminal(state));
            assert.ok(canTransition(TASK_TRANSITIONS, state, state) === false);
        }
        assert.deepStrictEqual(nextTaskStates('waiting_approval').sort(),
            ['cancelled', 'failed', 'handoff', 'paused', 'running']);
        assert.ok(taskIsRetryable('blocked'));
        assert.ok(!taskIsRetryable('completed'));
    });

    test('5. unknown states are validation errors, not silent passes', () => {
        assert.strictEqual(TASK_STATES.includes('exploded'), false);
        assert.throws(() => assertTaskTransition('pending', 'exploded'), (err) => err.code === 'VALIDATION_ERROR');
        assert.throws(() => assertRunTransition('running', 'paused'), (err) => err.code === 'VALIDATION_ERROR');
        assert.throws(() => assertSessionTransition('active', 'handoff'), (err) => err.code === 'VALIDATION_ERROR');
    });

    test('6. TaskRun states match the P1 schema and only leave running', () => {
        assert.deepStrictEqual(RUN_STATES, ['running', 'completed', 'failed', 'aborted', 'timeout']);
        for (const target of ['completed', 'failed', 'aborted', 'timeout']) {
            assert.strictEqual(assertRunTransition('running', target), target);
            assert.throws(() => assertRunTransition(target, 'running'), (err) => err.code === 'CONFLICT');
        }
    });

    test('7. Session lifecycle is ordered and terminal-aware', () => {
        assert.ok(SESSION_STATES.includes('interrupted'));
        assert.strictEqual(assertSessionTransition('created', 'active'), 'active');
        assert.strictEqual(assertSessionTransition('active', 'paused'), 'paused');
        assert.strictEqual(assertSessionTransition('paused', 'active'), 'active');
        assert.strictEqual(assertSessionTransition('interrupted', 'active'), 'active');
        assert.strictEqual(assertSessionTransition('active', 'completed'), 'completed');
        assert.throws(() => assertSessionTransition('completed', 'active'), (err) => err.code === 'CONFLICT');
        assert.throws(() => assertSessionTransition('created', 'completed'), (err) => err.code === 'CONFLICT');
    });

    test('8. runtime outcomes map onto Task and Run statuses consistently', () => {
        assert.strictEqual(outcomeToTaskStatus('completed'), 'completed');
        assert.strictEqual(outcomeToTaskStatus('failed'), 'failed');
        assert.strictEqual(outcomeToTaskStatus('timeout'), 'failed');
        assert.strictEqual(outcomeToTaskStatus('aborted'), 'cancelled');
        assert.strictEqual(outcomeToRunStatus('completed'), 'completed');
        assert.strictEqual(outcomeToRunStatus('failed'), 'failed');
        assert.strictEqual(outcomeToRunStatus('timeout'), 'timeout');
        assert.strictEqual(outcomeToRunStatus('aborted'), 'aborted');
        assert.strictEqual(outcomeToRunStatus('unknown'), 'failed');
    });
});
