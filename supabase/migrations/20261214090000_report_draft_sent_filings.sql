-- Sent-letter filing: once the full workflow check confirms a letter is fully sent, the
-- Typist list files it here and stops re-checking it. A filing only counts while the
-- letter's sending details still match its fingerprint; any later change (resend, retry,
-- edit) makes it stale and the letter is checked in full again.
-- Separate table, not a column on report_drafts: writes to report_drafts fire the
-- historical/resolution fence triggers, which could invalidate existing completion evidence.
begin;
create table if not exists public.report_draft_sent_filings (
 draft_id uuid primary key references public.report_drafts(id) on delete cascade,
 fingerprint text not null,
 overrides jsonb not null default '{}'::jsonb,
 filed_at timestamptz not null default now()
);
alter table public.report_draft_sent_filings enable row level security;
revoke all on public.report_draft_sent_filings from anon, authenticated;
commit;
