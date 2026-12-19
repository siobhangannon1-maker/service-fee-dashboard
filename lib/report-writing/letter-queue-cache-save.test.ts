import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

// Runs the real POST handler of the letter queue route against a fake Supabase client.
const source = readFileSync('app/api/report-writing/letter-queue/route.ts', 'utf8');
const body = source.slice(source.indexOf('const ALLOWED_STATUSES')).replaceAll('export async function', 'async function');
const code = ts.transpileModule(`${body}\n({ POST })`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function fixture() {
  const updates: Record<string, unknown>[] = [];
  const row = { id: 'queue-1', provider_id: 'provider-1', status: 'queued', report_draft_id: null,
    raw_json: { clinical_notes_hydration_result: 'none_found' }, source_clinical_notes: 'Appointment notes: synthetic' };
  const query = (payload?: Record<string, unknown>) => {
    if (payload) updates.push(payload);
    const chain = { eq: () => chain, select: () => chain,
      single: async () => ({ data: payload ? { ...row, ...payload } : row, error: null }) };
    return chain;
  };
  const supabase = { from: () => ({ select: () => query(), update: (payload: Record<string, unknown>) => query(payload) }) };
  const { POST } = runInNewContext(code, {
    Request, Response, NextResponse: Response, supabase, console: { error() {} },
    sensitiveApiAccess: async () => null,
    getAuditActor: async () => ({ actorInitials: 'SY', actorFullName: 'Synthetic' }),
    createReportAuditEvent: async () => {},
  }) as { POST: (r: Request) => Promise<Response> };
  const post = (json: Record<string, unknown>) =>
    POST(new Request('http://localhost/api/report-writing/letter-queue', { method: 'POST', body: JSON.stringify(json) }));
  return { updates, post };
}

test('live clinical notes are saved without a status and the queue status is left alone', async () => {
  const f = fixture();
  const response = await f.post({ queueId: 'queue-1', cachedClinicalNotes: ' Synthetic note ', cachedClinicalNotesSource: 'praktika_live' });
  assert.equal(response.status, 200);
  assert.equal(f.updates.length, 1);
  const update = f.updates[0];
  assert.equal('status' in update, false);
  assert.equal(update.source_clinical_notes, 'Synthetic note');
  const raw = update.raw_json as Record<string, unknown>;
  assert.equal(raw.cached_clinical_notes, 'Synthetic note');
  assert.equal(raw.cached_clinical_notes_source, 'praktika_live');
  assert.equal(raw.clinical_notes_hydration_result, 'none_found');
});

test('auto-filled referrer is saved without a status', async () => {
  const f = fixture();
  const response = await f.post({ queueId: 'queue-1', referrerName: 'Dr Synthetic', referrerAddress: '1 Synthetic St' });
  assert.equal(response.status, 200);
  assert.equal('status' in f.updates[0], false);
  assert.equal(f.updates[0].referrer_name, 'Dr Synthetic');
});

test('a status update still sets the status', async () => {
  const f = fixture();
  assert.equal((await f.post({ queueId: 'queue-1', status: 'started' })).status, 200);
  assert.equal(f.updates[0].status, 'started');
});

test('invalid status or missing queue id is rejected before any update', async () => {
  for (const json of [{ queueId: 'queue-1', status: 'deleted' }, { queueId: 'queue-1', status: '' }, { queueId: 'queue-1', status: null }, { cachedClinicalNotes: 'x' }]) {
    const f = fixture();
    assert.equal((await f.post(json)).status, 400, JSON.stringify(json));
    assert.equal(f.updates.length, 0);
  }
});
