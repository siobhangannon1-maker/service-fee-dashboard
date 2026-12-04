import { MedirefAcknowledgementError } from './manual-acknowledgement';
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import type { APIRequestContext, APIResponse, Page } from "playwright";
import { activeLocationIdFromPageData, describeRemoteReply, buildPatientDraft, buildFileMetadata, decodeRemoteResult, draftIdFromComposeUrl, encodeRemotePayload, flattenRemotePayload, makeUploadIdentity, MedirefRemoteDraftError, prepareRemoteDraft, prepareRemoteDraftWithBrowser } from "./remote-draft-adapter";

const patient = { firstName: "Fixture", lastName: "Patient", dob: "1990-06-09" };
const draftId = "fixturecurrentdraft";
const signed = "https://storage.invalid/private.pdf?signature=PRIVATE";
const response = (value: unknown, status = 200, raw?: string): APIResponse => ({
  ok: () => status >= 200 && status < 300, status: () => status,
  headers: () => ({ "content-type": "application/json" }),
  // MediRef's current (Dec 2026) command reply: {type, data}, return value under "_".
  text: async () => raw ?? JSON.stringify({ type: "result", data: JSON.stringify(flattenRemotePayload({ _: value } as never)) }),
  dispose: async () => undefined,
}) as unknown as APIResponse;

function pageResponse(url: string, id: string, files: Array<Record<string, unknown>>): APIResponse {
  // Live persisted records expose key and basic metadata, not uploadId/progress.
  const persisted = files.map(({ key, originalName, customName, ext, type, size }) => ({key, originalName, customName, ext, type, size}));
  const raw = JSON.stringify({type:"data",nodes:[{type:"data",data:flattenRemotePayload({activeLocation:{_id:locationId,name:"Fixture Practice"}} as never)},{type:"data",data:flattenRemotePayload({draft:{s3uuid:id,files:persisted}} as never)}]});
  return {...response(null), url:()=>url, body:async()=>Buffer.from(raw)} as APIResponse;
}
const locationId = "fixturelocation01";
function rawPage(nodes: unknown[]) { return JSON.stringify({ type: "data", nodes }); }

function fixture(failure?: string) {
  const calls: Array<{ method: string; url: string; data: unknown }> = [];
  const logs: unknown[] = [];
  const reads: string[] = [];
  const request = {
    get: async (url: string) => {
      reads.push(url);
      if (failure === "noLocation") return {...response(null), url:()=>url, body:async()=>Buffer.from(rawPage([{type:"data",data:flattenRemotePayload({draft:{s3uuid:draftId,files:[]}} as never)}]))} as APIResponse;
      const saved = calls.filter(c => c.url.endsWith("saveDraft")).at(-1)?.data as {s3uuid:string;files:Array<Record<string,unknown>>} | undefined;
      return pageResponse(url, saved?.s3uuid ?? draftId, saved?.files ?? []);
    },
    post: async (url: string, options: { data: { payload: string }; maxRedirects: number }) => {
      assert.equal(options.maxRedirects, 0);
      const data = decodeRemoteResult(JSON.stringify({ result: Buffer.from(options.data.payload, "base64").toString("utf8") }));
      calls.push({ method: "POST", url, data });
      if (failure === "rawError") throw new Error(`${signed} ${patient.dob} SECRET COOKIE`);
      const params = url.endsWith("getUploadParameters");
      if (failure === "patientSave" && calls.length === 1) return response({}, 500);
      if (failure === "parameters" && params) return response({}, 200);
      if (failure === "finalSave" && !params && calls.length > 1) return response({ success: false });
      return response(params ? signed : { success: true });
    },
    put: async (url: string, options: { data: Buffer; headers: Record<string, string> }) => {
      assert.equal(options.headers["content-type"], "application/pdf");
      assert.ok(Buffer.isBuffer(options.data));
      assert.ok(options.data.length > 0);
      assert.equal(options.data.subarray(0, 5).toString(), "%PDF-");
      calls.push({ method: "PUT", url, data: null });
      return response(null, failure === "put" || (failure === "secondPut" && calls.length === 5) ? 403 : 204);
    },
  } as unknown as Pick<APIRequestContext, "post" | "put" | "get">;
  const run = (overrides = {}) => prepareRemoteDraft({ request, s3uuid: draftId, patient, attachments: [{ filename: "private-fixture.pdf", pdf: Buffer.from("%PDF-1.4\nfixture") }], log: (...args) => logs.push(args), ...overrides });
  return { calls, logs, reads, run, request };
}

