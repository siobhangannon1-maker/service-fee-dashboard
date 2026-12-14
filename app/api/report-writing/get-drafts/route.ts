import { createDraftListInflight } from '@/lib/report-writing/draft-list-inflight';
import { readDraftList, readDocumentAvailability, parseDraftPageQuery, readDraftPage, readDraftCounts } from '@/lib/report-writing/draft-list-reader';
import { toDraftListItem } from '@/lib/report-writing/draft-contract';
import { applySentFilings, confirmedSentFilings, fileSentLetters, readSentFilings } from '@/lib/report-writing/sent-filing';
import { sensitiveApiAccess } from "@/lib/auth";
import { projectWorkflowRecovery, staleWorkflowStatus } from "@/lib/report-writing/workflow-recovery"
import { NextResponse } from "next/server"
import { createClient } from "@supabase/supabase-js"

export const runtime = "nodejs"

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

const readInflight = createDraftListInflight();

export async function GET(req: Request) {
  const accessDenied = await sensitiveApiAccess("/api/report-writing/get-drafts");
  if (accessDenied) return accessDenied;

  try {
    const { searchParams } = new URL(req.url)
    const providerId = searchParams.get("providerId")

    // History pages: only this page's letters are read, checked and enriched.
    const page = parseDraftPageQuery(searchParams)
    if (page) {
      const [{ rows, nextCursor }, counts] = await Promise.all([
        readDraftPage(supabase, page),
        page.cursor ? Promise.resolve(null) : readDraftCounts(supabase),
      ])
      const availability = await readDocumentAvailability(supabase, page.providerId, rows.map((row) => row.id))
      let recovered = rows
      try { recovered = await projectWorkflowRecovery(supabase, rows) }
      catch { recovered = rows.map(staleWorkflowStatus) }
      const drafts = recovered.map((draft) => {
        const state = availability.get(String(draft.id))
        return toDraftListItem(draft, state && state.revision === draft.updated_at ? state.available : null)
      })
      return NextResponse.json({ success: true, drafts, nextCursor, counts }, { headers: { 'Cache-Control': 'private, no-store' } })
    }

    const load = async () => {
      const [durableDrafts, availability] = await Promise.all([
        readDraftList(supabase, providerId), readDocumentAvailability(supabase, providerId),
      ])
      // Letters already confirmed as fully sent are filed and not re-checked.
      const { filed, open } = applySentFilings(durableDrafts, await readSentFilings(supabase, durableDrafts.map((draft) => draft.id)))
      // Auxiliary status enrichment must never discard successfully loaded History.
      let checked = open
      try { checked = await projectWorkflowRecovery(supabase, open) }
      catch { checked = open.map(staleWorkflowStatus) }
      await fileSentLetters(supabase, confirmedSentFilings(open, checked))
      const checkedById = new Map(checked.map((draft) => [draft.id, draft]))
      const recovered = durableDrafts.map((draft) => filed.get(draft.id) || checkedById.get(draft.id) || draft)
      return recovered.map((draft) => {
        const state = availability.get(String(draft.id))
        return toDraftListItem(draft, state && state.revision === draft.updated_at ? state.available : null)
      })
    };
    // Staff actions need a fresh read, never a snapshot begun before their write.
    const drafts = searchParams.get('background') === '1'
      ? await readInflight(providerId || 'all', load) : await load();
    return NextResponse.json({ success: true, drafts }, { headers: { 'Cache-Control': 'private, no-store' } })

  } catch {

    return NextResponse.json(
      {
        success: false,
        error: "Failed to load report drafts.",
      },
      { status: 500 }
    )
  }
}