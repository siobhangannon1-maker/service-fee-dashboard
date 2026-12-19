import { perioStructureDiagnostic } from "../lib/praktika/perio-structure-diagnostic";
import { classifyPraktikaRedirect, praktikaUploadResponseDiagnostic } from "../lib/praktika/authentication-probe";
import { praktikaJobEligibility } from "../lib/praktika/job-eligibility";
import { PraktikaReadFailure, type PraktikaReadFailureCategory, allowedPraktikaRead, validatePraktikaRead, PERIO_READ_FIELDS, verifiedReadOperation, PRAKTIKA_RETRIEVAL_JOB_TYPES } from "../lib/praktika/read-operations";
import { isConfirmedPraktikaUpload } from "../lib/report-writing/praktika-upload-result";
import { brisbaneAppointmentDate } from "../lib/report-writing/appointment-date";
import { PraktikaHelperUnavailable } from "../lib/praktika/helper-lease";
import { PraktikaOwnershipLost, type PraktikaJobOwnership } from "../lib/praktika/helper-lease";
import { nextPraktikaRequestId, praktikaIconFailure, praktikaIconFailureMessage, praktikaSessionId, redactPraktikaSessionId, withPraktikaRequestId, type PraktikaIconFailure } from "../lib/praktika/icon-write";
import { type APIResponse, type BrowserContext } from "playwright";
import { createClient } from "@supabase/supabase-js";

const PRAKTIKA_BASE_URL = "https://praktika.praktika.net.au";
const WORKER_ID = `praktika-helper-${process.pid}`;

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  {
    auth: { autoRefreshToken: false, persistSession: false },
  },
);

type UploadFailureCategory = "preparation_failure" | "ownership_unavailable" | "ownership_lost"
  | "browser_unavailable" | "context_closed" | "request_timeout" | "transport_failure"
  | "http_307" | "http_other" | "response_read_failure" | "response_validation_failure"
  | "result_persistence_failure" | "unknown_failure";
type UploadDiagnostic = Partial<ReturnType<typeof praktikaUploadResponseDiagnostic>> & {
  jobId: string;
  stage: "preparation" | "pre_dispatch" | "request_invoked" | "response_read" | "response_validation" | "result_persistence";
  requestInvoked: boolean;
  httpStatus?: number;
};

// Fixed categories only: never retain identifiers, bodies, URLs or error messages.
type IconDiagnostic = {
  stage: "pre_dispatch" | "request_invoked" | "response_read" | "response_validation" | "result_persistence";
  requestInvoked: boolean;
  httpStatus?: number;
  responseCategory: "not_received" | "unread" | "empty" | "html" | "json" | "malformed_json";
  httpErrorCategory?: "authentication" | "validation" | "internal_exception" | "generic_error" | "unknown";
  requestDurationMs?: number;
  requestTimingEnd?: "response_received" | "request_failed";
  redirectCategory?: "login_redirect" | "same_origin_other_redirect" | "external_redirect" | "redirect_destination_unavailable";
};

// Inspect only recognised envelope fields. Never return server-provided strings or codes.
function classifyIconHttpError(value: unknown): NonNullable<IconDiagnostic["httpErrorCategory"]> {
  const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
  const present = (v: unknown) => Array.isArray(v) ? v.length > 0
    : record(v) ? Object.keys(v).length > 0 : v !== undefined && v !== null && v !== false && v !== "";
  let authentication = false, validation = false, exception = false, generic = false;
  for (const entry of (Array.isArray(value) ? value.slice(0, 16) : [value])) {
    if (!record(entry)) continue;
    exception ||= present(entry.exception);
    generic ||= present(entry.error) || present(entry.errors) || entry.success === false || entry.ok === false;
    validation ||= present(entry.validationErrors);
    const envelopes = [entry, entry.error, entry.exception].filter(record);
    for (const envelope of envelopes) {
      generic ||= typeof envelope.message === "string" && envelope.message.length > 0;
      exception ||= [envelope.name, envelope.type].some(v => typeof v === "string" &&
        /^(?:DBException|DatabaseException|RuntimeException|ErrorException|InternalServerError)$/i.test(v));
    }
    const fields = [entry.error, entry.exception, ...envelopes.flatMap(e => [e.name, e.type, e.message, e.error])];
    for (const field of fields) {
      if (typeof field !== "string") continue;
      const text = field.slice(0, 4096);
      authentication ||= /dbunauthorisedexception|dbunauthorizedexception|not logged in|logged[- ]out|expired session|session expired|login failed|authentication (?:failed|required)/i.test(text);
      validation ||= /validation(?:error|exception)|validation failed|invalid (?:appointment|practice|icon)(?:[ _-]?id)?\b|missing required field/i.test(text);
    }
  }
  return authentication ? "authentication" : validation ? "validation" : exception ? "internal_exception" : generic ? "generic_error" : "unknown";
}

// Returns what it logged so a failed job can record the same fixed categories.
function logIconDiagnostic(icon: IconDiagnostic | undefined, error?: unknown) {
  if (!icon) return undefined;
  try {
    const failureCategory = !error ? "none"
      : error instanceof PraktikaOwnershipLost ? "ownership_lost"
      : error instanceof PraktikaHelperUnavailable ? "browser_or_auth_unavailable"
      : icon.stage === "result_persistence" ? "result_persistence_failure"
      : typeof error === "object" && error !== null && "name" in error && (error.name === "TimeoutError" || error.name === "AbortError") ? "request_timeout"
      : icon.httpStatus !== undefined && (icon.httpStatus < 200 || icon.httpStatus >= 300) ? "http_error"
      : icon.stage === "response_read" ? "response_read_failure"
      : icon.stage === "response_validation" ? "response_validation_failure"
      : icon.requestInvoked ? "transport_or_context_failure" : "pre_dispatch_failure";
    const diagnostic = {
      jobType: "update_praktika_letter_icons", outcome: error ? "failed" : "completed",
      ...icon, boundary: icon.stage === "result_persistence" ? "result_persistence"
        : icon.requestInvoked ? "after_dispatch" : "before_dispatch", failureCategory,
    };
    console.log("[Praktika icon] diagnostic", diagnostic);
    return diagnostic;
  } catch { /* Observation must never affect write handling or replay decisions. */ }
  return undefined;
}

type ReportReferrer = {
  id?: string;
  name?: string | null;
  address?: string | null;
  praktika_referrer_id?: string | null;
  practice_name?: string | null;
  phone?: string | null;
  email?: string | null;
  is_active?: boolean | null;
  raw_json?: Record<string, unknown> | null;
  praktika_referrer_key?: string | null;
};

type PraktikaReferral = {
  id?: string | number;
  date?: string;
  createdDate?: string;
  reason?: string;
  party?: {
    id?: string | number;
    clinicId?: string | number;
    provider?: {
      id?: string | number;
      title?: string;
      firstName?: string;
      lastName?: string;
      providerNumber?: string;
    };
  };
  providerId?: string | number | null;
  [key: string]: unknown;
};

type ClinicalNote = {
  id?: string | number;
  author?: string;
  date?: string;
  text?: string;
  notes?: string;
  note?: string;
  body?: string;
  content?: string;
  value?: string;
  deleted?: boolean;
  appointmentid?: string | number | null;
  appointmentId?: string | number | null;
  appointment_id?: string | number | null;
  iAppointmentId?: string | number | null;
  dateCreated?: string;
  createdDate?: string;
  created?: string;
  history?: ClinicalNote[];
  [key: string]: unknown;
};

function nowIso() {
  return new Date().toISOString();
}