test("encoding retains the captured initial flattened shape including shared defaults", () => {
  const draft = buildPatientDraft(draftId, patient);
  assert.deepEqual(flattenRemotePayload({ ...draft, patient: { ...draft.patient, dob: "" } }), [
    { s3uuid: 1, patient: 2, recipients: 6, files: 7, recipientMsg: 4 }, draftId,
    { name: 3, dob: 4, ptEmail: 4, extraPwType: 5, customPw: 4, pwHint: 4, ptMsg: 4 }, "Fixture Patient", "", "none", [], [],
  ]);
  assert.deepEqual(JSON.parse(Buffer.from(encodeRemotePayload(draft), "base64").toString()), flattenRemotePayload(draft));
  assert.equal(draft.patient.dob, "1990-06-09");
  assert.equal(draft.s3uuid, draftId);
  assert.throws(() => buildPatientDraft(draftId, { ...patient, dob: "1990-02-30" }));
  assert.throws(() => buildPatientDraft(draftId, { ...patient, dob: "09/06/1990" }));
});

test("key uses validated historical constant and a fresh 24-character suffix", async () => {
  const source = await readFile(new URL("../../app/api/mediref/test-upload2/route.ts", import.meta.url), "utf8");
  const historical = source.match(/const PRACTICE_ID\s*=\s*"([^"]+)"/)?.[1];
  const first = makeUploadIdentity(draftId); const second = makeUploadIdentity(draftId);
  // Boolean assertions avoid printing private values on a failure.
  assert.ok(first.key.split("/")[0] === historical);
  assert.equal(first.key.split("/")[1], draftId);
  assert.match(first.uploadId, /^[a-z0-9]{24}$/);
  assert.notEqual(first.uploadId, second.uploadId);
});

test("only current trusted Compose URL supplies identity; no new ID is invented", () => {
  assert.equal(draftIdFromComposeUrl(`https://www.mediref.com.au/compose/${draftId}`), draftId);
  for (const url of ["https://www.mediref.com.au/compose", "https://other.invalid/compose/draft", "https://www.mediref.com.au/login"]) assert.equal(draftIdFromComposeUrl(url), null);
});

test("remote decoder resolves success references and rejects error/malformed envelopes", () => {
  assert.deepEqual(decodeRemoteResult('{"type":"result","result":"[{\\"success\\":1},true]"}'), { success: true });
  assert.equal(decodeRemoteResult('{"type":"result","result":"-1"}'), undefined);
  for (const raw of ['{}', '<html>login</html>', '{"type":"error","result":"[true]"}', '{"result":"[{\\"success\\":1},false]"}', '{"result":"[{\\"x\\":99}]"}']) assert.throws(() => decodeRemoteResult(raw));
});

