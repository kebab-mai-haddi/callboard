// test/run.ts ends a test file that outlives its budget (test/file-budget.ts),
// in both of its phases, fails the run, and names the file and what it still
// ran. The budget's own rules are in test/file-budget.test.ts.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TIMES_FILE } from './file-times.ts';
import { alive, machine, quick, summary, testDir } from './runner-helpers.ts';

/** The pids the held-open fixture recorded: its own, and its child's. */
function heldPids(dir: string): number[] {
  const probe = readdirSync(dir).find((n) => n.startsWith('probe-quick-'))!;
  return readFileSync(join(dir, probe, 'held-pids'), 'utf8').split(' ').map(Number);
}

/** Room for the fixture to start and its test to pass on a busy machine: the budget runs out after. */
const BUDGET = { CALLBOARD_TEST_FILE_BUDGET_MS: '10000' };

function leftNothing(t: TestContext, dir: string): void {
  assert.deepEqual(heldPids(dir).filter(alive), [], 'neither the file nor its child still runs');
  assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith('cb-run-') || n.endsWith('.lock') && /-run-\d+/.test(n)), [], 'the run directory is gone, and its place is freed');
}

test('a unit file whose tests passed but which a child keeps running is ended once past its budget, with a child that ignores SIGTERM; the run fails, names both, and goes on', async (t) => {
  const dir = testDir(t);
  const run = await quick(t, dir, ['../runner/held-open.ts', 'test/e2e-pass.test.ts'], { ...machine(t, dir).env, ...BUDGET, RUNNER_STUBBORN: '1' }, 'full');
  assert.equal(run.code, 1, run.out);
  const [, child] = heldPids(dir);
  assert.match(run.out, new RegExp(`^\\.\\./runner/held-open\\.ts ran past its budget of 10s, so the runner ends it\\. It still ran:\\n  ${child} \\S*node\\S* -e .* stray-child$`, 'm'));
  assert.match(run.out, /\n    unit files: 1, failed in \d+s\n    CLI files: none\n  end-to-end files, 4 at once: 1, passed in \d+s\n  ended past its budget: \.\.\/runner\/held-open\.ts\n/);
  leftNothing(t, dir);
  const times = existsSync(join(dir, TIMES_FILE)) ? readFileSync(join(dir, TIMES_FILE), 'utf8') : '';
  assert.doesNotMatch(times, /held-open/, 'a file the runner ended teaches nothing of its time');
});

test('an end-to-end file that outlives its budget fails its tier, though it exits 0 when it is ended, and a quick check\'s summary names it', async (t) => {
  const dir = testDir(t);
  const q = await quick(t, dir, ['../runner/e2e-held-open.ts'], BUDGET);
  assert.equal(q.code, 1, q.out);
  assert.match(summary(q.out), /^Quick check failed [^]*\n  unit files: passed [^]*\n  end-to-end files: failed in \d+s, 1 \(2 at once\):\n    \.\.\/runner\/e2e-held-open\.ts\n  ended past its budget: \.\.\/runner\/e2e-held-open\.ts\n  left behind: nothing$/);
  leftNothing(t, dir);
});
