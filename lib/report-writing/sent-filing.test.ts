import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { applySentFilings, confirmedSentFilings, fileSentLetters, readSentFilings, sentFingerprint } from './sent-filing';

const sent = { id: 'a', status: 'approved', updated_at: '2026-12-01T00:00:00Z', workflow_status: 'completed', workflow_mediref_status: 'completed' };
const completed = { status: 'completed', branches: {}, message: null };

test('a letter the check confirms as sent is filed with the exact check result', () => {
  const checked = [{ ...sent, workflow_resolved: completed, workflow_continuation_context: 'present' }];
  const [filing] = confirmedSentFilings([sent], checked);
  assert.equal(filing.draft_id, 'a');
  assert.equal(filing.fingerprint, sentFingerprint(sent));
  assert.deepEqual(filing.overrides, { workflow_resolved: completed, workflow_continuation_context: 'present' });
  const { filed, open } = applySentFilings([sent], new Map([['a', filing]]));
  assert.deepEqual(open, []);
  assert.deepEqual(filed.get('a'), checked[0]);
});

test('manually completed letters are filed too', () => {
  const manual = { ...completed, operatorCompletion: { source: 'operator_manual_completion', attestedBranches: ['icon'] } };
  assert.equal(confirmedSentFilings([sent], [{ ...sent, workflow_resolved: manual }]).length, 1);
});

test('unfinished, unavailable or stale checks never file a letter', () => {
  for (const row of [
    { ...sent, workflow_resolved: { ...completed, status: 'needs_attention' } },
    { ...sent, workflow_resolved: { ...completed, lookupUnavailable: true } },
    { ...sent, workflow_resolved: completed, workflowStatusStale: true },
    { ...sent },
  ]) assert.deepEqual(confirmedSentFilings([sent], [row]), []);
  const draft = { ...sent, status: 'draft' };
  assert.deepEqual(confirmedSentFilings([draft], [{ ...draft, workflow_resolved: completed }]), []);
});

test('any later change to a filed letter sends it back for the full check', () => {
  const [filing] = confirmedSentFilings([sent], [{ ...sent, workflow_resolved: completed }]);
  for (const changed of [
    { ...sent, updated_at: '2026-12-02T00:00:00Z' },
    { ...sent, workflow_status: 'running' },
    { ...sent, workflow_mediref_status: 'pending' },
    { ...sent, status: 'draft' },
  ]) {
    const { filed, open } = applySentFilings([changed], new Map([['a', filing]]));
    assert.equal(filed.size, 0); assert.deepEqual(open, [changed]);
  }
  const notCompleted = { ...filing, overrides: { workflow_resolved: { status: 'needs_attention' } } };
  assert.equal(applySentFilings([sent], new Map([['a', notCompleted]])).filed.size, 0);
});

function fakeDb(fail: boolean, writes: unknown[] = []) {
  return { from(table: string) {
    const q: any = { select: () => q, in: () => q, abortSignal: () => q,
      upsert: (rows: unknown, options: unknown) => { writes.push({ table, rows, options }); return q; },
      then(resolve: (v: unknown) => void, reject: (v: unknown) => void) {
        if (fail) return Promise.reject(new Error('down')).then(resolve, reject);
        return Promise.resolve({ data: [{ draft_id: 'a', fingerprint: 'f', overrides: {} }], error: null }).then(resolve, reject);
      } };
    return q;
  } } as any;
}

test('a failed filing read or write never breaks the list', async () => {
  assert.equal((await readSentFilings(fakeDb(true), ['a'])).size, 0);
  assert.equal((await readSentFilings(fakeDb(false), ['a'])).size, 1);
  await fileSentLetters(fakeDb(true), [{ draft_id: 'a', fingerprint: 'f', overrides: {} }]);
  const writes: unknown[] = [];
  await fileSentLetters(fakeDb(false, writes), []);
  assert.equal(writes.length, 0);
});

test('filing writes only to the filing table', async () => {
  const writes: Array<{ table: string }> = [];
  await fileSentLetters(fakeDb(false, writes), [{ draft_id: 'a', fingerprint: 'f', overrides: {} }]);
  assert.deepEqual(writes.map((w) => w.table), ['report_draft_sent_filings']);
  const source = readFileSync('lib/report-writing/sent-filing.ts', 'utf8');
  assert.equal((source.match(/\.(insert|update|upsert|delete)\s*\(/g) || []).length, 1);
  assert.doesNotMatch(source, /report_drafts'|helper_jobs/);
});