test("successful patient save, upload and final file save happen in order, with safe logs", async () => {
  const f = fixture(); const result = await f.run();
  assert.deepEqual(f.calls.map(c => c.method), ["POST", "POST", "PUT", "POST"]);
  assert.ok(f.calls[0].url.endsWith("saveDraft")); assert.ok(f.calls[1].url.endsWith("getUploadParameters"));
  assert.ok(f.calls[3].url.endsWith("saveDraft"));
  const first = f.calls[0].data as ReturnType<typeof buildPatientDraft>;
  assert.deepEqual(first.patient, buildPatientDraft(draftId, patient).patient);
  assert.deepEqual(first.files, []); assert.deepEqual(first.recipients, []);
  const last = f.calls[3].data as { files: Array<Record<string, unknown>>; s3uuid: string };
  assert.equal(last.s3uuid, draftId); assert.equal(last.files.length, 1);
  const params = f.calls[1].data as { key: string };
  assert.ok(last.files[0].key === params.key);
  assert.equal(last.files[0].status, "complete");
  assert.deepEqual(last.files[0].progress && Object.keys(last.files[0].progress), ["uploadStarted", "bytesUploaded", "bytesTotal", "percentage"]);
  assert.equal(result.sent, false); assert.equal(result.prepared, true);
  assert.equal(result.recipientMatchingSkipped, true);
  const output = JSON.stringify(f.logs);
  for (const value of [patient.firstName, patient.dob, draftId, signed, "private-fixture.pdf", params.key, params.key.split("/")[0]]) assert.ok(!output.includes(value));
  assert.equal(f.logs.length, 14);
  assert.equal(f.reads.length, 2);
  // MediRef rejects saves without the active practice location.
  assert.equal((f.calls[0].data as { expectedLocationId?: string }).expectedLocationId, locationId);
  assert.equal((f.calls[3].data as { expectedLocationId?: string }).expectedLocationId, locationId);
  assert.ok(!output.includes(locationId));
  assert.deepEqual(f.logs.find(log => (log as unknown[])[0] === "[MediRef remote] attachment_metadata_ready"), ["[MediRef remote] attachment_metadata_ready", { attachmentCount: 1, allStructurallyComplete: true }]);
});

for (const [failure, count, stage] of [["patientSave", 1, "patient_save_started"], ["parameters", 2, "upload_parameters_requested"], ["put", 3, "pdf_upload_started"], ["finalSave", 4, "attachment_save_started"], ["rawError", 1, "patient_save_started"]] as const) {
  test(`${failure} fails safely without later steps or success`, async () => {
    const f = fixture(failure);
    await assert.rejects(f.run(), (error: unknown) => error instanceof MedirefRemoteDraftError && error.stage === stage && !error.message.includes("PRIVATE") && !error.message.includes(patient.dob));
    assert.equal(f.calls.length, count); assert.ok(!JSON.stringify(f.logs).includes("draft_prepared"));
  });
}

test("missing active location fails before anything is saved", async () => {
  const f = fixture("noLocation");
  await assert.rejects(f.run(), (error: unknown) => error instanceof MedirefRemoteDraftError && error.stage === "location_lookup");
  assert.equal(f.calls.length, 0);
});

test("active location id is read only when exactly one valid id is present", () => {
  const node = (v: unknown) => ({ type: "data", data: flattenRemotePayload(v as never) });
  assert.equal(activeLocationIdFromPageData(rawPage([node({ activeLocation: { _id: "abc123" } }), null, { type: "skip" }])), "abc123");
  assert.equal(activeLocationIdFromPageData(rawPage([node({ user: { activeLocation: { _id: "abc123" } } }), node({ activeLocation: { _id: "abc123" } })])), "abc123");
  for (const raw of [rawPage([node({ draft: {} })]), rawPage([node({ activeLocation: null })]), rawPage([node({ activeLocation: { _id: "a" } }), node({ activeLocation: { _id: "b" } })]),
    rawPage([node({ activeLocation: { _id: "bad id/../" } })]), "<html>login</html>", '{"type":"redirect","location":"/login"}']) assert.equal(activeLocationIdFromPageData(raw), null);
});

test("invalid patient or PDF fails before any requests", async () => {
  const f = fixture(); await assert.rejects(f.run({ attachments: [{ filename: "fixture.pdf", pdf: Buffer.from("not-pdf") }] }));
  await assert.rejects(f.run({ patient: { ...patient, dob: "bad" } })); assert.equal(f.calls.length, 0);
  assert.deepEqual(buildFileMetadata("key", "id", "fixture.pdf", 42, 100).progress, { uploadStarted: 100, bytesUploaded: 42, bytesTotal: 42, percentage: 100 });
});

