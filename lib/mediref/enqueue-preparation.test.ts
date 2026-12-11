import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { createEnqueueDiagnostics } from "./enqueue-transition";

const source = readFileSync("app/api/report-writing/send-via-mediref/route.ts", "utf8");
// Execute the actual route's isolated preparation functions with local I/O doubles.
const functions = source.slice(source.indexOf("async function stagePdf("), source.indexOf("export async function POST"));
const javascript = ts.transpileModule(functions, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
for (const failure of ["pdf_generation", "pdf_validation", "storage_upload", "storage_verification", "stored_undersized", "success"] as const) {
  test(`route preparation boundary: ${failure}`, async () => {
    const diagnostics = createEnqueueDiagnostics();
    let uploaded = 0; let downloaded = 0;
    const storage = { from: () => ({
      upload: async () => { uploaded++; return { error: failure === "storage_upload" ? { message: "SECRET" } : null }; },
      download: async () => { downloaded++; return { error: failure === "storage_verification" ? { message: "SECRET" } : null, data: { size: failure === "stored_undersized" ? 1 : 1200 } }; },
      remove: async () => ({ error: null }),
    }) };
    const fetch = async () => new Response(failure === "pdf_generation" ? "SECRET" : new Uint8Array(failure === "pdf_validation" ? 1 : 1200), { status: failure === "pdf_generation" ? 500 : 200 });
    const prepare = new Function("supabase", "generateLetterPdf", "HELPER_UPLOAD_BUCKET", "getReportPdfFileName", "getPdfFileNameFromResponse", `${javascript}; return generateAndStageLetterPdf;`)(
      { storage }, fetch, "synthetic", () => "fixture.pdf", () => "fixture.pdf",
    );
    const operation = prepare({ origin: "https://example.invalid", draftId: "synthetic", draft: {}, signal: new AbortController().signal, diagnostics });
    if (failure === "success") { assert.equal((await operation).contentType, "application/pdf"); assert.equal(uploaded, 1); assert.equal(downloaded, 1); }
    else {
      await assert.rejects(operation);
      assert.equal(diagnostics.failure().stage, failure === "stored_undersized" ? "storage_verification" : failure);
      assert.doesNotMatch(JSON.stringify(diagnostics.failure()), /SECRET/);
    }
  });
}
test("enqueue deduplication remains draft scoped and insertion has no global active-job guard", () => {
  const lookup = source.slice(source.indexOf("async function activeJob()"), source.indexOf("const transition ="));
  assert.match(lookup, /\.eq\("payload->>draftId", draftId\)/);
  assert.match(lookup, /\["pending", "processing"\]/);
  const insert = readFileSync("lib/mediref/helper-jobs.ts", "utf8");
  assert.doesNotMatch(insert, /\.in\("status"|\.eq\("status"/);
});

for (const scenario of ['not_requested','cached','live','null_chart','read_307','missing_patient'] as const) {
  test(`continuation periodontal prerequisite: ${scenario}`, async () => {
    const begin = source.indexOf('        let periodontalChartStaged = false;');
    const end = source.indexOf('        signal.throwIfAborted();', begin);
    const code = ts.transpileModule(source.slice(begin,end)+'\nreturn {periodontalChartStaged, attachments};', {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
    let reads=0;const perioUpdates:any[]=[];
    const values: Record<string,unknown>={attachPeriodontalChart:scenario!=='not_requested',currentWorkflowExecution:()=>({intentId:'intent'}),
      requestedPraktikaPatientId:scenario==='missing_patient'?'':'123',draft:{},draftId:'draft',patientName:'Fixture',actor:{},
      NO_PERIODONTAL_CHART_FOUND:'Periodontal chart was requested, but no periodontal chart was found.',
      nowMs:()=>0,logStep:()=>{},updatePerioStatus:async(u:unknown)=>{perioUpdates.push(u);},stagedPaths:[],attachments:[],diagnostics:{},
      generatePeriodontalChartPdf:async(options:any)=>{reads++;assert.equal(options.freshness,'prefer_cached');
        if(scenario==='read_307')throw new Error('unavailable');return scenario==='null_chart'?null:{buffer:Buffer.from('fixture'),fileName:'fixture.pdf'};},
      stagePdf:async()=>({storagePath:'fixture',fileName:'fixture.pdf'})};
    const run=new Function(...Object.keys(values),`return (async()=>{${code}})();`);
    const result=run(...Object.values(values));
    if(['read_307','missing_patient'].includes(scenario))await assert.rejects(result,/temporarily unavailable/);
    else if(scenario==='null_chart'){
      // Praktika answered and the patient has no chart: continue with the letter only and record the skip.
      const prepared=await result;assert.equal(prepared.periodontalChartStaged,false);assert.equal(prepared.attachments.length,0);
      assert.deepEqual(perioUpdates.at(-1),{draftId:'draft',attachedAt:null,attachmentName:null,
        error:'Periodontal chart was requested, but no periodontal chart was found.',chartStatus:'skipped'});
    }
    else {const prepared=await result;assert.equal(prepared.periodontalChartStaged,scenario!=='not_requested');assert.equal(prepared.attachments.length,scenario==='not_requested'?0:1);}
    if(scenario==='not_requested'||scenario==='missing_patient')assert.equal(reads,0);
  });
}