function clean(value: unknown) {
  return String(value ?? "").trim();
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function normaliseName(value: unknown) {
  return clean(value)
    .toLowerCase()
    .replace(/^dr\.?\s+/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function normaliseKey(value: unknown) {
  return clean(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/gi, "");
}

function looksLoggedOut(text: string) {
  const lower = text.toLowerCase();

  return (
    lower.includes("login failed") ||
    lower.includes("logged-out") ||
    lower.includes("logged out") ||
    lower.includes("not logged in") ||
    lower.includes("dbunauthorisedexception") ||
    lower.includes("hijacked or expired session") ||
    lower.includes("expired session") ||
    lower.includes("/v2/login") ||
    lower.includes('type="password"')
  );
}

function looksLikeHtml(text: string) {
  const lower = text.trim().toLowerCase();
  return lower.startsWith("<!doctype") || lower.startsWith("<html");
}

async function jobEligible(appUserId: string | null | undefined, job: { job_type: string; request: unknown }, ownership: PraktikaJobOwnership) {
  await ownership.assertOwned();
  if (ownership.isShuttingDown?.()) return false;
  let query = supabase.from("praktika_sessions")
    .select("status,authenticated_at,helper_heartbeat_at,helper_instance_id,current_url,app_user_id,experimental_auth_status,experimental_auth_at,experimental_helper_instance_id");
  query = appUserId ? query.eq("scope", "user").eq("app_user_id", appUserId)
    : query.eq("scope", "practice").is("app_user_id", null);
  const { data, error } = await query.abortSignal(AbortSignal.timeout(5000)).maybeSingle();
  await ownership.assertOwned();
  return !error && praktikaJobEligibility(data, job.job_type, job.request).eligible;
}

export class PraktikaJobQueueUnavailable extends Error {
  constructor() { super("Praktika job queue is temporarily unavailable."); }
}

async function claimNextJob(appUserId: string | null | undefined, ownership: PraktikaJobOwnership) {
  const writesAllowed = await ownership.canClaimWrites?.() ?? true;
  let query = supabase
    .from("praktika_helper_jobs")
    .select("*")
    .eq("status", "pending")
    .neq("job_type", "complete_report_workflow")
    .lte("available_at", nowIso())
    .order("priority", { ascending: true })
    .order("created_at", { ascending: true })
    .limit(20);

  if (appUserId) {
    query = query.eq("app_user_id", appUserId);
  } else {
    query = query.is("app_user_id", null);
  }

  if (!writesAllowed) query = query.in("job_type", PRAKTIKA_RETRIEVAL_JOB_TYPES);

  // Discovery is not authorization: an empty queue needs no session eligibility read.
  let { data: jobs, error } = await query;

  if (error) throw new PraktikaJobQueueUnavailable();
  if (!jobs || jobs.length === 0) return null;

  if (!await jobEligible(appUserId, { job_type: "write_gate", request: {} }, ownership)) {
    // Preserve read discovery beyond the first twenty blocked writes.
    ({ data: jobs, error } = await query.in("job_type", Object.keys(PERIO_READ_FIELDS)));
    if (error) throw new PraktikaJobQueueUnavailable();
    if (!jobs || jobs.length === 0) return null;
  }

  // Skip blocked writes without changing their attempts; eligible reads may pass them.
  let job = null;
  for (const candidate of jobs) {
    if (!writesAllowed && !(allowedPraktikaRead(candidate.job_type, candidate.request)
      || verifiedReadOperation(candidate.job_type, candidate.request)
      || candidate.job_type === "hydrate_report_letter_queue_item")) continue;
    if (await jobEligible(appUserId, candidate, ownership)) { job = candidate; break; }
  }
  if (!job) return null;

  const { data: claimed, error: claimError } = await supabase
    .from("praktika_helper_jobs")
    .update({
      status: "processing",
      locked_at: nowIso(),
      locked_by: WORKER_ID,
      attempts: Number(job.attempts || 0) + 1,
      updated_at: nowIso(),
    })
    .eq("id", job.id)
    .eq("status", "pending")
    .select("*")
    .maybeSingle();

  if (claimError) throw new PraktikaJobQueueUnavailable();

  return claimed;
}

async function completeJob(jobId: string, response: unknown) {
  const { error } = await supabase
    .from("praktika_helper_jobs")
    .update({
      status: "completed",
      response,
      completed_at: nowIso(),
      updated_at: nowIso(),
    })
    .eq("id", jobId);

  if (error) throw new Error(error.message);
}

async function failJob(job: any, message: string, forcePermanent = false, readFailure?: { jobType: string; attempt: number; failureCategory: PraktikaReadFailureCategory; httpStatus?: number }, uploadFailure?: UploadDiagnostic & { failureCategory: UploadFailureCategory }, iconFailure?: PraktikaIconFailure) {
  const attempts = Number(job.attempts || 0);
  const transientReadFailure = Boolean(
    readFailure && ["http_307", "transport_failure"].includes(readFailure.failureCategory),
  );
  const maxAttempts = transientReadFailure ? 10 : 3;
  const permanent = forcePermanent || attempts >= maxAttempts;

  const { error } = await supabase
    .from("praktika_helper_jobs")
    .update({
      status: permanent ? "failed" : "pending",
      error_message: message,
      ...(readFailure ? { response: { readFailure } } : {}),
      ...(uploadFailure ? { response: { ...(job.response && typeof job.response === "object" && !Array.isArray(job.response) ? job.response : {}), uploadFailure } } : {}),
      ...(iconFailure ? { response: { iconFailure } } : {}),
      failed_at: permanent ? nowIso() : null,
      available_at: permanent
        ? nowIso()
        : new Date(Date.now() + 60_000).toISOString(),
      locked_at: null,
      locked_by: null,
      updated_at: nowIso(),
    })
    .eq("id", job.id);

  if (error) throw new Error(error.message);
}

function parsePraktikaResponse(text: string, status: number) {
  if (looksLoggedOut(text) || looksLikeHtml(text)) {
    throw new Error(`Praktika helper session is logged out: ${text.slice(0, 500)}`);
  }

  if (!text.trim()) {
    if (status >= 200 && status < 300) return { ok: true, empty: true };
    throw new Error(`Praktika returned an empty response with status ${status}.`);
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Praktika helper returned non-JSON: ${text.slice(0, 500)}`);
  }
}

async function runJsonOrFormRequest(context: BrowserContext, request: any, beforeRequest?: () => Promise<void>, upload?: UploadDiagnostic, icon?: IconDiagnostic) {
  const method = request.method || "POST";
  const contentType = request.contentType || "json";
  const referer =
    request.referer || `${PRAKTIKA_BASE_URL}/v2/patient-directory/patient-search`;

  if (method !== "POST") {
    throw new Error(`Unsupported Praktika helper method: ${method}`);
  }

  const headers: Record<string, string> = {
    Accept: "application/json, text/plain, */*",
    Origin: PRAKTIKA_BASE_URL,
    Referer: referer,
    "X-Requested-With": "XMLHttpRequest",
  };

  if (upload) upload.stage = "pre_dispatch";
  // Runs before the body is read: icon writes set their session-based request_id here.
  await beforeRequest?.();

  let data: any;

  if (contentType === "form") {
    headers["Content-Type"] = "application/x-www-form-urlencoded";

    const params = new URLSearchParams();

    for (const [key, value] of Object.entries(request.body || {})) {
      if (Array.isArray(value)) {
        value.forEach((item) => params.append(key, String(item)));
      } else if (value !== undefined && value !== null) {
        params.append(key, String(value));
      }
    }

    data = params.toString();
  } else {
    headers["Content-Type"] = "application/json";
    data = request.body;
  }

  const requestUrl = `${PRAKTIKA_BASE_URL}${request.path}`;
  const requestOptions = {
      headers,
      data,
      timeout: 120_000,
      maxRedirects: 0, // Never replay an external action through a redirect.
  };
  // Diagnostic boundary only; the existing externalStarted replay guard is unchanged.
  if (upload) { upload.stage = "request_invoked"; upload.requestInvoked = true; }
  if (icon) { icon.stage = "request_invoked"; icon.requestInvoked = true; }
  // Start after authentication/dispatch guards; stop when the request settles.
  const requestStarted = icon ? performance.now() : undefined;
  let response: APIResponse;
  try {
    response = await context.request.post(requestUrl, requestOptions);
    if (icon) icon.requestTimingEnd = "response_received";
  } finally {
    if (icon && requestStarted !== undefined) {
      icon.requestDurationMs = Math.max(0, Math.round(performance.now() - requestStarted));
      icon.requestTimingEnd ??= "request_failed";
    }
  }

  if (upload) { upload.stage = "response_read"; upload.httpStatus = response.status(); }
  if (upload && !response.ok()) {
    try { Object.assign(upload, praktikaUploadResponseDiagnostic(response.status(), response.headers(), response.url(), requestUrl)); }
    catch { /* Diagnostics must not change upload handling. */ }
  }
  if (icon) {
    icon.stage = "response_read"; icon.httpStatus = response.status(); icon.responseCategory = "unread";
    // Reuse sanitised redirect labels only; never emit headers or destinations.
    try {
      if (response.status() >= 300 && response.status() < 400) {
        icon.redirectCategory = classifyPraktikaRedirect(response.headers().location, requestUrl).redirect_category;
      }
    } catch { /* Diagnostics cannot change request handling. */ }
  }
  const text = await response.text();
  if (icon) {
    icon.stage = "response_validation";
    if (!text.trim()) icon.responseCategory = "empty";
    else if (looksLikeHtml(text)) icon.responseCategory = "html";
    else {
      try {
        const parsed: unknown = JSON.parse(text);
        icon.responseCategory = "json";
        if (response.status() >= 400) icon.httpErrorCategory = classifyIconHttpError(parsed);
      }
      catch { icon.responseCategory = "malformed_json"; }
    }
  }
  if (upload) upload.stage = "response_validation";

  if (!response.ok()) {
    throw new Error(`Praktika helper request failed ${response.status()}: ${text}`);
  }

  return parsePraktikaResponse(text, response.status());
}

async function runMultipartStorageRequest(context: BrowserContext, request: any, beforeRequest?: () => Promise<void>, upload?: UploadDiagnostic) {
  const referer =
    request.referer || `${PRAKTIKA_BASE_URL}/v2/patient-directory/patient-search`;

  const fields = request.body?.fields || {};
  const fileSpec = request.body?.file;

  if (!fileSpec?.bucket || !fileSpec?.path || !fileSpec?.fieldName || !fileSpec?.fileName) {
    throw new Error("Multipart helper job is missing storage file details.");
  }

  const { data: fileData, error: downloadError } = await supabase.storage
    .from(fileSpec.bucket)
    .download(fileSpec.path);

  if (downloadError || !fileData) {
    throw new Error(
      `Could not download helper upload file: ${downloadError?.message || "No file returned."}`,
    );
  }

  const arrayBuffer = await fileData.arrayBuffer();
  const fileBuffer = Buffer.from(arrayBuffer);

  const multipart: Record<
    string,
    string | number | boolean | { name: string; mimeType: string; buffer: Buffer }
  > = {};

  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined && value !== null) {
      multipart[key] = String(value);
    }
  }

  multipart[fileSpec.fieldName] = {
    name: fileSpec.fileName,
    mimeType: fileSpec.contentType || "application/octet-stream",
    buffer: fileBuffer,
  };

  if (upload) upload.stage = "pre_dispatch";
  await beforeRequest?.();
  const requestUrl = `${PRAKTIKA_BASE_URL}${request.path}`;
  const requestOptions = {
      headers: {
        Accept: "application/json, text/plain, */*",
        Origin: PRAKTIKA_BASE_URL,
        Referer: referer,
        "X-Requested-With": "XMLHttpRequest",
      },
      multipart,
      timeout: 120_000,
      maxRedirects: 0, // Never replay an external action through a redirect.
  };
  // Diagnostic boundary only; the existing externalStarted replay guard is unchanged.
  if (upload) { upload.stage = "request_invoked"; upload.requestInvoked = true; }
  const response = await context.request.post(requestUrl, requestOptions);

  if (upload) { upload.stage = "response_read"; upload.httpStatus = response.status(); }
  if (upload && !response.ok()) {
    try { Object.assign(upload, praktikaUploadResponseDiagnostic(response.status(), response.headers(), response.url(), requestUrl)); }
    catch { /* Diagnostics must not change upload handling. */ }
  }
  const text = await response.text();
  if (upload) upload.stage = "response_validation";

  if (!response.ok()) {
    throw new Error(`Praktika helper upload failed ${response.status()}: ${text.slice(0, 1000)}`);
  }

  const parsed = parsePraktikaResponse(text, response.status());
  if (request.reportDraftId && !isConfirmedPraktikaUpload(parsed)) {
    throw new Error("Praktika report upload result could not be confirmed; reconciliation required.");
  }

  await supabase.storage.from(fileSpec.bucket).remove([fileSpec.path]).catch(() => null);

  return parsed;
}

async function runPraktikaRequest(context: BrowserContext, request: any, beforeRequest?: () => Promise<void>, upload?: UploadDiagnostic, icon?: IconDiagnostic) {
  if (request.contentType === "multipart_storage") {
    return await runMultipartStorageRequest(context, request, beforeRequest, upload);
  }

  return await runJsonOrFormRequest(context, request, beforeRequest, upload, icon);
}

function isoDateOnly(value: unknown) {
  const text = clean(value);
  if (!text) return "";

  const isoMatch = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;

  const auMatch = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (auMatch) {
    return `${auMatch[3]}-${auMatch[2].padStart(2, "0")}-${auMatch[1].padStart(2, "0")}`;
  }

  return "";
}

function formatBrisbaneDateIso(date: Date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Australia/Brisbane",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);

  const map = Object.fromEntries(
    parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]),
  );

  return `${map.year}-${map.month}-${map.day}`;
}

function asBrisbaneDateIso(value: unknown) {
  const text = clean(value);
  if (!text) return "";

  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;

  const directIso = text.match(/^(\d{4})-(\d{2})-(\d{2})[T\s].*$/);
  if (directIso) {
    return formatBrisbaneDateIso(new Date(text));
  }

  const isoDate = isoDateOnly(text);
  if (isoDate) return isoDate;

  const auDate = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (auDate) {
    return `${auDate[3]}-${auDate[2].padStart(2, "0")}-${auDate[1].padStart(2, "0")}`;
  }

  const parsed = new Date(text);
  if (!Number.isNaN(parsed.getTime())) {
    return formatBrisbaneDateIso(parsed);
  }

  return "";
}

function addCalendarDays(dateIso: string, days: number) {
  const [year, month, day] = dateIso.split("-").map(Number);
  const utcDate = new Date(Date.UTC(year, month - 1, day));
  utcDate.setUTCDate(utcDate.getUTCDate() + days);

  return `${utcDate.getUTCFullYear()}-${String(utcDate.getUTCMonth() + 1).padStart(2, "0")}-${String(
    utcDate.getUTCDate(),
  ).padStart(2, "0")}`;
}

function dateDifferenceDays(dateA: string, dateB: string) {
  const left = new Date(`${dateA}T00:00:00Z`);
  const right = new Date(`${dateB}T00:00:00Z`);
  return Math.round((left.getTime() - right.getTime()) / 86_400_000);
}

function getDateWindowCandidates(value: unknown) {
  const target = asBrisbaneDateIso(value);
  if (!target) return [];

  return [0, -1, 1].map((offset) => addCalendarDays(target, offset));
}

function auDateFromIso(value: string) {
  const iso = isoDateOnly(value);
  const [year, month, day] = iso.split("-");
  if (!year || !month || !day) return "";
  return `${day}/${month}/${year}`;
}

function auDateShortFromIso(value: string) {
  const iso = isoDateOnly(value);
  const [year, month, day] = iso.split("-");
  if (!year || !month || !day) return "";
  return `${day}/${month}/${year.slice(-2)}`;
}

function extractPatientReferrals(parsed: any): PraktikaReferral[] {
  const found: PraktikaReferral[] = [];

  function walk(value: any) {
    if (!value) return;

    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }

    if (typeof value !== "object") return;

    if (Array.isArray(value.patient_referrals)) {
      found.push(...value.patient_referrals);
    }

    for (const nested of Object.values(value)) {
      if (nested && typeof nested === "object") walk(nested);
    }
  }

  walk(parsed);

  const unique = new Map<string, PraktikaReferral>();

  for (const referral of found) {
    const key = clean(referral.id) || JSON.stringify(referral).slice(0, 300);
    if (!unique.has(key)) unique.set(key, referral);
  }

  return Array.from(unique.values());
}

function getReferralSortDate(referral: PraktikaReferral) {
  return new Date(
    clean(referral.createdDate) || clean(referral.date) || "1900-01-01",
  ).getTime();
}

function chooseBestReferralForAppointment(
  referrals: PraktikaReferral[],
  appointmentDate: string,
) {
  const targetDate = isoDateOnly(appointmentDate);
  const targetTime = targetDate
    ? new Date(`${targetDate}T23:59:59+10:00`).getTime()
    : 0;

  const scored = referrals
    .filter((referral) => formatProviderName(referral))
    .map((referral) => {
      const referralTime = getReferralSortDate(referral);
      const referralDate = isoDateOnly(referral.createdDate || referral.date);

      let score = 0;

      // Prefer referrals that existed on or before the appointment date.
      // This avoids a newer referral for the same provider at a different practice
      // being used for an older appointment.
      if (targetTime && referralTime && referralTime <= targetTime) score += 300;
      if (targetTime && referralTime && referralTime > targetTime) score -= 250;

      if (targetDate && referralDate === targetDate) score += 150;

      // Prefer referrals with strong Praktika identifiers.
      if (clean(referral.party?.id)) score += 120;
      if (clean(referral.party?.clinicId)) score += 120;
      if (clean(referral.party?.provider?.providerNumber)) score += 100;
      if (clean(referral.party?.provider?.id)) score += 80;
      if (clean(referral.providerId)) score += 60;

      // Recent valid referrals still matter, but should not override the above.
      if (referralTime > 0) score += Math.min(referralTime / 100_000_000_000, 20);

      return { referral, score };
    })
    .sort((a, b) => b.score - a.score);

  return scored[0]?.referral || null;
}

function formatProviderName(referral: PraktikaReferral) {
  const provider = referral.party?.provider;

  return [provider?.title, provider?.firstName, provider?.lastName]
    .map(clean)
    .filter(Boolean)
    .join(" ");
}

function isOwnPracticeText(value: unknown) {
  const text = clean(value).toLowerCase();

  return (
    text.includes("focus dental specialists") ||
    text.includes("focus dental")
  );
}

function isOwnPracticeReferrer(referrer: ReportReferrer) {
  return isOwnPracticeText(
    [
      referrer.name,
      referrer.practice_name,
      referrer.address,
      JSON.stringify(referrer.raw_json || {}),
    ]
      .map(clean)
      .join(" "),
  );
}

function rawJsonContainsExactValue(value: unknown, target: string): boolean {
  const cleanTarget = clean(target);
  if (!cleanTarget) return false;

  if (value === null || typeof value === "undefined") return false;

  if (typeof value === "string" || typeof value === "number") {
    return clean(value) === cleanTarget;
  }

  if (Array.isArray(value)) {
    return value.some((item) => rawJsonContainsExactValue(item, cleanTarget));
  }

  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((nested) =>
      rawJsonContainsExactValue(nested, cleanTarget),
    );
  }

  return false;
}

function rawJsonContainsNormalisedValue(value: unknown, target: string): boolean {
  const cleanTarget = normaliseKey(target);
  if (!cleanTarget) return false;

  if (value === null || typeof value === "undefined") return false;

  if (typeof value === "string" || typeof value === "number") {
    return normaliseKey(value) === cleanTarget;
  }

  if (Array.isArray(value)) {
    return value.some((item) =>
      rawJsonContainsNormalisedValue(item, cleanTarget),
    );
  }

  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((nested) =>
      rawJsonContainsNormalisedValue(nested, cleanTarget),
    );
  }

  return false;
}

function formatReferrerAddress(referrer: ReportReferrer | null) {
  if (!referrer) return "";

  const practiceName = clean(referrer.practice_name);
  const address = clean(referrer.address);

  if (!practiceName) return address;
  if (!address) return practiceName;

  const firstLine = address.split(/\n+/)[0]?.trim().toLowerCase();

  if (firstLine === practiceName.toLowerCase()) return address;

  return [practiceName, address].filter(Boolean).join("\n");
}

const REFERRER_SELECT =
  "id, name, address, praktika_referrer_id, practice_name, phone, email, is_active, raw_json, praktika_referrer_key";

async function addReferrerCandidates(
  map: Map<string, ReportReferrer>,
  data: ReportReferrer[] | null,
) {
  for (const referrer of data || []) {
    if (!referrer.id) continue;
    map.set(referrer.id, referrer);
  }
}

async function findReportReferrerForReferral(referral: PraktikaReferral) {
  const provider = referral.party?.provider;
  const providerName = formatProviderName(referral);
  const providerNameNoTitle = providerName.replace(/^Dr\.?\s+/i, "").trim();

  const providerNumber = clean(provider?.providerNumber);
  const providerId = clean(provider?.id);
  const referralProviderId = clean(referral.providerId);
  const partyId = clean(referral.party?.id);
  const clinicId = clean(referral.party?.clinicId);

  const firstName = clean(provider?.firstName);
  const lastName = clean(provider?.lastName);

  const candidateMap = new Map<string, ReportReferrer>();

  async function safeLookup(queryBuilder: any) {
    const { data, error } = await queryBuilder;
    if (!error) await addReferrerCandidates(candidateMap, data as ReportReferrer[] | null);
  }

  const possibleExactIds = [
    partyId,
    providerId,
    referralProviderId,
    clinicId,
    providerNumber,
  ].filter(Boolean);

  if (possibleExactIds.length > 0) {
    await safeLookup(
      supabase
        .from("report_referrers")
        .select(REFERRER_SELECT)
        .eq("is_active", true)
        .in("praktika_referrer_id", possibleExactIds)
        .limit(80),
    );

    await safeLookup(
      supabase
        .from("report_referrers")
        .select(REFERRER_SELECT)
        .eq("is_active", true)
        .in("praktika_referrer_key", possibleExactIds)
        .limit(80),
    );
  }

  if (providerNumber) {
    await safeLookup(
      supabase
        .from("report_referrers")
        .select(REFERRER_SELECT)
        .eq("is_active", true)
        .ilike("praktika_referrer_key", `%${providerNumber}%`)
        .limit(80),
    );
  }

  function referrerHasExactId(referrer: ReportReferrer, value: string) {
    if (!value) return false;

    return (
      clean(referrer.praktika_referrer_id) === value ||
      clean(referrer.praktika_referrer_key) === value ||
      clean(referrer.praktika_referrer_key).split(/[^0-9a-zA-Z]+/).includes(value) ||
      rawJsonContainsExactValue(referrer.raw_json || {}, value)
    );
  }

  function bestUsableReferrer(referrers: ReportReferrer[]) {
    return referrers
      .filter((referrer) => !isOwnPracticeReferrer(referrer))
      .map((referrer) => {
        let score = 0;
        if (clean(referrer.practice_name)) score += 30;
        if (clean(referrer.address)) score += 50;
        if (providerNumber && referrerHasExactId(referrer, providerNumber)) score += 40;
        if (clinicId && referrerHasExactId(referrer, clinicId)) score += 30;
        return { referrer, score };
      })
      .sort((a, b) => b.score - a.score)[0]?.referrer || null;
  }

  const currentCandidates = () => Array.from(candidateMap.values());

  // Strongest rule: if Praktika gives a party ID, use that exact party row.
  // This prevents "Dr Jane Smith at Practice B" being replaced by another
  // "Dr Jane Smith" row from Practice A/C.
  if (partyId) {
    const exactPartyMatch = bestUsableReferrer(
      currentCandidates().filter((referrer) => referrerHasExactId(referrer, partyId)),
    );

    if (exactPartyMatch) return exactPartyMatch;
  }

  // Next strongest: same clinic plus same provider/provider number.
  if (clinicId && (providerNumber || providerId || referralProviderId)) {
    const exactClinicProviderMatch = bestUsableReferrer(
      currentCandidates().filter((referrer) => {
        const clinicMatches = referrerHasExactId(referrer, clinicId);
        const providerMatches = [providerNumber, providerId, referralProviderId]
          .filter(Boolean)
          .some((value) => referrerHasExactId(referrer, value));

        return clinicMatches && providerMatches;
      }),
    );

    if (exactClinicProviderMatch) return exactClinicProviderMatch;
  }

  // Provider number is usually safer than name, but it may still appear across
  // multiple practice rows. Only return early if it gives a clear usable match.
  if (providerNumber) {
    const providerNumberMatches = currentCandidates().filter((referrer) =>
      referrerHasExactId(referrer, providerNumber),
    );

    if (providerNumberMatches.length === 1) {
      const onlyMatch = bestUsableReferrer(providerNumberMatches);
      if (onlyMatch) return onlyMatch;
    }
  }

  // Name searches are deliberately performed only after exact ID attempts.
  // They are useful as fallback, but should not override party/clinic identity.
  if (providerNameNoTitle) {
    await safeLookup(
      supabase
        .from("report_referrers")
        .select(REFERRER_SELECT)
        .eq("is_active", true)
        .ilike("name", `%${providerNameNoTitle}%`)
        .limit(80),
    );
  }

  if (lastName) {
    await safeLookup(
      supabase
        .from("report_referrers")
        .select(REFERRER_SELECT)
        .eq("is_active", true)
        .ilike("name", `%${lastName}%`)
        .limit(100),
    );
  }

  if (firstName) {
    await safeLookup(
      supabase
        .from("report_referrers")
        .select(REFERRER_SELECT)
        .eq("is_active", true)
        .ilike("name", `%${firstName}%`)
        .limit(100),
    );
  }

  const targetName = normaliseName(providerName);
  const targetNameNoTitle = normaliseName(providerNameNoTitle);

  const scored = Array.from(candidateMap.values())
    .map((referrer) => {
      const referrerName = normaliseName(referrer.name);
      const rawJson = referrer.raw_json || {};
      const praktikaReferrerId = clean(referrer.praktika_referrer_id);
      const praktikaReferrerKey = clean(referrer.praktika_referrer_key);

      let score = 0;

      const hasExplicitDifferentPraktikaId =
        Boolean(praktikaReferrerId) &&
        ![partyId, providerId, referralProviderId, clinicId, providerNumber]
          .filter(Boolean)
          .includes(praktikaReferrerId);

      if (partyId && referrerHasExactId(referrer, partyId)) score += 1000;
      if (clinicId && referrerHasExactId(referrer, clinicId)) score += 500;
      if (providerNumber && referrerHasExactId(referrer, providerNumber)) score += 420;
      if (providerId && referrerHasExactId(referrer, providerId)) score += 320;
      if (referralProviderId && referrerHasExactId(referrer, referralProviderId)) score += 300;

      if (partyId && praktikaReferrerId === partyId) score += 300;
      if (providerId && praktikaReferrerId === providerId) score += 180;
      if (referralProviderId && praktikaReferrerId === referralProviderId) score += 160;
      if (clinicId && praktikaReferrerId === clinicId) score += 140;
      if (providerNumber && praktikaReferrerId === providerNumber) score += 250;

      for (const value of [partyId, providerId, referralProviderId, clinicId, providerNumber]) {
        if (!value) continue;
        if (praktikaReferrerKey && praktikaReferrerKey.includes(value)) score += 120;
      }

      if (providerNumber && rawJsonContainsExactValue(rawJson, providerNumber)) score += 220;
      if (clinicId && rawJsonContainsExactValue(rawJson, clinicId)) score += 180;
      if (partyId && rawJsonContainsExactValue(rawJson, partyId)) score += 240;
      if (providerId && rawJsonContainsExactValue(rawJson, providerId)) score += 140;

      if (targetName && (referrerName === targetName || referrerName === targetNameNoTitle)) {
        score += 120;
      }

      if (targetNameNoTitle && referrerName.includes(targetNameNoTitle)) score += 80;
      if (targetNameNoTitle && targetNameNoTitle.includes(referrerName)) score += 50;
      if (firstName && referrerName.includes(firstName.toLowerCase())) score += 20;
      if (lastName && referrerName.includes(lastName.toLowerCase())) score += 35;

      if (providerNameNoTitle && rawJsonContainsNormalisedValue(rawJson, providerNameNoTitle)) {
        score += 70;
      }

      if (clean(referrer.practice_name)) score += 25;
      if (clean(referrer.address)) score += 35;

      if (isOwnPracticeReferrer(referrer)) score -= 1000;
      if (!clean(referrer.practice_name) && !clean(referrer.address)) score -= 40;

      // If the row has a known Praktika ID that is different from the referral's
      // identifiers, do not let name matching alone win easily.
      if (hasExplicitDifferentPraktikaId && targetName && referrerName === targetNameNoTitle) {
        score -= 260;
      }

      return { referrer, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score);

  return scored[0]?.referrer || null;
}

function extractClinicalNotes(parsed: any): ClinicalNote[] {
  const found: ClinicalNote[] = [];

  function walk(value: any) {
    if (!value) return;

    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }

    if (typeof value !== "object") return;

    if (Array.isArray(value.patient_clinicalnotes)) {
      found.push(...value.patient_clinicalnotes);
    }

    for (const nested of Object.values(value)) {
      if (nested && typeof nested === "object") walk(nested);
    }
  }

  walk(parsed);

  const unique = new Map<string, ClinicalNote>();

  for (const note of found) {
    const key = clean(note.id) || JSON.stringify(note).slice(0, 300);
    if (!unique.has(key)) unique.set(key, note);
  }

  return Array.from(unique.values());
}

function getClinicalNoteText(note: ClinicalNote) {
  const direct =
    clean(note.text) ||
    clean(note.notes) ||
    clean(note.note) ||
    clean(note.body) ||
    clean(note.content) ||
    clean(note.value);

  if (direct) return direct;

  const possibleTextKeys = [
    "vchText",
    "vchNote",
    "vchNotes",
    "clinicalNote",
    "clinical_notes",
    "clinicalNotes",
    "noteText",
    "note_text",
    "description",
  ];

  for (const key of possibleTextKeys) {
    const value = clean(note[key]);
    if (value) return value;
  }

  return "";
}

function noteMatchesDate(note: ClinicalNote, appointmentDate: string) {
  const targetDate = isoDateOnly(appointmentDate);
  if (!targetDate) return false;

  const possibleDates = [
    note.date,
    note.dateCreated,
    note.createdDate,
    note.created,
  ]
    .map(isoDateOnly)
    .filter(Boolean);

  if (possibleDates.includes(targetDate)) return true;

  const text = getClinicalNoteText(note).toLowerCase();
  const auLong = auDateFromIso(targetDate).toLowerCase();
  const auShort = auDateShortFromIso(targetDate).toLowerCase();

  return Boolean(
    text.includes(`appointment of ${auLong}`) ||
      text.includes(`appointment of ${auShort}`) ||
      text.includes(auLong) ||
      text.includes(auShort),
  );
}

function getClinicalNoteAppointmentIdCandidates(note: ClinicalNote) {
  const values = [
    note.appointmentid,
    note.appointmentId,
    note.appointment_id,
    note.iAppointmentId,
    note.appointmentID,
    note.iAppointmentID,
  ];

  return Array.from(
    new Set(
      values
        .map((value) => clean(value))
        .filter(Boolean),
    ),
  );
}

function noteMatchesAppointment(note: ClinicalNote, appointmentId: string) {
  if (!appointmentId) return false;
  return getClinicalNoteAppointmentIdCandidates(note).includes(appointmentId);
}

function getClinicalNoteDateCandidates(note: ClinicalNote) {
  const values = [note.date, note.dateCreated, note.createdDate, note.created];

  return Array.from(
    new Set(
      values
        // Praktika note dates are already Brisbane local time (no zone), so
        // they must not be converted again on a UTC server.
        .map((value) => brisbaneAppointmentDate(value) || asBrisbaneDateIso(value))
        .filter(Boolean),
    ),
  );
}

function getClinicalNoteMatchStrategy(
  note: ClinicalNote,
  appointmentId: string,
  appointmentDate: string,
): "appointment_id" | "appointment_date" | "appointment_date_minus_1" | "appointment_date_plus_1" | "none" {
  const appointmentIdMatch = noteMatchesAppointment(note, appointmentId);
  if (appointmentIdMatch) return "appointment_id";

  const targetDate = asBrisbaneDateIso(appointmentDate);
  if (!targetDate) return "none";

  const dateCandidates = getClinicalNoteDateCandidates(note);
  if (dateCandidates.includes(targetDate)) return "appointment_date";

  const minusOne = addCalendarDays(targetDate, -1);
  if (dateCandidates.includes(minusOne)) return "appointment_date_minus_1";

  const plusOne = addCalendarDays(targetDate, 1);
  if (dateCandidates.includes(plusOne)) return "appointment_date_plus_1";

  return "none";
}

function looksLikeAppointmentOnlyText(value: unknown) {
  const text = clean(value).toLowerCase();
  if (!text) return true;

  const hasAppointmentMarker =
    text.includes("appointment notes:") ||
    text.includes("treatment type:") ||
    text.includes("treatment label:") ||
    text.includes("has surgeon approved suitability") ||
    text.includes("949 code added") ||
    text.includes("fasting 6 hours prior");

  const hasClinicalMarker =
    /\b(la:|lignocaine|irrigated|closed|suture|ha,|poig|extraction completed|flap|socket|curett|debrid|implant|graft|probe|bpe|bleeding|calculus|plaque|periodontal|reviewed|consented|anaesthetic|sutured|denture|restoration|filling|exam|history|assessment|diagnosis|plan|treatment|medication|allergy|prophylaxis|pain|swelling|infection|occlusal|bop|gum|gingival|oral|tooth|teeth|crown|bridge|root|canal|reline|smile|planned)\b/i.test(
      text,
    );

  return hasAppointmentMarker && !hasClinicalMarker;
}

function cleanClinicalNoteText(value: unknown) {
  const text = clean(value);
  if (!text || looksLikeAppointmentOnlyText(text)) return "";
  return text;
}

async function hydrateReportLetterQueueItem(context: BrowserContext, job: any) {
  const request = asObject(job.request);
  const queueId = clean(request.queueId);
  const patientId = clean(request.patientId);
  const practiceId = clean(request.practiceId) || "1181";
  const appointmentId = clean(request.appointmentId);
  const appointmentDate = clean(request.appointmentDate);

  if (!queueId) throw new Error("Hydration job is missing queueId.");
  if (!patientId) throw new Error("Hydration job is missing patientId.");

  const { data: existing, error: existingError } = await supabase
    .from("report_letter_queue")
    .select("*")
    .eq("id", queueId)
    .single();

  if (existingError || !existing) {
    throw new Error(existingError?.message || "Queue item not found for hydration.");
  }

  const rawJson = asObject(existing.raw_json);

  let latestReferralPayload: Record<string, unknown> | null =
    asObject(rawJson.latest_referral || rawJson.latestReferral);

  if (!clean(existing.referrer_name) || !clean(existing.referrer_address) || !Object.keys(latestReferralPayload).length) {
    const referralParsed = await runPraktikaRequest(context, {
      method: "POST",
      path: "/php/forms/db_getFormData.php",
      contentType: "json",
      referer: "https://praktika.praktika.net.au/v2/patient-directory/patient-search",
      body: [
        {
          parameters: [
            {
              practice_id: Number(practiceId),
              patient_id: Number(patientId),
            },
          ],
          fields: [
            "patient_id",
            "patient_title",
            "patient_firstname",
            "patient_lastname",
            "patient_fullname",
            "patient_preferredname",
            "patient_shortname",
            "patient_gender",
            "patient_dob",
            "patient_birthdate",
            "patient_preferredproviderid",
            "patient_referrals",
          ],
        },
      ],
    });

    const referrals = extractPatientReferrals(referralParsed);
    const latestReferral = chooseBestReferralForAppointment(
      referrals,
      appointmentDate,
    );

    if (latestReferral) {
      const provider = latestReferral.party?.provider;
      const matchedReferrer = await findReportReferrerForReferral(latestReferral);
      const referrerAddress = matchedReferrer ? formatReferrerAddress(matchedReferrer) : "";

      latestReferralPayload = {
        referralId: latestReferral.id || "",
        referralDate: latestReferral.date || "",
        createdDate: latestReferral.createdDate || "",
        referrerName: formatProviderName(latestReferral),
        referrerAddress,
        providerId: provider?.id || null,
        providerNumber: provider?.providerNumber || "",
        clinicId: latestReferral.party?.clinicId || null,
        partyId: latestReferral.party?.id || null,
        referralProviderId: latestReferral.providerId || null,
        reason: latestReferral.reason || "",
      };
    }
  }

  let clinicalNotesText = cleanClinicalNoteText(rawJson.cached_clinical_notes);
  let matchStrategy: "appointment_id" | "appointment_date" | "appointment_date_minus_1" | "appointment_date_plus_1" | "none" = "none";
  let notesReturned = 0;
  let notesAfterDeletedFilter = 0;
  let appointmentMatches = 0;
  let sameDayMatches = 0;
  let minusOneDayMatches = 0;
  let plusOneDayMatches = 0;
  let clinicalCandidates = 0;
  let selectedNoteDates: string[] = [];

  if (!clinicalNotesText) {
    const notesParsed = await runPraktikaRequest(context, {
      method: "POST",
      path: "/php/forms/db_getFormData.php",
      contentType: "json",
      referer: "https://praktika.praktika.net.au/v2/patient-directory/patient-search",
      body: [
        {
          parameters: [
            {
              practice_id: Number(practiceId),
              patient_id: Number(patientId),
            },
          ],
          fields: ["patient_clinicalnotes"],
        },
      ],
    });

    const notes = extractClinicalNotes(notesParsed);
    notesReturned = notes.length;
    const activeNotes = notes.filter((note) => !note.deleted);
    notesAfterDeletedFilter = activeNotes.length;

    appointmentMatches = activeNotes.filter((note) => noteMatchesAppointment(note, appointmentId)).length;
    sameDayMatches = activeNotes.filter((note) => getClinicalNoteMatchStrategy(note, appointmentId, appointmentDate) === "appointment_date").length;
    minusOneDayMatches = activeNotes.filter((note) => getClinicalNoteMatchStrategy(note, appointmentId, appointmentDate) === "appointment_date_minus_1").length;
    plusOneDayMatches = activeNotes.filter((note) => getClinicalNoteMatchStrategy(note, appointmentId, appointmentDate) === "appointment_date_plus_1").length;

    const matchingNotes = activeNotes.filter((note) => {
      const strategy = getClinicalNoteMatchStrategy(note, appointmentId, appointmentDate);
      return strategy !== "none";
    });

    clinicalCandidates = matchingNotes.length;

    const selectedNotes = matchingNotes
      .map((note) => ({
        note,
        text: getClinicalNoteText(note),
        strategy: getClinicalNoteMatchStrategy(note, appointmentId, appointmentDate),
      }))
      .filter(({ text, strategy }) => {
        const cleaned = cleanClinicalNoteText(text);
        return Boolean(cleaned) && strategy !== "none";
      })
      .filter(({ text }) => !looksLikeAppointmentOnlyText(text));

    if (selectedNotes.length > 0) {
      const best = selectedNotes.sort((a, b) => {
        const priority: Record<string, number> = {
          appointment_id: 0,
          appointment_date: 1,
          appointment_date_minus_1: 2,
          appointment_date_plus_1: 3,
          none: 99,
        };

        return (priority[a.strategy] ?? 99) - (priority[b.strategy] ?? 99);
      })[0];

      if (best) {
        matchStrategy = best.strategy;
        selectedNoteDates = selectedNotes
          .map(({ note }) => getClinicalNoteDateCandidates(note))
          .flat()
          .filter(Boolean)
          .slice(0, 10);
        clinicalNotesText = selectedNotes
          .map(({ text }) => cleanClinicalNoteText(text))
          .filter(Boolean)
          .join("\n\n---\n\n")
          .trim();
      }
    }
  }

  const nextRawJson = {
    ...rawJson,
    hydrated_by_helper_at: nowIso(),
    clinical_notes_hydration_checked_at: nowIso(),
    clinical_notes_hydration_result: clinicalNotesText ? "found" : "none_found",
    ...(latestReferralPayload && Object.keys(latestReferralPayload).length
      ? {
          latest_referral: latestReferralPayload,
          referral_autofill_at: nowIso(),
        }
      : {}),
    ...(clinicalNotesText
      ? {
          cached_clinical_notes: clinicalNotesText,
          cached_clinical_notes_source: "praktika_helper_precache",
          cached_clinical_notes_at: nowIso(),
        }
      : {}),
  };

  const updatePayload: Record<string, unknown> = {
    raw_json: nextRawJson,
    updated_at: nowIso(),
  };

  if (latestReferralPayload && Object.keys(latestReferralPayload).length) {
    const referralName = clean(latestReferralPayload.referrerName);
    const referralAddress = clean(latestReferralPayload.referrerAddress);

    if (referralName) updatePayload.referrer_name = referralName;
    if (referralAddress) updatePayload.referrer_address = referralAddress;
  }

  const { data: updated, error: updateError } = await supabase
    .from("report_letter_queue")
    .update(updatePayload)
    .eq("id", queueId)
    .select("id, referrer_name, referrer_address, source_clinical_notes, raw_json")
    .single();

  if (updateError) throw new Error(updateError.message);

  const persistedClinicalNotes = clean(asObject(updated?.raw_json).cached_clinical_notes);
  const clinicalNotesFilled = Boolean(persistedClinicalNotes);

  return {
    success: true,
    queueId,
    patientId,
    referrerFilled: Boolean(clean(updated?.referrer_name)),
    referrerAddressFilled: Boolean(clean(updated?.referrer_address)),
    clinicalNotesFilled,
    notesReturned,
    notesAfterDeletedFilter,
    appointmentMatches,
    sameDayMatches,
    minusOneDayMatches,
    plusOneDayMatches,
    clinicalCandidates,
    selectedNotes: selectedNoteDates.length,
    selectedNoteDates,
    dateOffsets: selectedNoteDates.map((date) => {
      const target = asBrisbaneDateIso(appointmentDate);
      return target ? dateDifferenceDays(date, target) : 0;
    }),
    matchStrategy,
  };
}

export type PraktikaJobResult =
  | { outcome: "none" }
  | { outcome: "completed"; jobId: string }
  | { outcome: "failed"; jobId: string }
  | { outcome: "needs_reconnect"; jobId: string };

export async function processOnePraktikaHelperJob(
  context: BrowserContext,
  appUserId: string | null | undefined,
  ownership: PraktikaJobOwnership,
): Promise<PraktikaJobResult> {
  await ownership.assertOwned();
  if (ownership.isShuttingDown?.()) return { outcome: "none" };
  if (ownership.isBrowserReady && !await ownership.isBrowserReady()) return { outcome: "none" };
  const job = await claimNextJob(appUserId || null, ownership);

  if (!job) return { outcome: "none" };

  console.log(
    `Processing Praktika helper job ${job.id}: ${job.job_type}${
      job.app_user_id ? ` for app user ${job.app_user_id}` : ""
    }`,
  );

  const upload: UploadDiagnostic | undefined = job.job_type === "upload_report_to_praktika"
    ? { jobId: job.id, stage: "preparation", requestInvoked: false } : undefined;
  const icon: IconDiagnostic | undefined = job.job_type === "update_praktika_letter_icons"
    ? { stage: "pre_dispatch", requestInvoked: false, responseCategory: "not_received" } : undefined;
  let reportUploadStarted = false;
  let externalStarted = false;
  let readStage: "transport_failure" | "invalid_structure" | "result_persistence_failure" = "transport_failure";
  let readHttpStatus: number | undefined;
  const readOnly = allowedPraktikaRead(job.job_type, job.request);
  const retrieval = readOnly || verifiedReadOperation(job.job_type, job.request) || job.job_type === "hydrate_report_letter_queue_item";
  const iconWrite = job.job_type === "update_praktika_letter_icons";
  // A copy, so the session-based request_id never reaches the stored job.request.
  const sendRequest = iconWrite ? { ...job.request } : job.request;
  let iconSessionId: string | null = null;
  try {
    await ownership.assertOwned();
    if (ownership.isShuttingDown?.()) throw new PraktikaOwnershipLost();
    const beforeRequest = async () => {
      if (upload) upload.stage = "pre_dispatch";

      if (ownership.isBrowserReady && !await ownership.isBrowserReady()) {
        throw new PraktikaHelperUnavailable();
      }

      if (!await jobEligible(appUserId, job, ownership)) {
        throw new PraktikaHelperUnavailable();
      }

      await ownership.assertOwned();

      if (ownership.isShuttingDown?.()) {
        throw new PraktikaOwnershipLost();
      }

      // Keep read-only/retrieval work on the lightweight connected-browser path.
      // Genuine Praktika writes must establish positive authentication before
      // externalStarted/requestInvoked can become true.
      if (!retrieval && ownership.ensureWriteAuthenticated) {
        await ownership.ensureWriteAuthenticated();

        // Authentication may refresh cookies/session state. Revalidate all
        // dispatch guards after it completes and before starting the write.
        if (ownership.isBrowserReady && !await ownership.isBrowserReady()) {
          throw new PraktikaHelperUnavailable();
        }

        if (!await jobEligible(appUserId, job, ownership)) {
          throw new PraktikaHelperUnavailable();
        }

        await ownership.assertOwned();

        if (ownership.isShuttingDown?.()) {
          throw new PraktikaOwnershipLost();
        }
      }

      if (iconWrite) {
        // Praktika answers HTTP 500 unless request_id is "<PHPSESSID>_<counter>", as its
        // scheduler page sends. Read the cookie after authentication, which may renew it.
        iconSessionId = praktikaSessionId(await context.cookies(PRAKTIKA_BASE_URL));
        if (!iconSessionId) throw new PraktikaHelperUnavailable();
        sendRequest.body = withPraktikaRequestId(job.request?.body, nextPraktikaRequestId(iconSessionId));
      }

      externalStarted = true;
    };
    await ownership.assertOwned();
    if (ownership.isShuttingDown?.()) throw new PraktikaOwnershipLost();
    reportUploadStarted = job.job_type === "upload_report_to_praktika";
    let response: unknown;
    if (readOnly) {
      await beforeRequest();
      const readResponse = await context.request.post(`${PRAKTIKA_BASE_URL}${job.request.path}`, {
        headers: { Origin: PRAKTIKA_BASE_URL, Referer: `${PRAKTIKA_BASE_URL}/v2/scheduler`, "Content-Type": "application/json" },
        data: job.request.body, maxRedirects: 0, timeout: 120_000,
      });
      readHttpStatus = readResponse.status();
      const text = await readResponse.text();
      readStage = "invalid_structure";
      try {
        response = validatePraktikaRead(job.job_type, job.request, readHttpStatus, readResponse.url(), text);
      } catch (error) {
        if (job.job_type === "periodontal_chart_perio_exams" && readHttpStatus === 200 &&
          error instanceof PraktikaReadFailure && error.failureCategory === "invalid_structure") {
          try {
            const observation = perioStructureDiagnostic(job.request, text);
            if (observation) console.log("[Praktika read] perio_structure", observation);
          } catch { /* Observation must never change the original failure or retry behavior. */ }
        }
        throw error;
      }
    } else if (job.job_type === "hydrate_report_letter_queue_item") {
      await beforeRequest();
      response = await hydrateReportLetterQueueItem(context, job);
    } else {
      response = await runPraktikaRequest(context, sendRequest, beforeRequest, upload, icon);
      if (iconWrite) response = redactPraktikaSessionId(response, iconSessionId);
    }

    await ownership.assertOwned();
    if (reportUploadStarted && !isConfirmedPraktikaUpload(response)) {
      throw new Error("Praktika report upload result could not be confirmed; reconciliation required.");
    }
    readStage = "result_persistence_failure";
    if (upload) upload.stage = "result_persistence";
    if (icon) icon.stage = "result_persistence";
    await completeJob(job.id, response);
    // Observation must never change successful persistence or replay behavior.
    if (!retrieval) {
      try { ownership.observeWriteCompleted?.(job); } catch { /* diagnostic only */ }
    }
    logIconDiagnostic(icon);
    console.log(`Completed Praktika helper job ${job.id}`);
    return { outcome: "completed", jobId: job.id };
  } catch (error: any) {
    const iconDiagnostic = logIconDiagnostic(icon, error);
    // Diagnostics never participate in eligibility, ownership or replay decisions.
    const uploadFailure: (UploadDiagnostic & { failureCategory: UploadFailureCategory }) | undefined = upload ? {
      ...upload,
      failureCategory: error instanceof PraktikaOwnershipLost ? "ownership_lost"
        : error?.name === "PraktikaOwnershipUnavailable" ? "ownership_unavailable"
        : error instanceof PraktikaHelperUnavailable ? "browser_unavailable"
        : upload.stage === "result_persistence" ? "result_persistence_failure"
        : upload.stage === "response_read" ? "response_read_failure"
        : upload.httpStatus === 307 ? "http_307"
        : upload.httpStatus !== undefined && (upload.httpStatus < 200 || upload.httpStatus >= 300) ? "http_other"
        : upload.stage === "response_validation" ? "response_validation_failure"
        : /Target page, context or browser has been closed|Target closed|Request context disposed/.test(String(error?.message || "")) ? "context_closed"
        : error?.name === "TimeoutError" || error?.name === "AbortError" ? "request_timeout"
        : ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN"].includes(error?.code) ? "transport_failure"
        : upload.stage === "preparation" ? "preparation_failure"
        : "unknown_failure",
    } : undefined;
    if (uploadFailure) console.log("[Praktika upload] failure", uploadFailure);
    // A request may already have reached Praktika. Leave it for reconciliation,
    // rather than converting ownership loss into an automatic operation retry.
    if (ownership.isShuttingDown?.() || error instanceof PraktikaOwnershipLost) {
      if (readOnly && error instanceof PraktikaOwnershipLost) console.log("[Praktika read] failure", { jobType: job.job_type, attempt: job.attempts, failureCategory: "ownership_unavailable" });
      throw error;
    }
    try { await ownership.assertOwned(); } catch (ownershipError) {
      if (readOnly) console.log("[Praktika read] failure", { jobType: job.job_type, attempt: job.attempts, failureCategory: "ownership_unavailable" });
      throw ownershipError;
    }
    if (error instanceof PraktikaHelperUnavailable) {
      // No external action occurred: preserve the job and its original attempt count.
      const { error: releaseError } = await supabase.from("praktika_helper_jobs").update({
        status: "pending",
        // Authentication/liveness rejection happened before dispatch. It is not
        // an external-operation attempt, so preserve the original attempt count.
        attempts: Math.max(0, job.attempts - 1),
        available_at: new Date(Date.now() + 60_000).toISOString(),
        locked_at: null,
        locked_by: null,
        updated_at: nowIso(),
      }).eq("id", job.id).eq("status", "processing").eq("locked_by", WORKER_ID);
      if (releaseError) throw new Error("Could not preserve waiting Praktika job.");
      if(job.request?.reportDraftId) {
        const settled=await supabase.rpc('settle_workflow_resolution_execution',{p_draft_id:job.request.reportDraftId,p_job_id:job.id,p_owner:WORKER_ID,p_safe_before_execution:true});
        if(settled.error)throw new Error('Safe pre-dispatch release could not be acknowledged.');
      }
      return { outcome: "none" };
    }
    if (externalStarted && !retrieval) {
      // The server may have saved the PDF even if its response/DB acknowledgement
      // was lost. Never automatically replay this external write.
      // The diagnostic's fixed categories only: never the error text, which can hold the request.
      const iconFailure = iconDiagnostic ? praktikaIconFailure(iconDiagnostic) : undefined;
      await failJob(job, iconFailure ? praktikaIconFailureMessage(iconFailure)
        : reportUploadStarted ? "Report upload outcome is unconfirmed. Reconcile before retrying."
        : "Praktika write outcome is unconfirmed. Reconcile before retrying.", true, undefined, uploadFailure, iconFailure);
      return { outcome: "failed", jobId: job.id };
    }
    if (readOnly) {
      const diagnostic = {
        jobType: job.job_type, attempt: job.attempts,
        failureCategory: error instanceof PraktikaReadFailure ? error.failureCategory : readStage,
        ...(readHttpStatus !== undefined ? { httpStatus: readHttpStatus } : {}),
      };
      console.log("[Praktika read] failure", diagnostic);
      await failJob(job, "Praktika read is temporarily unavailable.", false, diagnostic);
      return { outcome: "failed", jobId: job.id };
    }
    const message = uploadFailure ? "Praktika report upload preparation failed." : error?.message || "Praktika helper job failed.";
    console.error(`Failed Praktika helper job ${job.id}:`, message);

    await failJob(job, message, false, undefined, uploadFailure);
    return { outcome: "failed", jobId: job.id };
  }
}