test("worker flag selects endpoint exclusively, preserves DOM rollback and never falls back after failure", async () => {
  const source = await readFile(new URL("../../scripts/refresh-mediref-session.ts", import.meta.url), "utf8");
  assert.match(source, /const USE_REMOTE_DRAFT_API = process.env.MEDIREF_USE_REMOTE_DRAFT_API\?\.toLowerCase\(\) === "true"/);
  const body = source.slice(source.indexOf("async function sendMedirefLetterWithBrowser("), source.indexOf("async function processOnePendingMedirefJob("));
  const compiled = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  for (const enabled of [true, false]) for (const fail of [true, false]) {
    const calls: string[] = [];
    const step = (name: string) => async () => { calls.push(name); return true; };
    const run = runInNewContext(`${compiled}\nsendMedirefLetterWithBrowser`, {
      USE_REMOTE_DRAFT_API: enabled, console: { log() {} }, path: { basename: () => "fixture.pdf" },
      prepareRemoteDraftWithBrowser: async () => { calls.push("remote"); if (fail) throw new Error("remote failed"); return { prepared: true }; },
      openComposePage: step("compose"), fillComposePatientDetails: step("dob"), uploadPdfsToFileInput: step("fileInput"), fillFirstVisibleTextFieldByHints: step("message"), safePageUrl: async () => "compose",
    });
    const promise = run({ waitForTimeout: async () => undefined }, { payload: { patient } }, ["fixture.pdf"]);
    if (enabled && fail) await assert.rejects(promise); else await promise;
    assert.deepEqual(calls, enabled ? ["remote"] : ["compose", "dob", "fileInput", "message"]);
  }
  const adapter = await readFile(new URL("./remote-draft-adapter.ts", import.meta.url), "utf8");
  assert.doesNotMatch(adapter, /sendCorrespondence|deleteDraft|setInputFiles|enterPatientDob|test-send|test-upload2/);
});


test("browser adapter reuses authenticated context and preserves Compose identity; missing ID or empty attachments fails safely", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "mediref-remote-test-"));
  try {
    const filename = path.join(directory, "fixture.pdf"); await writeFile(filename, "%PDF-1.4 fixture");
    let opens = 0; let posts = 0;
    const base = fixture();
    const request = { ...base.request,
      post: async (...args: Parameters<typeof base.request.post>) => { posts++; return base.request.post(...args); },
    };
    const page = {
      waitForURL: async (predicate: (url: URL) => boolean) => { assert.equal(predicate(new URL(`https://www.mediref.com.au/compose/${draftId}`)), true); },
      url: () => `https://www.mediref.com.au/compose/${draftId}`,
      context: () => ({ request }),
    } as unknown as Page;
    const open = async () => { opens++; };
    await assert.rejects(prepareRemoteDraftWithBrowser(page, patient, [], open));
    assert.equal(opens, 0); assert.equal(posts, 0);
    const result = await prepareRemoteDraftWithBrowser(page, patient, [filename], open);
    assert.equal(result.prepared, true); assert.equal(opens, 1); assert.equal(posts, 3);
    const chart = path.join(directory, "chart.pdf"); await writeFile(chart, "%PDF-1.4 chart");
    const multiple = await prepareRemoteDraftWithBrowser(page, patient, [filename, chart], open);
    assert.equal(multiple.attachmentCount, 2); assert.equal(opens, 2); assert.equal(posts, 7);
    page.waitForURL = async () => { throw new Error("PRIVATE URL timeout"); };
    await assert.rejects(prepareRemoteDraftWithBrowser(page, patient, [filename], open), (error: unknown) => error instanceof MedirefRemoteDraftError && error.stage === "compose_identity" && !error.message.includes("PRIVATE"));
    assert.equal(posts, 7);
  } finally { await rm(directory, { recursive: true, force: true }); }
});


