import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

// Run on the bundled Node even when native TypeScript stripping is unavailable.
const source = readFileSync(new URL('../src/lib/visible-poll.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { pollWhileVisible } = await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));

class Visibility extends EventTarget {
  hidden = false;
  setHidden(hidden) {
    this.hidden = hidden;
    this.dispatchEvent(new Event('visibilitychange'));
  }
}

test('polls only when visible, never overlaps, and stops on a terminal result', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const visibility = new Visibility();
  visibility.hidden = true;
  const reads = [], values = [];
  let respond;
  const stop = pollWhileVisible(
    signal => {
      reads.push(signal);
      return new Promise(resolve => { respond = resolve; });
    },
    value => { values.push(value); return value === 'done'; },
    2000, visibility,
  );
  t.mock.timers.tick(10000);
  assert.equal(reads.length, 0);
  visibility.setHidden(false);
  visibility.setHidden(false);
  t.mock.timers.tick(2000);
  assert.equal(reads.length, 1);
  t.mock.timers.tick(10000);
  assert.equal(reads.length, 1);
  respond('waiting');
  await Promise.resolve();
  assert.deepEqual(values, ['waiting']);
  visibility.setHidden(true);
  t.mock.timers.tick(10000);
  assert.equal(reads.length, 1);
  visibility.setHidden(false);
  t.mock.timers.tick(2000);
  assert.equal(reads.length, 2);
  respond('done');
  await Promise.resolve();
  visibility.setHidden(false);
  t.mock.timers.tick(10000);
  assert.equal(reads.length, 2);
  assert.deepEqual(values, ['waiting', 'done']);
  stop();
});

test('cleanup aborts a pending read and suppresses a late response even if it resolves', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const visibility = new Visibility();
  let signal, respond;
  let received = false;
  const stop = pollWhileVisible(
    activeSignal => {
      signal = activeSignal;
      return new Promise(resolve => { respond = resolve; });
    },
    () => { received = true; return false; },
    20, visibility,
  );
  t.mock.timers.tick(20);
  stop();
  assert.ok(signal.aborted);
  respond('late');
  await Promise.resolve();
  assert.equal(received, false);
});

test('a transient read rejection retries after the interval', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const visibility = new Visibility();
  let reads = 0;
  let result;
  const stop = pollWhileVisible(
    async () => { if (!reads++) throw Error('Fixture error'); return 'recovered'; },
    value => { result = value; return true; },
    20, visibility,
  );
  t.mock.timers.tick(20);
  await Promise.resolve();
  assert.equal(reads, 1);
  t.mock.timers.tick(20);
  await Promise.resolve();
  assert.equal(reads, 2);
  assert.equal(result, 'recovered');
  stop();
});
