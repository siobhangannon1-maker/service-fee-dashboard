import type { SupabaseClient } from '@supabase/supabase-js';

// Letters the full workflow check has confirmed as fully sent (including manual
// completions) are filed, so later list reads skip their Praktika/MediRef lookups.
// A filing counts only while every sending detail below is unchanged; a resend,
// retry or edit changes one of them, and the letter is checked in full again.
export const sentFilingTable = 'report_draft_sent_filings';
const fingerprintFields = ['status', 'updated_at', 'provider_approved_at', 'uploaded_to_praktika', 'uploaded_to_praktika_at',
  'emailed_to_referrer_at', 'completed_at', 'workflow_status', 'workflow_started_at', 'workflow_completed_at', 'workflow_error',
  'workflow_praktika_upload_status', 'workflow_icon_update_status', 'workflow_mediref_status', 'workflow_periodontal_chart_status',
  'praktika_letter_icon_updated_at', 'periodontal_chart_attached_at', 'periodontal_chart_attachment_error'] as const;
type Row = Record<string, unknown> & { id: string };
type Filing = { draft_id: string; fingerprint: string; overrides: Record<string, unknown> };
const approved = (row: Record<string, unknown>) => ['approved', 'uploaded_to_praktika'].includes(String(row.status || ''));

export function sentFingerprint(row: Record<string, unknown>) {
  return JSON.stringify(fingerprintFields.map((key) => row[key] ?? null));
}

// A failed read files nothing: those letters simply get the full check, as before.
export async function readSentFilings(db: SupabaseClient, ids: string[]) {
  const result = new Map<string, Filing>();
  const signal = AbortSignal.timeout(3000);
  await Promise.all(Array.from({ length: Math.ceil(ids.length / 200) }, async (_, i) => {
    try {
      const { data, error } = await db.from(sentFilingTable).select('draft_id,fingerprint,overrides')
        .in('draft_id', ids.slice(i * 200, (i + 1) * 200)).abortSignal(signal);
      if (error || !Array.isArray(data)) return;
      for (const filing of data as Filing[]) result.set(filing.draft_id, filing);
    } catch { /* unfiled: full check */ }
  }));
  return result;
}

// Filed letters get back exactly the result the full check gave when they were filed.
export function applySentFilings<T extends Row>(rows: T[], filings: ReadonlyMap<string, Filing>) {
  const filed = new Map<string, T>(), open: T[] = [];
  for (const row of rows) {
    const filing = filings.get(row.id);
    const resolved = filing?.overrides?.workflow_resolved as { status?: unknown } | undefined;
    if (filing && approved(row) && filing.fingerprint === sentFingerprint(row) && resolved?.status === 'completed')
      filed.set(row.id, { ...row, ...filing.overrides });
    else open.push(row);
  }
  return { filed, open };
}

// Only a successful, current check that says "completed" files a letter.
export function confirmedSentFilings(originals: Row[], checked: Row[]): Filing[] {
  const byId = new Map(originals.map((row) => [row.id, row]));
  return checked.flatMap((row) => {
    const original = byId.get(row.id);
    const resolved = row.workflow_resolved as { status?: unknown; lookupUnavailable?: unknown } | undefined;
    if (!original || !approved(original) || row.workflowStatusStale || resolved?.status !== 'completed' || resolved.lookupUnavailable) return [];
    const overrides: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row))
      if (JSON.stringify(value) !== JSON.stringify(original[key])) overrides[key] = value;
    return [{ draft_id: row.id, fingerprint: sentFingerprint(original), overrides }];
  });
}

// Best effort: writes only to the filing table, never to letters or helper jobs.
export async function fileSentLetters(db: SupabaseClient, filings: Filing[]) {
  const signal = AbortSignal.timeout(3000);
  // Batches keep the first run after deployment (thousands of old letters) small per request.
  await Promise.all(Array.from({ length: Math.ceil(filings.length / 200) }, async (_, i) => {
    try {
      await db.from(sentFilingTable).upsert(filings.slice(i * 200, (i + 1) * 200), { onConflict: 'draft_id' }).abortSignal(signal);
    } catch { /* retried on the next full check */ }
  }));
}