const twoPdfs = [
  { filename: "private-report.pdf", pdf: Buffer.from("%PDF-1.4 report") },
  { filename: "private-chart.pdf", pdf: Buffer.from("%PDF-1.4 chart") },
];
test("two PDFs share the patient draft, have independent keys, and save together exactly once", async () => {
  const f = fixture(); const result = await f.run({ attachments: twoPdfs });
  assert.equal(result.attachmentCount, 2); assert.equal(result.remoteDraftSaved, true);
  assert.deepEqual(f.calls.map(call => call.method), ["POST", "POST", "PUT", "POST", "PUT", "POST"]);
  const saves = f.calls.filter(call => call.url.endsWith("saveDraft"));
  assert.equal(saves.length, 2);
  const first = saves[0].data as ReturnType<typeof buildPatientDraft>;
  const last = saves[1].data as ReturnType<typeof buildPatientDraft>;
  assert.equal(first.s3uuid, draftId); assert.equal(last.s3uuid, draftId);
  assert.deepEqual(last.patient, first.patient); assert.deepEqual(last.recipients, []);
  const files = last.files as Array<Record<string, unknown>>;
  assert.equal(files.length, 2);
  const keys = files.map(file => String(file.key));
  assert.ok(keys[0] !== keys[1]);
  assert.equal(new Set(files.map(file => file.uploadId)).size, 2);
  files.forEach((file, index) => {
    assert.match(String(file.uploadId), /^[a-z0-9]{24}$/);
    assert.equal(String(file.key).split("/")[1], draftId);
    assert.equal(file.originalName, twoPdfs[index].filename);
    assert.equal(file.size, twoPdfs[index].pdf.length);
  });
  const logs = JSON.stringify(f.logs);
  for (const secret of [patient.firstName, patient.lastName, patient.dob, signed, ...twoPdfs.map(f => f.filename), ...keys, ...files.map(file => String(file.uploadId))]) assert.ok(!logs.includes(secret));
  const uploads = f.logs.filter(log => (log as unknown[])[0] === "[MediRef remote] pdf_upload_completed") as Array<[string, { attachmentIndex: number; attachmentCount: number }]>;
  assert.deepEqual(uploads.map(([, fields]) => fields.attachmentIndex), [0, 1]);
  assert.ok(uploads.every(([, fields]) => fields.attachmentCount === 2));
});

for (const failure of ["secondPut", "finalSave"]) test(`two PDFs: ${failure} cannot report preparation or partial attachment success`, async () => {
  const f = fixture(failure);
  await assert.rejects(f.run({ attachments: twoPdfs }), (error: unknown) => error instanceof MedirefRemoteDraftError && error.stage === (failure === "secondPut" ? "pdf_upload_started" : "attachment_save_started"));
  assert.equal(f.calls.length, failure === "secondPut" ? 5 : 6);
  assert.equal(f.calls.filter(call => call.url.endsWith("saveDraft")).length, failure === "secondPut" ? 1 : 2);
  assert.ok(!JSON.stringify(f.logs).includes("draft_prepared"));
  if (failure === "secondPut") assert.deepEqual(f.logs.at(-1), ["[MediRef remote] attachment_upload_failed", { attachmentIndex: 1, attachmentCount: 2 }]);
});

test("invalid second PDF is rejected before saving patient or uploading the first", async () => {
  const f = fixture();
  await assert.rejects(f.run({ attachments: [twoPdfs[0], { filename: "bad.pdf", pdf: Buffer.from("not PDF") }] }));
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.logs.at(-1), ["[MediRef remote] attachment_upload_failed", { attachmentIndex: 1, attachmentCount: 2 }]);
});

test("periodontal completion requires saved remote files matching the staged chart name", async () => {
  const source = await readFile(new URL("../../scripts/refresh-mediref-session.ts", import.meta.url), "utf8");
  const body = source.slice(source.indexOf("async function updateDraftAfterMedirefSuccess("), source.indexOf("async function updateDraftAfterMedirefFailure("));
  const compiled = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  for (const [remoteSaved, count, storedName, expected] of [[true, 2, "chart.pdf", "completed-at"], [false, 2, "chart.pdf", null], [true, 1, "chart.pdf", null], [true, 2, "unrelated.pdf", null]] as const) {
    let attachedAt: unknown = null;
    const supabase = { rpc:async()=>({error:null}), from: () => ({ update: (values: Record<string, unknown>) => {
      let matched = true;
      const query = { eq: () => query, in: (_field: string, names: string[]) => { matched = names.includes(storedName); return query; }, then: (resolve: (value: unknown) => void) => {
        if (matched && "periodontal_chart_attached_at" in values) attachedAt = values.periodontal_chart_attached_at;
        resolve({ error: null });
      } };
      return query;
    } }) };
    const run = runInNewContext(`${compiled}\nupdateDraftAfterMedirefSuccess`, { supabase, nowIso: () => "completed-at", console: { warn() {} } });
    await run({ id: "job", payload: { draftId: "draft", attachments: [{ fileName: "report.pdf" }, { fileName: "chart.pdf" }] } }, { remoteDraftSaved: remoteSaved, attachmentCount: count });
    assert.equal(attachedAt, expected);
  }
  const route = await readFile(new URL("../../app/api/report-writing/send-via-mediref/route.ts", import.meta.url), "utf8");
  const staged = route.slice(route.indexOf("periodontalChartStaged = true"), route.indexOf("} else {", route.indexOf("periodontalChartStaged = true")));
  assert.match(staged, /attachedAt: null/);
  assert.doesNotMatch(staged, /new Date/);
  assert.match(route, /periodontalChartAttached: false/);
});

test("Retry storage download feeds the same remote adapter and complete file metadata", async () => {
  const fs = await import("node:fs/promises");
  const { buildRetryRequest } = await import("./retry");
  const source = await readFile(new URL("../../scripts/refresh-mediref-session.ts", import.meta.url), "utf8");
  const body = source.slice(source.indexOf("async function downloadStagedAttachments("), source.indexOf("function normaliseForMatching("));
  const compiled = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  for (const count of [1, 2]) for (const state of ["valid", "empty", "not-pdf", "missing"]) {
    const attachments = Array.from({ length: count }, (_, i) => ({ bucket: "report-assets", storagePath: `mediref-uploads/fixture/${i}.pdf`, fileName: `fixture${i}.pdf`, contentType: "application/pdf" }));
    const request = buildRetryRequest({ id: "fixture", status: "approved", deleted_at: null, updated_at: "fixture", patient_name: "Fixture Patient", patient_dob: patient.dob, workflow_status: "failed", workflow_mediref_status: "failed", emailed_to_referrer_at: null, periodontal_chart_attachment_name: count === 2 ? attachments[1].fileName : null }, { status: "failed", payload: { action: "send_letter", draftId: "fixture", attachments } }, "report-assets");
    const logs: unknown[] = [];
    const download = runInNewContext(`${compiled}\ndownloadStagedAttachments`, {
      fs, path, os: { tmpdir }, Buffer, console: { log: (...args: unknown[]) => logs.push(args) },
      supabase: { storage: { from: (bucket: string) => ({ download: async (storagePath: string) => {
        assert.equal(bucket, attachments[0].bucket); assert.ok(attachments.some(a => a.storagePath === storagePath));
        return state === "missing" ? { error: { message: "PRIVATE" } } : { data: new Blob([state === "valid" ? "%PDF-1.4 fixture" : state === "empty" ? "" : "invalid"]) };
      } }) } },
    });
    if (state !== "valid") { await assert.rejects(download({ id: "safe-job", payload: request }), (e: unknown) => typeof e === "object" && e !== null && !String(e).includes("PRIVATE")); continue; }
    const downloaded = await download({ id: "safe-job", payload: request });
    try {
      const f = fixture();
      const page = { context: () => ({ request: f.request }), waitForURL: async () => {}, url: () => `https://www.mediref.com.au/compose/${draftId}` } as unknown as Page;
      const result = await prepareRemoteDraftWithBrowser(page, request.patient, downloaded.files.map((a: { localPath: string }) => a.localPath), async () => {});
      assert.equal(result.attachmentCount, count);
      assert.equal(f.calls.filter(c => c.url.endsWith("getUploadParameters")).length, count);
      assert.equal(f.calls.filter(c => c.method === "PUT").length, count);
      const files = (f.calls.at(-1)!.data as { files: ReturnType<typeof buildFileMetadata>[] }).files;
      assert.equal(files.length, count);
      files.forEach((file, i) => assert.deepEqual(file, buildFileMetadata(file.key, file.uploadId, attachments[i].fileName, Buffer.byteLength("%PDF-1.4 fixture"), file.progress.uploadStarted)));
      assert.ok(JSON.stringify(logs).includes('"localFileExists":true'));
      for (const a of attachments) { assert.ok(!JSON.stringify(logs).includes(a.storagePath)); assert.ok(!JSON.stringify(logs).includes(a.fileName)); }
    } finally { await rm(downloaded.tempDir, { recursive: true, force: true }); }
  }
});

for (const mode of ["delayed", "missing", "wrong_key", "wrong_draft", "no_files", "malformed", "unsupported", "http", "redirect", "auth_loss", "html", "oversized", "timeout", "partial", "both"] as const) {
 test(`persistence ${mode}: only matching same-draft identities permit completion`, async t => {
  t.mock.timers.enable({apis:["Date","setTimeout"],now:100000});
  const f = fixture(); let reads = 0;
  const locationRead = f.request.get;
  f.request.get = async (url, options) => {
    // The location lookup happens before any save; only persistence reads are scripted here.
    if (!f.calls.some(c => c.url.endsWith("saveDraft"))) return locationRead(url, options);
    reads++; assert.equal(String(url),`https://www.mediref.com.au/compose/${draftId}/__data.json`);
    assert.equal(options?.maxRedirects,0); assert.ok((options?.timeout ?? 0) <= 5000);
    if(mode === "timeout") return new Promise(()=>{});
    const saved = f.calls.filter(c=>c.url.endsWith("saveDraft")).at(-1)!.data as {files:Array<Record<string,unknown>>};
    let files = saved.files;
    if(mode === "missing" || mode === "delayed" && reads === 1) files = [];
    if(mode === "wrong_key") files = files.map(file=>({...file,key:"PRIVATE_WRONG_KEY"})); // same filename is deliberately retained
    if(mode === "partial") files = files.slice(0,1);
    const r = pageResponse(String(url),mode === "wrong_draft" ? "PRIVATE_OTHER_DRAFT" : draftId,files);
    if(mode === "no_files") r.body = async()=>Buffer.from(JSON.stringify({type:"data",nodes:[{type:"data",data:flattenRemotePayload({draft:{s3uuid:draftId}})}]}));
    if(mode === "auth_loss") { r.ok=()=>false; r.status=()=>403; }
    if(mode === "html") r.headers=()=>({"content-type":"text/html"});
    if(mode === "oversized") r.body=async()=>Buffer.from("X".repeat(256*1024+1));
    if(mode === "malformed") r.body = async()=>Buffer.from("PRIVATE_MALFORMED");
    if(mode === "unsupported") r.body = async()=>Buffer.from(JSON.stringify({type:"data",nodes:[{type:"data",data:[["PRIVATE_TAG",1],"PRIVATE_VALUE"]}]}));
    if(mode === "http" || mode === "redirect") { r.ok=()=>false; r.status=()=>mode === "http" ? 500 : 302; }
    return r;
  };
  const success = mode === "delayed" || mode === "both";
  const operation = f.run({attachments:mode === "partial" || mode === "both" ? twoPdfs : [twoPdfs[0]]});
  const assertion = success ? operation.then(result=>assert.equal(result.remoteDraftSaved,true)) : assert.rejects(operation,(error:unknown)=>error instanceof MedirefRemoteDraftError && error.stage === "attachment_persistence_verification" && !error.message.includes("PRIVATE"));
  for(let tick=0;tick<24;tick++) { for(let i=0;i<30;i++) await Promise.resolve(); t.mock.timers.tick(500); }
  await assertion;
  assert.ok(reads >= 1 && reads <= 20);
  assert.equal(f.calls.filter(c=>c.method === "PUT").length,mode === "partial" || mode === "both" ? 2 : 1);
  assert.equal(f.calls.filter(c=>c.url.endsWith("saveDraft")).length,2);
  assert.equal(f.calls.filter(c=>c.url.endsWith("getUploadParameters")).length,mode === "partial" || mode === "both" ? 2 : 1);
  const output = JSON.stringify(f.logs);
  assert.equal(output.includes("draft_prepared"),success); assert.equal(output.includes("attachment_persistence_verified"),success);
  assert.doesNotMatch(output,/PRIVATE|private-report|private-chart/);
 });
}

test("worker keeps normal and Retry recoverable when remote verification rejects", async () => {
 const source = await readFile(new URL("../../scripts/refresh-mediref-session.ts",import.meta.url),"utf8");
 const body = source.slice(source.indexOf("async function processOnePendingMedirefJob("),source.indexOf("async function keepBrowserOpenForever("));
 const compiled = ts.transpileModule(body,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 for(const retryMediref of [false,true]) {
  const events:string[]=[];
  const run = runInNewContext(`${compiled}\nprocessOnePendingMedirefJob`,{
   pendingMedirefExecutionAllowed:async()=>true, MedirefAcknowledgementError, assertMedirefNotAcknowledged:async()=>{}, supabase:{},
   console:{log(){},error(){}}, nowIso:()=>"fixture", isBrowserUiLoggedIn:async()=>true,validateSessionCookie:async()=>true,
   claimNextPendingMedirefJob:async()=>({id:"fixture",job_type:"send_mediref_letter",payload:{retryMediref}}),
   downloadStagedAttachments:async()=>({tempDir:"fixture-temp",files:[{localPath:"fixture.pdf"}]}),
   sendMedirefLetterWithBrowser:async()=>{throw new MedirefRemoteDraftError("attachment_persistence_verification");},
   completeMedirefJob:async()=>events.push("completed"),updateDraftAfterMedirefSuccess:async()=>events.push("workflow_completed"),
   failMedirefJob:async()=>events.push("failed"),updateDraftAfterMedirefFailure:async()=>events.push("recoverable"),
   fs:{rm:async()=>events.push("temp_cleanup")},
  });
  await run({}); assert.deepEqual(events,["failed","recoverable","temp_cleanup"]);
 }
});

test("shared identity matching uses key, tolerates omitted persisted uploadId and rejects conflicts", async () => {
 const {matches} = await import("./persisted-draft");
 const expected = [{key:"private-key",uploadId:"private-id"}];
 assert.equal(matches([{key:"private-key"}],expected),true);
 assert.equal(matches([{key:"private-key",uploadId:"wrong"}],expected),false);
 assert.equal(matches([{key:"private-key",uploadId:123}],expected),false);
 assert.equal(matches([{key:"private-key",s3key:"other"}],expected),false);
 assert.equal(matches([{originalName:"same.pdf"}],expected),false);
 assert.equal(matches([{key:"private-key"}], [...expected,...expected]),false);
});

test("rejected reply diagnostics show structure only, never values", () => {
  const raw = JSON.stringify({ type: "result", result: JSON.stringify([{ success: 1, error: 2, "Jane Citizen": 3 }, true, "PRIVATE-NAME 1970-01-01", 4]) });
  const shape = describeRemoteReply(200, "application/json", raw);
  const text = JSON.stringify(shape);
  assert.deepEqual(shape.result, ["success:number", "error:number"]);
  assert.deepEqual(shape.envelope, ["type:string", "result:string"]);
  for (const value of ["PRIVATE-NAME", "1970", "Jane", "Citizen"]) assert.ok(!text.includes(value));
  assert.equal(describeRemoteReply(500, "text/html", "<html>Jane</html>").parseFailed, true);
  assert.ok(!JSON.stringify(describeRemoteReply(500, "text/html", "<html>Jane</html>")).includes("Jane"));
});

test("current MediRef command replies: value under _ is returned; failures are still rejected", () => {
  const reply = (root: unknown, type = "result") => JSON.stringify({ type, data: JSON.stringify(flattenRemotePayload(root as never)) });
  assert.deepEqual(decodeRemoteResult(reply({ _: { success: true, isInitialSave: true } })), { success: true, isInitialSave: true });
  assert.equal(decodeRemoteResult(reply({ _: "https://storage.invalid/upload" })), "https://storage.invalid/upload");
  for (const raw of [
    reply({ _: { success: false } }), reply({ _: { error: "x" } }), reply({ _: false }), reply({ notTheResult: true }),
    reply({ _: { success: true } }, "error"), JSON.stringify({ type: "error", status: 400, error: "x" }),
    JSON.stringify({ type: "result", data: 5 }), JSON.stringify({ type: "result", data: JSON.stringify(flattenRemotePayload({ _: true } as never)), error: "x" }),
  ]) assert.throws(() => decodeRemoteResult(raw), raw);
});
