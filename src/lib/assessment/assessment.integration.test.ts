import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AssessmentEvaluation, AssessmentIngestionSummary } from "./types";
import type { WorkspaceAttendance } from "../student-workspace";
import type { EnrolmentWorkspace } from "../student-enrolment";
import type { TeachingOptions } from "../student-teaching";
import type { FinanceSnapshot } from "../student-finance";
import { presentationRubricCriteria } from "../presentation-rubric";

const adminId = randomUUID();
const teacherId = randomUUID();
let db: PGlite;
let studentId: string;
let moduleId: string;
let termId: string;
let offeringId: string;
let enrolmentId: string;
let planId: string;
const legacyPresentationStudent = randomUUID();
const legacyPresentationTerm = randomUUID();
const legacyPresentationOfferings = Array.from({ length: 4 }, () => randomUUID());
const protectedEnrolment = randomUUID();
const protectedModule = randomUUID();
const protectedOffering = randomUUID();
const protectedFailedEnrolment = randomUUID();
let legacyPresentationRows: unknown;
let legacyPresentationHistoryCount: number;

async function scalar<Value>(sql: string, parameters: unknown[] = []): Promise<Value> {
  const result = await db.query<{ value: Value }>(sql, parameters);
  return result.rows[0]?.value;
}
async function evaluate() { return scalar<AssessmentEvaluation>("select public.read_enrolment_assessment($1) value", [enrolmentId]); }
async function command(input: Record<string, unknown>, revision?: number) {
  if (input.type === "RecordHistoricalScore" && !input.expected_plan_id) input = { ...input, expected_plan_id: (await evaluate()).historical?.score_plan?.id };
  return scalar<{ assessment: AssessmentEvaluation; pass_reversed: boolean }>("select public.execute_assessment_command($1::jsonb,$2) value", [JSON.stringify({ enrolment_id: enrolmentId, reason: "Reviewed fixture evidence", ...input }), revision ?? (await evaluate()).revision]);
}
async function plan(input: Record<string, unknown> = {}) {
  planId = await scalar<string>("select public.save_module_assessment_plan($1::jsonb,$2) value", [JSON.stringify({ module_id: moduleId, theory_scheme: "mcq", theory_pass_mark: 50, reason: "Reviewed plan", ...input }), planId ?? null]);
  return planId;
}
async function adopt() {
  const preview = await scalar("select public.preview_enrolment_assessment_plan($1,$2) value", [enrolmentId, planId]);
  return command({ type: "ChangeEnrolmentAssessmentPlan", plan_id: planId, preview });
}
function score(value: number, component = "theory") {
  return { type: "AddManualAttempt", component, sitting_date: "2025-06-15", sitting_term_id: termId, items: component === "theory" ? [{ kind: "mcq", score: value }] : [], score: value };
}
function source(key = randomUUID(), value = 70) {
  return { source_system: "Portal", source_key: key, student_identifier: studentId, module_id: moduleId, component: "theory", score: value,
    sitting_date: "2025-06-15", sitting_term_id: termId, items: [{ kind: "mcq", score: value }], raw_payload: { score: value }, reason: "Reviewed import" };
}
async function ingest(input: unknown[]) { return scalar<AssessmentIngestionSummary>("select public.ingest_assessment_source($1::jsonb) value", [JSON.stringify(input)]); }
async function sourceCommand(type: string, sourceKey: string, extra: Record<string, unknown> = {}) {
  const row = await scalar<{ id: string; revision: number }>("select jsonb_build_object('id',id,'revision',revision) value from public.module_assessment_source_results where source_key=$1", [sourceKey]);
  return command({ type, source_id: row.id, expected_source_revision: row.revision, ...extra });
}
async function lifecycleCommand(type: "ExcludeAttempt" | "RestoreAttempt", attemptId: string, extra: Record<string, unknown> = {}) {
  const sourceRow = await scalar<{ revision: number; version: string }>("select jsonb_build_object('revision',source.revision,'version',(select id from module_assessment_source_versions where source_id=source.id order by revision desc limit 1)) value from module_assessment_source_results source join module_assessment_attempts attempt on attempt.source_id=source.id where attempt.id=$1", [attemptId]);
  const exclusionId = await scalar<string>("select id value from assessment_attempt_events where attempt_id=$1 order by event_order desc limit 1", [attemptId]);
  return command({ type, attempt_id: attemptId, ...(sourceRow ? { expected_source_revision: sourceRow.revision } : {}),
    ...(type === "ExcludeAttempt" ? { category: "invalid" } : { exclusion_id: exclusionId, ...(sourceRow ? { reviewed_source_version_id: sourceRow.version } : {}) }), ...extra });
}

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`create role anon; create role authenticated; create role service_role;
    create schema auth; create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.actor',true),'')::uuid $$;`);
  for (const file of ["0001_betar_lms_schema", "0003_formative_assessment_workflow", "0005_term_attendance_sessions", "0007_exam_portal_sync", "0010_attendance_admin_note", "0012_enrolment_resit_completion_requirements", "0013_exam_result_attempt_metadata"]) {
    await db.exec(readFileSync(`supabase/migrations/${file}.sql`, "utf8").replace('create extension if not exists "pgcrypto";', ""));
  }
  await db.exec("alter table public.audit_events add column reason text;");
  for (const file of ["0049_assessment_foundation", "0050_assessment_evaluation", "0051_assessment_commands", "0052_assessment_ingestion_projections", "0053_assessment_reconciliation_rollout", "0054_assessment_completion_changes", "0055_assessment_manual_revision_guards", "0056_assessment_imported_corrections", "0057_assessment_attempt_lifecycle", "0058_assessment_manual_matching_disabled", "0059_student_profile_editor", "0060_student_attendance_workspace", "0061_student_enrolment_workspace", "0062_student_teaching_workspace", "0063_student_teaching_active_scope"]) {
    try { await db.exec(readFileSync(`supabase/migrations/${file}.sql`, "utf8")); }
    catch (error) { throw new Error(`${file}: ${(error as Error).message} at ${(error as { position?: string }).position}`); }
  }
  await db.exec(readFileSync("supabase/migrations/0064_student_finance_workspace.sql", "utf8"));
  await db.exec(readFileSync("supabase/migrations/0067_enrolment_added_in_error.sql", "utf8"));
  await db.exec(readFileSync("supabase/migrations/0069_active_enrolment_view_permissions.sql", "utf8"));
  await db.exec(readFileSync("supabase/migrations/0070_enrolment_evidence_retention.sql", "utf8"));
  await db.exec(readFileSync("supabase/migrations/0071_resolve_cancellation_decision_blockers.sql", "utf8"));
  await db.exec(readFileSync("supabase/migrations/0072_assessment_rollout_safe_update.sql", "utf8"));
  await db.exec(readFileSync("supabase/migrations/0073_assessment_source_reversions.sql", "utf8"));
  await db.exec(readFileSync("supabase/migrations/0074_assessment_teaching_carryover.sql", "utf8"));
  await db.exec(readFileSync("supabase/migrations/0075_staff_teaching_eligibility.sql", "utf8"));
  await db.exec(`grant usage on schema public, auth to authenticated; grant select on all tables in schema public to authenticated;
    insert into auth.users values ('${adminId}'),('${teacherId}');
    insert into public.staff_profiles(id,full_name,role) values ('${adminId}','Admin','admin'),('${teacherId}','Teacher','teacher');`);
  await db.query("select set_config('test.actor',$1,false)", [adminId]);
  await db.query("insert into students(id,temporary_id,first_name,last_name,email,programme,status) values($1::uuid,$1::text,'Legacy','Presentation','legacy@example.test','pgcert','active')", [legacyPresentationStudent]);
  await db.query("insert into terms(id,name,starts_on,ends_on,status) values($1::uuid,$1::text,'2024-01-01','2024-05-31','closed')", [legacyPresentationTerm]);
  for (const [index, offering] of legacyPresentationOfferings.entries()) {
    const legacyModule = randomUUID();
    await db.query("insert into course_modules(id,code,title,mode) values($1::uuid,$1::text,'Legacy presentation','online')", [legacyModule]);
    await scalar("select save_module_assessment_plan($1::jsonb,null) value", [JSON.stringify({ module_id: legacyModule, theory_scheme: "mcq", theory_pass_mark: 50, reason: "Reviewed legacy fixture" })]);
    await db.query("insert into module_offerings(id,module_id,term_id,price_pence,capacity) values($1,$2,$3,0,20)", [offering,legacyModule,legacyPresentationTerm]);
    await db.query("insert into enrolments(student_id,offering_id) values($1,$2)", [legacyPresentationStudent,offering]);
    for (const assessor of [0,1]) await db.query("insert into presentation_scores(student_id,offering_id,staff_user_id,occurred_on,presentation_type,duration_minutes,scores,total_score,comments) values($1,$2,$3,$4,$5,20,$6,37,'Preserve legacy total')",
      [legacyPresentationStudent,offering,index===1 || assessor===0 ? adminId : teacherId,index===2 && assessor===1 ? "2024-03-02" : "2024-03-01",index===3 ? null : "case_presentation",JSON.stringify(Object.fromEntries(presentationRubricCriteria.map(criterion => [criterion.id,4])))]);
  }
  legacyPresentationRows = await scalar("select jsonb_agg(to_jsonb(score) order by id) value from presentation_scores score where student_id=$1", [legacyPresentationStudent]);
  legacyPresentationHistoryCount = await scalar<number>("select count(*)::int value from enrolment_assessment_history");
  try { await db.exec(readFileSync("supabase/migrations/0076_presentation_scoring.sql", "utf8")); }
  catch (error) { throw new Error(`0076: ${(error as Error).message} at ${(error as { position?: string }).position}`); }
  expect(await scalar<number>("select count(*)::int value from enrolment_assessment_history")).toBe(legacyPresentationHistoryCount);
  await db.exec(readFileSync("supabase/migrations/0077_staff_teaching_plans.sql", "utf8"));
  await db.exec(readFileSync("supabase/migrations/0078_historical_assessment_records.sql", "utf8"));
  await db.query("insert into course_modules(id,code,title,mode,credits) values($1::uuid,$1::text,'Historical award','practical',10)", [protectedModule]);
  await scalar("select save_module_assessment_plan($1::jsonb,null) value", [JSON.stringify({ module_id: protectedModule, theory_scheme: "mcq", theory_pass_mark: 50, practical_pass_mark: 50, reason: "Reviewed fixture" })]);
  await db.query("insert into module_offerings(id,module_id,term_id,price_pence,capacity) values($1,$2,$3,0,20)", [protectedOffering, protectedModule, legacyPresentationTerm]);
  await db.query("insert into enrolments(id,student_id,offering_id,status,credits_awarded,final_mark,grade,attendance_days_required_override,presentation_required_override) values($1,$2,$3,'completed',10,73,'Merit',2,true)", [protectedEnrolment, legacyPresentationStudent, protectedOffering]);
  for (const component of ["theory", "practical"]) await db.query("insert into exam_results(student_id,offering_id,component_type,source_system,source_attempt_id,score,pass_mark,passed,resit_required,taken_on) values($1,$2,$3,$4,$5,70,50,true,false,'2024-05-01')", [legacyPresentationStudent, protectedOffering, component, component === "theory" ? "theory_portal" : "practical_osce", randomUUID()]);
  const failedStudent = randomUUID();
  await db.query("insert into students(id,temporary_id,first_name,last_name,email,programme,status) values($1::uuid,$1::text,'Historical','Failure','failure@example.test','pgcert','active')", [failedStudent]);
  await db.query("insert into enrolments(id,student_id,offering_id,status,credits_awarded) values($1,$2,$3,'failed',0)", [protectedFailedEnrolment, failedStudent, protectedOffering]);
  await db.exec(readFileSync("supabase/migrations/0079_historical_outcome_protection.sql", "utf8"));
  await db.exec(readFileSync("supabase/migrations/0080_protected_current_teaching.sql", "utf8"));
  await db.exec(readFileSync("supabase/migrations/0081_protected_ongoing_lifecycle.sql", "utf8"));
  const preservedBeforeActivationMigration = await scalar("select jsonb_agg(to_jsonb(enrolment) order by id) value from enrolments enrolment");
  await db.exec(readFileSync("supabase/migrations/0082_current_assessment_activation.sql", "utf8"));
  expect(await scalar("select jsonb_agg(to_jsonb(enrolment) order by id) value from enrolments enrolment")).toEqual(preservedBeforeActivationMigration);
  expect(await scalar("select count(*)::int value from assessment_current_activations")).toBe(0);
  await db.exec(readFileSync("supabase/migrations/0083_assessment_operational_pause.sql", "utf8"));
  expect(await scalar("select writes_paused value from assessment_operational_controls")).toBe(false);
  await db.exec(readFileSync("supabase/migrations/0084_historical_preserving_cutover.sql", "utf8"));
  await db.exec(readFileSync("supabase/migrations/0085_portal_import_pause.sql", "utf8"));
  const originalHistoricalScores = await scalar("select jsonb_agg(to_jsonb(result) order by id) value from exam_results result");
  await db.exec(readFileSync("supabase/migrations/0086_historical_score_amendments.sql", "utf8"));
  await db.exec(readFileSync("supabase/migrations/0088_historical_result_row_projection.sql", "utf8"));
  expect(await scalar("select jsonb_agg(to_jsonb(result) order by id) value from exam_results result")).toEqual(originalHistoricalScores);
  expect(await scalar("select assessment_portal_imports_paused() value")).toBe(true);
  await db.exec("update assessment_operational_controls set portal_imports_paused=false");
  await db.exec(readFileSync("supabase/migrations/0090_student_risk_overrides.sql", "utf8"));
  await db.exec(readFileSync("supabase/migrations/0091_reviewed_enrolment_removal.sql", "utf8"));
}, 30000);

describe("audited historical score editing", () => {
  beforeEach(async () => { await db.exec("begin"); enrolmentId = protectedEnrolment; });
  afterEach(async () => { await db.exec("rollback"); });
  async function historicalResult(component = "theory") {
    return scalar<{ id: string; score: number; amendment_revision: number; original_score: number; amendment_history: unknown[] }>("select to_jsonb(result) value from assessment_historical_results result where enrolment_id=$1 and component::text=$2 order by taken_on desc,attempt_number desc limit 1", [enrolmentId, component]);
  }
  async function correct(value: number, component = "theory") {
    const result = await historicalResult(component);
    return command({ type: "CorrectHistoricalScore", result_id: result.id, score: value, items: [] });
  }
  it("invalidates an override after a same-severity historical score correction", async () => {
    await correct(20);
    const owner = await scalar<string>("select student_id value from enrolments where id=$1",[enrolmentId]);
    const revision = await scalar<number>("select revision value from student_risk_state where id=$1",[owner]);
    await scalar("select save_student_risk($1,$2,'none','Reviewed history',$3) value",[owner,revision,randomUUID()]);
    const saved = await scalar<number>("select revision value from student_risk_state where id=$1",[owner]);
    await correct(30);
    expect((await evaluate()).effective_status).toBe("Fail");
    expect(await scalar<number>("select revision value from student_risk_state where id=$1",[owner])).toBeGreaterThan(saved);
  });
  it("reviews manually appended historical results and does not revive them on restoration", async () => {
    await correct(20);
    await command({ type: "RecordHistoricalScore", component: "theory", entry_kind: "resit", sitting_date: "2024-06-01", items: [{ kind: "mcq", score: 80 }] });
    const appended = await historicalResult();
    const snapshot = await scalar<{ token: string; studentId: string; items: Array<{ key: string; scope: string; id: string }> }>("select read_enrolment_removal_review($1) value",[enrolmentId]);
    expect(snapshot.items.some(item => item.key === `exam_results:${appended.id}`)).toBe(true);
    async function save(input: Record<string, unknown>) {
      const preview = await scalar<{ impactToken: string }>("select preview_enrolment_removal_review($1::jsonb) value",[JSON.stringify(input)]);
      return scalar("select save_enrolment_removal_review($1::jsonb) value",[JSON.stringify({ ...input, impactToken: preview.impactToken })]);
    }
    const input = { requestId: randomUUID(), enrolmentId, studentId: snapshot.studentId, token: snapshot.token, operation: "cancel", reason: "Erroneous historical enrolment", confirmed: true,
      choices: snapshot.items.map(item => ({ key: item.key, action: item.scope === "history" ? "acknowledge" : item.scope === "shared" ? "keep" : "exclude" })) };
    await save(input);
    const restored = await scalar<{ token: string }>("select read_enrolment_removal_review($1) value",[enrolmentId]);
    await save({ ...input, requestId: randomUUID(), token: restored.token, operation: "restore", choices: [] });
    expect(await scalar("select count(*)::int value from assessment_historical_results where enrolment_id=$1",[enrolmentId])).toBe(0);
    expect((await evaluate()).awarded_credits).toBe(0);
    const withoutEvidence = await scalar<{ token: string }>("select read_enrolment_removal_review($1) value",[enrolmentId]);
    await save({ ...input, requestId: randomUUID(), token: withoutEvidence.token, operation: "restore_evidence", choices: [{ key: `exam_results:${appended.id}`, action: "restore" }] });
    expect((await evaluate()).components.theory.score).toBe(80);
    expect((await evaluate()).historical?.baseline_excluded).toBe(true);
    const oneResult = await scalar<{ token: string }>("select read_enrolment_removal_review($1) value",[enrolmentId]);
    await save({ ...input, requestId: randomUUID(), token: oneResult.token, operation: "restore_evidence", choices: [{ key: `enrolment_baseline:${enrolmentId}`, action: "restore" }] });
    expect((await evaluate()).components.theory.score).toBe(80);
    expect((await evaluate()).components.practical?.score).toBeNull();
    expect(await scalar("select count(*)::int value from assessment_historical_results where enrolment_id=$1",[enrolmentId])).toBe(1);
    await command({ type: "CorrectHistoricalScore", result_id: appended.id, items: [{ kind: "mcq", score: 75 }] });
    for (const item of snapshot.items.filter(item => item.key.startsWith("exam_results:") && item.id !== appended.id)) {
      const fresh = await scalar<{ token: string }>("select read_enrolment_removal_review($1) value",[enrolmentId]);
      await save({ ...input, requestId: randomUUID(), token: fresh.token, operation: "restore_evidence", choices: [{ key: item.key, action: "restore" }] });
    }
    expect((await evaluate()).components.theory.score).toBe(75);
    expect((await evaluate()).components.practical?.score).not.toBeNull();
    expect((await evaluate()).components.theory.attempt_count).toBe(2);
  });
  it("preserves originals and credits while correcting outcomes without historical teaching failures", async () => {
    const original = await scalar("select jsonb_agg(to_jsonb(result) order by id) value from exam_results result");
    expect((await evaluate()).effective_status).toBe("Pass");
    expect((await correct(30)).assessment).toMatchObject({ effective_status: "Fail", awarded_credits: 10, effective_indicators: ["theory:Resit required"] });
    const passed = await correct(75);
    expect(passed.assessment).toMatchObject({ effective_status: "Pass", awarded_credits: 10, effective_indicators: [], historical: { scores_amended: true, teaching_requirements_ignored: true } });
    expect(await historicalResult()).toMatchObject({ score: 75, original_score: 70, amendment_revision: 2 });
    expect((await historicalResult()).amendment_history).toHaveLength(2);
    expect(await scalar("select jsonb_agg(to_jsonb(result) order by id) value from exam_results result")).toEqual(original);
    expect(await scalar("select status::text value from enrolments where id=$1", [enrolmentId])).toBe("completed");
  });
  it("keeps complete historical rows and reader permissions identical after projection optimization and rollback", async () => {
    await correct(30);
    await correct(35);
    await command({ type: "RecordHistoricalScore", component: "theory", entry_kind: "resit", sitting_date: "2024-06-01", items: [{ kind: "mcq", score: 80 }] });
    await command({ type: "CorrectHistoricalScore", result_id: (await historicalResult()).id, items: [{ kind: "mcq", score: 75 }] });
    const statements = [
      "select jsonb_agg(to_jsonb(result) order by id) value from assessment_historical_results result",
      "select jsonb_agg(to_jsonb(result) order by id) value from assessment_historical_results result where enrolment_id=$1",
      "select jsonb_agg(to_jsonb(result) order by id) value from (select * from assessment_historical_results order by id limit 2 offset 1) result"
    ];
    const readRows = async () => Promise.all(statements.map((sql, index) => scalar(sql, index === 1 ? [enrolmentId] : [])));
    const before = await readRows();
    const outcome = await evaluate();
    const evidence = await scalar("select jsonb_agg(to_jsonb(change) order by event_order) value from assessment_historical_score_changes change");
    const originalMigration = readFileSync("supabase/migrations/0086_historical_score_amendments.sql", "utf8");
    const originalView = originalMigration.slice(
      originalMigration.indexOf("create view public.assessment_historical_results"),
      originalMigration.indexOf("create function public.historical_exam_calculation")
    ).replace("create view", "create or replace view");
    await db.exec(originalView);
    expect(await readRows()).toEqual(before);
    expect(await evaluate()).toEqual(outcome);
    const readAs = async (actor: string) => {
      await db.query("select set_config('test.actor',$1,false)", [actor]);
      await db.exec("set local role authenticated");
      try { return await readRows(); }
      finally {
        await db.exec("reset role");
        await db.query("select set_config('test.actor',$1,false)", [adminId]);
      }
    };
    const originalReaders = [await readAs(adminId), await readAs(teacherId)];
    await db.exec(readFileSync("supabase/migrations/0088_historical_result_row_projection.sql", "utf8"));
    expect(await readRows()).toEqual(before);
    expect(await evaluate()).toEqual(outcome);
    expect(await scalar("select jsonb_agg(to_jsonb(change) order by event_order) value from assessment_historical_score_changes change")).toEqual(evidence);
    for (const [index, actor] of [adminId, teacherId].entries()) {
      expect(await readAs(actor)).toEqual(originalReaders[index]);
    }
    await db.exec("savepoint anonymous_read; set local role anon");
    await expect(db.query("select * from assessment_historical_results")).rejects.toThrow("permission denied");
    await db.exec("rollback to anonymous_read");
  });
  it("adds missing component totals and awards previously unawarded credits after an explicit save", async () => {
    enrolmentId = protectedFailedEnrolment;
    await command({ type: "RecordHistoricalScore", component: "theory", entry_kind: "missing", sitting_date: "2024-05-01", score: 80, items: [] });
    expect((await evaluate()).effective_status).toBe("In progress");
    await command({ type: "RecordHistoricalScore", component: "practical", entry_kind: "missing", sitting_date: "2024-05-01", score: 70, items: [] });
    expect(await evaluate()).toMatchObject({ effective_status: "Pass", awarded_credits: 10, effective_indicators: [] });
    expect(await scalar("select recorded_status value from assessment_historical_outcomes where enrolment_id=$1", [enrolmentId])).toBe("failed");
  });
  it("retains the failed attempt when recording a plan-validated resit", async () => {
    await correct(30);
    await command({ type: "RecordHistoricalScore", component: "theory", entry_kind: "resit", sitting_date: "2024-06-01", items: [{ kind: "mcq", score: 80 }] });
    expect(await evaluate()).toMatchObject({ effective_status: "Pass", components: { theory: { score: 80, attempt_count: 2 } } });
    expect(await scalar("select jsonb_agg(score order by taken_on) value from assessment_historical_results where enrolment_id=$1 and component='theory'", [enrolmentId])).toEqual([30,80]);
  });
  it("rejects a resit when the latest historical predecessor is ambiguous", async () => {
    await correct(30);
    await db.query("insert into exam_results(student_id,offering_id,component_type,source_system,source_attempt_id,score,pass_mark,passed,resit_required,taken_on) values($1,$2,'theory','manual',$3,20,50,false,true,'2024-05-01')", [legacyPresentationStudent, protectedOffering, randomUUID()]);
    const before = await scalar("select count(*)::int value from assessment_historical_score_changes");
    await db.exec("savepoint ambiguous");
    await expect(command({ type: "RecordHistoricalScore", component: "theory", entry_kind: "resit", sitting_date: "2024-06-01", items: [{ kind: "mcq", score: 80 }] })).rejects.toThrow("ambiguous history");
    await db.exec("rollback to ambiguous");
    expect(await scalar("select count(*)::int value from assessment_historical_score_changes")).toBe(before);
  });
  it("keeps historical resit flags exclusive and restores the calculated flag when cleared", async () => {
    await correct(30);
    await command({ type: "SetAssessmentOverride", kind: "indicator", indicator: "theory:Resit scheduled", value: true });
    expect((await evaluate()).effective_indicators).toEqual(["theory:Resit scheduled"]);
    await command({ type: "ClearAssessmentOverride", kind: "indicator", indicator: "theory:Resit scheduled" });
    expect((await evaluate()).effective_indicators).toEqual(["theory:Resit required"]);
    await command({ type: "SetAssessmentOverride", kind: "indicator", indicator: "theory:Resit scheduled", value: true });
    await command({ type: "SetAssessmentOverride", kind: "indicator", indicator: "theory:Resit required", value: true });
    expect((await evaluate()).effective_indicators).toEqual(["theory:Resit required"]);
  });
  it("does not let later course or attendance changes recalculate the saved historical outcome", async () => {
    await correct(75);
    const before = (await evaluate()).components;
    await scalar("select save_module_assessment_plan($1::jsonb,$2) value", [JSON.stringify({ module_id: protectedModule, theory_scheme: "mcq", theory_pass_mark: 95, practical_pass_mark: 95, reason: "Future rules" }), (await evaluate()).historical?.score_plan?.id]);
    expect(await evaluate()).toMatchObject({ effective_status: "Pass", awarded_credits: 10, components: before });
  });
  it("keeps exceptional status and credit decisions independent and clears status back to the edited calculation", async () => {
    await correct(20);
    await command({ type: "SetAssessmentOverride", kind: "status", value: "Pass" });
    expect(await evaluate()).toMatchObject({ effective_status: "Pass", calculated_status: "Fail", awarded_credits: 10 });
    await command({ type: "ClearAssessmentOverride", kind: "status" });
    expect(await evaluate()).toMatchObject({ effective_status: "Fail", awarded_credits: 10 });
  });
  it("rejects stale saves, foreign results and direct amendment writes", async () => {
    const result = await historicalResult();
    const revision = (await evaluate()).revision;
    await correct(60);
    await db.exec("savepoint invalid");
    await expect(command({ type: "CorrectHistoricalScore", result_id: result.id, score: 20 }, revision)).rejects.toThrow("Reload");
    await db.exec("rollback to invalid");
    await expect(command({ type: "CorrectHistoricalScore", result_id: randomUUID(), score: 20 })).rejects.toThrow("from this enrolment");
    await db.exec("rollback to invalid; set local role authenticated");
    await expect(db.exec("delete from assessment_historical_score_changes")).rejects.toThrow("permission denied");
    await db.exec("rollback to invalid");
  });
  it("requires an administrator and respects the operational pause without unlocking Portal imports", async () => {
    const result = await historicalResult();
    await db.exec("savepoint blocked");
    await db.query("select set_config('test.actor',$1,false)", [teacherId]);
    await expect(command({ type: "CorrectHistoricalScore", result_id: result.id, score: 50 })).rejects.toThrow();
    await db.exec("rollback to blocked; update assessment_operational_controls set writes_paused=true,portal_imports_paused=true");
    await db.exec("savepoint paused");
    await expect(correct(30)).rejects.toThrow("paused");
    await db.exec("rollback to paused; update assessment_operational_controls set writes_paused=false");
    await correct(30);
    expect(await scalar("select portal_imports_paused value from assessment_operational_controls")).toBe(true);
  });
  it("validates global plan freshness, dates, duplicates and failed predecessors", async () => {
    await db.exec("savepoint invalid");
    await expect(command({ type: "RecordHistoricalScore", component: "theory", entry_kind: "resit", sitting_date: "2024-06-01", items: [{ kind: "mcq", score: 80 }] })).rejects.toThrow("failed component");
    await db.exec("rollback to invalid");
    await expect(command({ type: "RecordHistoricalScore", component: "theory", entry_kind: "missing", sitting_date: "2024-05-01", score: 70 })).rejects.toThrow("already exists");
    await db.exec("rollback to invalid");
    enrolmentId = protectedFailedEnrolment;
    await expect(command({ type: "RecordHistoricalScore", component: "theory", entry_kind: "missing", sitting_date: "2024-05-01", score: 70, expected_plan_id: randomUUID() })).rejects.toThrow("plan changed");
    await db.exec("rollback to invalid");
    await expect(command({ type: "RecordHistoricalScore", component: "theory", entry_kind: "missing", sitting_date: "2999-05-01", score: 70 })).rejects.toThrow("future date");
    await db.exec("rollback to invalid");
  });
  it("applies physics weighting to a new resit and retains that plan when correcting it", async () => {
    await correct(30);
    await scalar("select save_module_assessment_plan($1::jsonb,$2) value", [JSON.stringify({ module_id: protectedModule, theory_scheme: "mcq", physics_weighting: true, theory_pass_mark: 50, practical_pass_mark: 50, reason: "Reviewed physics plan" }), (await evaluate()).historical?.score_plan?.id]);
    await db.exec("savepoint missing_item");
    await expect(command({ type: "RecordHistoricalScore", component: "theory", entry_kind: "resit", sitting_date: "2024-06-01", items: [{ kind: "mcq", score: 90 }] })).rejects.toThrow("items are missing");
    await db.exec("rollback to missing_item");
    await command({ type: "RecordHistoricalScore", component: "theory", entry_kind: "resit", sitting_date: "2024-06-01", items: [{ kind: "mcq", score: 90 }, { kind: "physics", score: 50 }] });
    expect((await evaluate()).components.theory.score).toBe(70);
    const result = await historicalResult();
    await command({ type: "CorrectHistoricalScore", result_id: result.id, items: [{ kind: "mcq", score: 90 }, { kind: "physics", score: 30 }] });
    expect((await evaluate()).components.theory).toMatchObject({ score: 60, attempt_count: 2 });
    expect((await historicalResult()).amendment_history).toHaveLength(2);
  });
  it("retains amendment evidence as a cancellation blocker and rejects crossing into current attempts", async () => {
    await correct(30);
    expect(await scalar("select exists(select 1 from enrolment_evidence_retention where enrolment_id=$1 and source_table='assessment_historical_score_changes') value", [enrolmentId])).toBe(true);
    expect(await scalar<string[]>("select student_enrolment_cancellation_reasons($1) value", [enrolmentId])).not.toHaveLength(0);
    await db.exec("savepoint mixed");
    await expect(scalar("select assessment_new_attempt($1,'theory',$2::jsonb,'Manual') value", [enrolmentId,JSON.stringify(score(70))])).rejects.toThrow("historical score amendments");
    await db.exec("rollback to mixed");
  });
});

beforeEach(async () => {
  await db.query("select set_config('test.actor',$1,false)", [adminId]);
  studentId = randomUUID(); moduleId = randomUUID(); termId = randomUUID(); offeringId = randomUUID(); enrolmentId = randomUUID(); planId = "";
  await db.query("insert into public.students(id,temporary_id,first_name,last_name,email,programme,status) values($1::uuid,$1::text,'Test','Student','student@example.test','pgcert','active')", [studentId]);
  await db.query("insert into public.terms(id,name,starts_on,ends_on) values($1::uuid,$1::text,'2025-01-01','2025-05-31')", [termId]);
  await db.query("insert into public.course_modules(id,code,title,mode) values($1::uuid,$1::text,'Test module','online')", [moduleId]);
  await db.query("insert into public.module_offerings(id,module_id,term_id,price_pence,capacity) values($1,$2,$3,0,20)", [offeringId,moduleId,termId]);
  planId = await scalar<string>("select public.save_module_assessment_plan($1::jsonb,null) value", [JSON.stringify({ module_id: moduleId, theory_scheme: "mcq", theory_pass_mark: 50, reason: "Reviewed plan" })]);
  await db.query("insert into public.enrolments(id,student_id,offering_id) values($1,$2,$3)", [enrolmentId,studentId,offeringId]);
});
afterAll(async () => { await db?.close(); });

describe("reviewed erroneous-enrolment removal", () => {
  type Review = { token: string; studentId: string; items: Array<{ key: string; scope: string; table: string; id: string; excluded: boolean }> };
  const review = () => scalar<Review>("select read_enrolment_removal_review($1) value", [enrolmentId]);
  async function reviewedSave(input: Record<string, unknown>) {
    const before = await scalar("select count(*)::int value from enrolment_review_operations");
    const preview = await scalar<{ impactToken: string; impact: unknown[] }>("select preview_enrolment_removal_review($1::jsonb) value", [JSON.stringify(input)]);
    expect(await scalar("select count(*)::int value from enrolment_review_operations")).toBe(before);
    const confirmed = { ...input, impactToken: preview.impactToken };
    await scalar("select save_enrolment_removal_review($1::jsonb) value", [JSON.stringify(confirmed)]);
    return confirmed;
  }
  async function remove(snapshot?: Review, overrides: Record<string, unknown>[] = []) {
    const current=snapshot ?? await review();
    const choices=current.items.map(item => ({ key:item.key, action:item.scope==='shared'?'keep':item.scope==='history'?'acknowledge':'exclude', ...overrides.find(choice => choice.key===item.key) }));
    const input={ requestId:randomUUID(),enrolmentId,studentId:current.studentId,token:current.token,operation:'cancel',reason:'Reviewed erroneous enrolment',choices,confirmed:true };
    return reviewedSave(input);
  }
  it("resolves real blockers, retains shared finance and allows restoration without resurrecting invalid scores", async () => {
    await command(score(70));
    await db.query("insert into finance_records(student_id,term_id,expected_amount_pence) values($1,$2,12000)",[studentId,termId]);
    await db.query("insert into encounter_logs(student_id,offering_id,staff_user_id,occurred_on,summary,concern_level) values($1,$2,$3,'2025-03-01','Mistaken note','watch')",[studentId,offeringId,adminId]);
    const finance=await scalar("select to_jsonb(f) value from finance_records f where student_id=$1",[studentId]);
    const input=await remove();
    expect(await scalar("select count(*)::int value from active_module_enrolments where id=$1",[enrolmentId])).toBe(0);
    expect(await scalar("select count(*)::int value from module_assessment_attempts where enrolment_id=$1",[enrolmentId])).toBe(1);
    expect(await scalar("select count(*)::int value from current_encounter_logs where student_id=$1",[studentId])).toBe(0);
    expect(await scalar("select to_jsonb(f) value from finance_records f where student_id=$1",[studentId])).toEqual(finance);
    await scalar("select save_enrolment_removal_review($1::jsonb) value",[JSON.stringify(input)]);
    const snapshot=await review();
    await reviewedSave({ ...input,requestId:randomUUID(),token:snapshot.token,operation:"restore",choices:[] });
    expect(await scalar("select enrolment_is_cancelled($1) value",[enrolmentId])).toBe(false);
    expect(await scalar("select count(*)::int value from module_assessment_attempts where enrolment_id=$1 and active",[enrolmentId])).toBe(0);
    expect(await scalar("select count(*)::int value from enrolment_lifecycle_reviews where enrolment_id=$1",[enrolmentId])).toBe(2);
  });
  it("rejects stale evidence and incomplete review before cancelling", async () => {
    const old=await review();
    await db.query("insert into finance_records(student_id,term_id,expected_amount_pence) values($1,$2,500)",[studentId,termId]);
    await expect(remove(old)).rejects.toThrow("changed");
    expect(await scalar("select enrolment_is_cancelled($1) value",[enrolmentId])).toBe(false);
  });
  it("excludes an entire resit chain in dependency order and restores only explicitly reviewed evidence", async () => {
    await command(score(20)); await command({ ...score(30), sitting_date: "2025-07-01" }); await command({ ...score(70), sitting_date: "2025-08-01" });
    const input = await remove();
    expect(await scalar("select count(*)::int value from module_assessment_attempts where enrolment_id=$1 and active",[enrolmentId])).toBe(0);
    const snapshot = await review();
    await reviewedSave({ ...input, requestId: randomUUID(), token: snapshot.token, operation: "restore", choices: [] });
    expect((await evaluate()).awarded_credits).toBe(0);
    expect(await scalar("select credits_awarded value from active_module_enrolments where id=$1",[enrolmentId])).toBe(0);
  });
  it("requires a preview, denies teachers and rolls back when a confirmed impact differs", async () => {
    const snapshot = await review();
    const input = { requestId: randomUUID(), enrolmentId, studentId, token: snapshot.token, operation: "cancel", reason: "Review", confirmed: true,
      choices: snapshot.items.map(item => ({ key: item.key, action: item.scope === "history" ? "acknowledge" : "exclude" })) };
    await expect(scalar("select save_enrolment_removal_review($1::jsonb) value",[JSON.stringify(input)])).rejects.toThrow("Preview");
    await expect(scalar("select save_enrolment_removal_review($1::jsonb) value",[JSON.stringify({ ...input, impactToken: "0".repeat(32) })])).rejects.toThrow("outcomes changed");
    expect(await scalar("select enrolment_is_cancelled($1) value",[enrolmentId])).toBe(false);
    await db.query("select set_config('test.actor',$1,false)",[teacherId]);
    try { await expect(scalar("select preview_enrolment_removal_review($1::jsonb) value",[JSON.stringify(input)])).rejects.toThrow("administrator"); }
    finally { await db.query("select set_config('test.actor',$1,false)",[adminId]); }
  });
  it("moves a theory result after the destination theory result is explicitly excluded", async () => {
    await command(score(70));
    const targetTerm = randomUUID(), targetOffering = randomUUID(), target = randomUUID();
    await db.query("insert into terms(id,name,starts_on,ends_on) values($1,$2,'2025-07-01','2025-12-31')", [targetTerm,targetTerm]);
    await db.query("insert into module_offerings(id,module_id,term_id,price_pence,capacity) values($1,$2,$3,0,20)", [targetOffering,moduleId,targetTerm]);
    await db.query("insert into enrolments(id,student_id,offering_id,assessment_plan_id) values($1,$2,$3,$4)", [target,studentId,targetOffering,planId]);
    const destination = await command({ ...score(60), enrolment_id: target }, await scalar<number>("select assessment_revision value from enrolments where id=$1", [target]));
    const oldAttempt = destination.assessment.components.theory.id!;
    const snapshot = await review();
    const moving = snapshot.items.find(item => item.table === "module_assessment_attempts")!;
    await expect(remove(snapshot, [{ key: moving.key, action: "move", destination: target }])).rejects.toThrow("destination already has an active result");
    await command({ type: "ExcludeAttempt", enrolment_id: target, attempt_id: oldAttempt, category: "invalid" }, destination.assessment.revision);
    expect(await scalar("select active value from module_assessment_attempts where id=$1", [oldAttempt])).toBe(false);
    await remove(await review(), [{ key: moving.key, action: "move", destination: target }]);
    const after = await scalar<AssessmentEvaluation>("select read_enrolment_assessment($1) value", [target]);
    expect(after.components.theory).toMatchObject({ id: moving.id, score: 70, attempt_count: 1 });
    expect(await scalar("select active value from module_assessment_attempts where id=$1", [oldAttempt])).toBe(false);
    expect(await scalar("select count(*)::int value from assessment_attempt_events where attempt_id=$1 and kind='exclude'", [oldAttempt])).toBe(1);
  });
  it.each(["manual", "imported"])("moves an eligible %s result explicitly and preserves its identity and provenance", async kind => {
    if (kind === "manual") await command(score(70)); else await ingest([source()]);
    const targetTerm=randomUUID(),targetOffering=randomUUID(),target=randomUUID();
    await db.query("insert into terms(id,name,starts_on,ends_on) values($1,$2,'2025-07-01','2025-12-31')",[targetTerm,targetTerm]);
    await db.query("insert into module_offerings(id,module_id,term_id,price_pence,capacity) values($1,$2,$3,0,20)",[targetOffering,moduleId,targetTerm]);
    await db.query("insert into enrolments(id,student_id,offering_id,assessment_plan_id) values($1,$2,$3,$4)",[target,studentId,targetOffering,planId]);
    const snapshot=await review(); const attempt=snapshot.items.find(item => item.table==='module_assessment_attempts')!;
    await remove(snapshot,[{key:attempt.key,action:'move',destination:target}]);
    expect(await scalar("select enrolment_id value from module_assessment_attempts where id=$1",[attempt.id])).toBe(target);
    if (kind === "imported") expect(await scalar("select administratively_displaced value from module_assessment_source_results where id=(select source_id from module_assessment_attempts where id=$1)",[attempt.id])).toBe(true);
  });
});

describe("student risk decision lifecycle", () => {
  async function state() { return scalar<{ revision: number; level: string | null; reviewed_revision: number }>("select to_jsonb(s) value from student_risk_state s where id=$1", [studentId]); }
  async function decide(level: string | null = "none", revision?: number, request = randomUUID()) {
    return scalar("select save_student_risk($1,$2,$3,'Reviewed graduation',$4) value", [studentId,revision ?? (await state()).revision,level,request]);
  }
  it("preserves the automatic evidence and retains overrides across unrelated profile edits", async () => {
    await decide(); const saved = await state();
    expect(saved.level).toBe("none"); expect(saved.reviewed_revision).toBe(saved.revision);
    await db.query("update students set phone='12345' where id=$1", [studentId]);
    expect(await state()).toEqual(saved);
    await db.query("update students set status='completed' where id=$1", [studentId]);
    expect((await state()).revision).toBeGreaterThan(saved.reviewed_revision);
    expect((await state()).level).toBe("none");
  });
  it("invalidates for new same-severity concerns and never reactivates the old decision", async () => {
    const observation = async () => scalar<string>("insert into encounter_logs(student_id,offering_id,staff_user_id,occurred_on,summary,concern_level) values($1,$2,$3,'2025-03-01','Needs review','watch') returning id value", [studentId,offeringId,adminId]);
    await observation(); await decide(); const saved = await state(); const extra = await observation();
    expect((await state()).revision).toBeGreaterThan(saved.reviewed_revision);
    await db.query("delete from encounter_logs where id=$1", [extra]);
    expect((await state()).revision).toBeGreaterThan(saved.reviewed_revision);
    await decide(null); expect((await state()).level).toBeNull();
  });
  it("invalidates same-severity attendance and presentation changes while ignoring neutral notes", async () => {
    await decide(); let saved = await state();
    await db.query("insert into encounter_logs(student_id,offering_id,staff_user_id,occurred_on,summary,concern_level) values($1,$2,$3,'2025-03-01','Routine teaching','none')",[studentId,offeringId,adminId]);
    expect(await state()).toEqual(saved);
    const session = await scalar<string>("insert into attendance_sessions(term_id,session_date,starts_at,ends_at,location) values($1,'2025-03-01','09:00','17:00','Test') returning id value",[termId]);
    await db.query("insert into attendance_records(session_id,student_id,status) values($1,$2,'attended')",[session,studentId]);
    expect((await state()).revision).toBeGreaterThan(saved.revision);
    await decide(); saved = await state();
    await db.query("update attendance_records set checked_in_at='2025-03-01 09:05Z' where student_id=$1",[studentId]);
    expect((await state()).revision).toBeGreaterThan(saved.revision);
    await decide(); saved = await state();
    await db.query("insert into presentation_scores(student_id,offering_id,staff_user_id,occurred_on,total_score) values($1,$2,$3,'2025-03-01',70)",[studentId,offeringId,adminId]);
    expect((await state()).revision).toBeGreaterThan(saved.revision);
  });
  it("invalidates an unchanged-severity legacy mark correction", async () => {
    await db.query("update enrolments set final_mark=20 where id=$1",[enrolmentId]);
    await decide(); const saved = await state();
    await db.query("update enrolments set final_mark=30 where id=$1",[enrolmentId]);
    expect((await state()).revision).toBeGreaterThan(saved.revision);
  });
  it("checks stale decisions, permissions and retried requests", async () => {
    const revision=(await state()).revision; const request=randomUUID();
    await decide("watch",revision,request); await decide("watch",revision,request);
    await expect(decide("none",revision)).rejects.toThrow("changed");
    await db.query("select set_config('test.actor',$1,false)",[teacherId]);
    try { await expect(decide()).rejects.toThrow("administrator"); }
    finally { await db.query("select set_config('test.actor',$1,false)",[adminId]); }
  });
});

describe("separate automatic import pause", () => {
  beforeEach(async () => { await db.exec("update assessment_operational_controls set portal_imports_paused=true"); });
  afterEach(async () => { await db.exec("reset role; update assessment_operational_controls set portal_imports_paused=false, writes_paused=false"); });

  it("allows manual failure, scheduling and resit without changing historical awards", async () => {
    const historical = await scalar("select jsonb_agg(to_jsonb(baseline) order by enrolment_id) value from assessment_historical_outcomes baseline");
    await command(score(40));
    await command({ type: "ScheduleResit", component: "theory", note: "Reviewed next sitting" });
    await command({ ...score(75), sitting_date: "2025-07-15" });
    expect((await evaluate()).components.theory).toMatchObject({ score: 75, passed: true });
    expect(await scalar("select count(*)::int value from module_assessment_attempts where enrolment_id=$1", [enrolmentId])).toBe(2);
    expect(await scalar("select jsonb_agg(to_jsonb(baseline) order by enrolment_id) value from assessment_historical_outcomes baseline")).toEqual(historical);
  });

  it("blocks Portal and mixed batches atomically while retaining manual CSV ingestion", async () => {
    const input = source();
    const csv = { ...source(), source_system: "Practical CSV" };
    await expect(ingest([csv, input])).rejects.toThrow("Automatic exam imports are temporarily paused");
    expect(await scalar("select count(*)::int value from module_assessment_source_results where source_key in ($1,$2)", [input.source_key, csv.source_key])).toBe(0);
    expect((await ingest([csv])).created).toBe(1);
  });

  it("blocks direct Portal source insertion and legacy Portal mappings", async () => {
    await expect(db.query("insert into module_assessment_source_results(source_system,source_key,student_identifier,module_id,component) values('Portal',$1,$2,$3,'theory')", [randomUUID(),studentId,moduleId])).rejects.toThrow("temporarily paused");
    await expect(db.query("insert into exam_portal_mappings(portal_exam_id,term_id,module_id) values($1,$2,$3)", [randomUUID(),termId,moduleId])).rejects.toThrow("temporarily paused");
    await expect(db.exec("update exam_results set score=score where source_system='theory_portal'")).rejects.toThrow("temporarily paused");
    await expect(db.exec("delete from exam_portal_submissions where false")).rejects.toThrow("temporarily paused");
  });

  it("blocks new Portal versions but still permits an audited manual replacement", async () => {
    await db.exec("update assessment_operational_controls set portal_imports_paused=false");
    const input = source();
    await ingest([input]);
    const attempt = (await evaluate()).components.theory.id;
    const sourceId = await scalar<string>("select id value from module_assessment_source_results where source_key=$1", [input.source_key]);
    await db.exec("update assessment_operational_controls set portal_imports_paused=true");
    await expect(ingest([{ ...input, score: 80 }])).rejects.toThrow("temporarily paused");
    await expect(db.query("insert into module_assessment_source_versions(source_id,revision,payload_hash,payload) values($1,2,'blocked','{}')", [sourceId])).rejects.toThrow("temporarily paused");
    await sourceCommand("CorrectImportedAttempt", input.source_key, { attempt_id: attempt, items: [{ kind: "mcq", score: 65 }] });
    expect((await evaluate()).components.theory.score).toBe(65);
  });

  it("does not let application roles lift the pause or call the unguarded ingestion function", async () => {
    for (const role of ["anon", "authenticated", "service_role"]) {
      expect(await scalar("select has_function_privilege($1,'public.ingest_assessment_source_before_portal_pause(jsonb)','execute') value", [role])).toBe(false);
      expect(await scalar("select has_table_privilege($1,'public.assessment_operational_controls','update') value", [role])).toBe(false);
    }
    await db.exec("set role authenticated");
    expect(await scalar("select assessment_portal_imports_paused() value")).toBe(true);
    await expect(ingest([source()])).rejects.toThrow("temporarily paused");
  });

  it("fails closed without its singleton and retains the global pause", async () => {
    await db.exec("begin; delete from assessment_operational_controls");
    expect(await scalar("select assessment_portal_imports_paused() value")).toBe(true);
    await db.exec("rollback; update assessment_operational_controls set portal_imports_paused=false,writes_paused=true");
    expect(await scalar("select assessment_portal_imports_paused() value")).toBe(true);
    await expect(command(score(75))).rejects.toThrow("temporarily paused");
  });
});

describe("historical-preserving rollout", () => {
  beforeEach(async () => { await db.exec("begin"); });
  afterEach(async () => { await db.exec("rollback"); });
  const evidence = { reconciliation_review: "Synthetic review", sanitized_rehearsal: "Synthetic rehearsal", pilot_signoff: "Synthetic pilot", backup_restore: "Synthetic recovery", module_plans_review: "Synthetic plans", historical_outcomes_review: "Synthetic preserved archive review" };
  async function cutover(signoffs: Record<string, string> = evidence) {
    await db.exec("savepoint rollout_request");
    try { return await scalar("select set_assessment_rollout('live',$1,'Synthetic cutover') value", [JSON.stringify(signoffs)]); }
    catch (error) { await db.exec("rollback to rollout_request"); throw error; }
    finally { await db.exec("release savepoint rollout_request"); }
  }
  it("allows reviewed protected archives without assigning modern plans or changing original outcomes", async () => {
    await db.exec("update assessment_operational_controls set portal_imports_paused=true");
    await db.query("update enrolments set assessment_plan_id=null where id=any($1::uuid[])", [[protectedEnrolment, protectedFailedEnrolment]]);
    expect(await scalar("select count(*)::int value from course_modules where active and assessment_plan_id is null")).toBe(0);
    expect(await scalar("select read_enrolment_assessment($1) value", [protectedEnrolment])).toMatchObject({ historical: { protected: true }, effective_status: "Pass", awarded_credits: 10 });
    const originals = await scalar("select jsonb_agg(to_jsonb(enrolment) order by id) value from enrolments enrolment");
    const baselines = await scalar("select jsonb_agg(to_jsonb(baseline) order by enrolment_id) value from assessment_historical_outcomes baseline");
    await cutover();
    expect(await scalar("select mode value from assessment_rollout")).toBe("live");
    expect(await scalar("select assessment_portal_imports_paused() value")).toBe(true);
    expect(await scalar("select jsonb_agg(to_jsonb(enrolment) order by id) value from enrolments enrolment")).toEqual(originals);
    expect(await scalar("select jsonb_agg(to_jsonb(baseline) order by enrolment_id) value from assessment_historical_outcomes baseline")).toEqual(baselines);
    expect(await scalar("select read_enrolment_assessment($1) value", [protectedEnrolment])).toMatchObject({ effective_status: "Pass", awarded_credits: 10, historical: { protected: true } });
    expect(await scalar("select read_enrolment_assessment($1) value", [protectedFailedEnrolment])).toMatchObject({ effective_status: "Fail", awarded_credits: 0, historical: { protected: true } });
  });
  it("requires a separate historical review and does not partially change rollout on rejection", async () => {
    await expect(cutover({ ...evidence, historical_outcomes_review: " " })).rejects.toThrow("historical_outcomes_review");
    expect(await scalar("select mode value from assessment_rollout")).toBe("shadow");
  });
  it("still rejects unprotected enrolments without a reviewed plan", async () => {
    await db.query("update enrolments set assessment_plan_id=null where id=$1", [enrolmentId]);
    await expect(cutover()).rejects.toThrow("reviewed assessment plan");
  });
  it("still requires a reviewed global plan for active modules even when their enrolments are protected", async () => {
    await db.query("update course_modules set assessment_plan_id=null where id=$1", [protectedModule]);
    await expect(cutover()).rejects.toThrow("reviewed assessment plan");
  });
  it("retains an inherited reviewed plan when the global mode changes for future enrolments", async () => {
    await db.query("update course_modules set mode='practical' where id=$1", [moduleId]);
    await plan({ practical_pass_mark: 50 }); await adopt();
    const inherited = planId;
    await db.query("update course_modules set mode='online' where id=$1", [moduleId]);
    await plan();
    await cutover();
    expect((await evaluate()).plan).toMatchObject({ id: inherited, mode: "practical" });
  });
  it("does not mistake protected current ongoing enrolments for archives even with an assigned plan", async () => {
    await db.query("update terms set status='active',starts_on=current_date-30,ends_on=current_date+30 where id=$1", [termId]);
    await db.query("insert into assessment_historical_outcomes(enrolment_id,recorded_status,recorded_credits) values($1,'planned',0)", [enrolmentId]);
    await expect(cutover()).rejects.toThrow("Current ongoing enrolments require reviewed activation");
    await db.query("update enrolments set assessment_plan_id=null where id=$1", [enrolmentId]);
    const preview = await scalar("select preview_current_assessment_activation($1::uuid[]) value", [[enrolmentId]]);
    await scalar("select activate_current_assessments($1::uuid[],$2::jsonb,'Synthetic activation',true) value", [[enrolmentId], JSON.stringify(preview)]);
    await cutover();
    expect(await scalar("select mode value from assessment_rollout")).toBe("live");
  });
  it("rejects mismatched preserved fields rather than recalculating them", async () => {
    await db.query("insert into assessment_historical_outcomes(enrolment_id,recorded_status,recorded_credits) values($1,'completed',10)", [enrolmentId]);
    await expect(cutover()).rejects.toThrow("Historical baseline mismatch");
  });
  it("retains the operational pause and administrator boundary", async () => {
    await db.exec("update assessment_operational_controls set writes_paused=true");
    await expect(cutover()).rejects.toThrow("temporarily paused");
    await db.exec("update assessment_operational_controls set writes_paused=false");
    await db.query("select set_config('test.actor',$1,false)", [teacherId]);
    await expect(cutover()).rejects.toThrow(/administrator|admin/i);
    expect(await scalar("select mode value from assessment_rollout")).toBe("shadow");
  });
});

describe("temporary teaching-only reopening", () => {
  beforeEach(async () => {
    await db.exec("begin");
    await db.exec("update assessment_operational_controls set writes_paused=true");
  });
  afterEach(async () => { await db.exec("rollback"); });
  async function rejected(sql: string, parameters: unknown[] = []) {
    await db.exec("savepoint paused_request");
    await expect(db.query(sql, parameters)).rejects.toThrow("temporarily paused");
    await db.exec("rollback to savepoint paused_request");
  }
  it.each([
    "exam_results", "module_assessment_plans", "module_assessment_source_results", "module_assessment_source_versions",
    "module_assessment_attempts", "module_assessment_attempt_revisions", "module_assessment_items",
    "module_assessment_arrangements", "enrolment_disposition_events", "enrolment_assessment_overrides",
    "assessment_legacy_backfill", "assessment_attempt_events", "assessment_historical_outcomes",
    "assessment_current_activations", "assessment_rollout", "enrolment_cancellations", "course_modules", "module_offerings", "terms"
  ])("blocks direct deletion on %s, including no-row statements", async table => {
    await rejected(`delete from public.${table} where false`);
  });
  it("blocks legacy enrolment edits, inserts, deletes and forged projections", async () => {
    await rejected("update enrolments set credits_awarded=20 where id=$1", [enrolmentId]);
    await rejected("update enrolments set assessment_projection='{}',assessment_revision=assessment_revision+1 where id=$1", [enrolmentId]);
    await rejected("delete from enrolments where id=$1", [enrolmentId]);
    await rejected("insert into enrolments(student_id,offering_id) values($1,$2)", [studentId,offeringId]);
    await rejected("truncate enrolments cascade");
  });
  it("rejects exam entry and override RPCs atomically", async () => {
    const revision = (await evaluate()).revision;
    await rejected("select execute_assessment_command($1::jsonb,$2)", [JSON.stringify({ enrolment_id: enrolmentId, reason: "Paused test", ...score(60) }),revision]);
    await rejected("select execute_assessment_command($1::jsonb,$2)", [JSON.stringify({ enrolment_id: enrolmentId, reason: "Paused test", type: "SetAssessmentOverride", kind: "credits", value: 20 }),revision]);
    expect(await scalar("select count(*)::int value from module_assessment_attempts where enrolment_id=$1", [enrolmentId])).toBe(0);
  });
  it("permits observations and keeps the original protected outcome and credits", async () => {
    await db.exec("update assessment_operational_controls set writes_paused=false");
    await db.query("update terms set status='active' where id=$1", [termId]);
    await protectCurrentTeaching();
    const before = await evaluate();
    const draft = await teachingInput();
    await db.exec("update assessment_operational_controls set writes_paused=true");
    await db.query("select set_config('test.actor',$1,false)", [teacherId]);
    await saveTeaching(draft);
    expect((await evaluate()).effective_status).toBe(before.effective_status);
    expect((await evaluate()).awarded_credits).toBe(before.awarded_credits);
  });
  it("does not give application roles permission to lift the pause", async () => {
    for (const role of ["anon", "authenticated", "service_role"]) {
      expect(await scalar("select has_table_privilege($1,'assessment_operational_controls','UPDATE') value", [role])).toBe(false);
      expect(await scalar("select has_function_privilege($1,'guard_paused_assessment_writes()','EXECUTE') value", [role])).toBe(false);
    }
  });
  it("retains no imported source or attempts while paused", async () => {
    const key = randomUUID();
    const result = await ingest([source(key)]);
    expect(result.rejected).toBe(1);
    expect(await scalar("select count(*)::int value from module_assessment_source_results where source_key=$1", [key])).toBe(0);
  });
  it("allows ordinary assessment operations only after an explicit database release", async () => {
    await db.exec("update assessment_operational_controls set writes_paused=false");
    await command(score(60));
    expect((await evaluate()).components.theory?.score).toBe(60);
  });
});

describe("reviewed current assessment activation", () => {
  beforeEach(async () => {
    await db.exec("begin");
    await db.query("update terms set status='active',starts_on=current_date-30,ends_on=current_date+30 where id=$1", [termId]);
    await db.query("update enrolments set assessment_plan_id=null,credits_awarded=10 where id=$1", [enrolmentId]);
    await db.query("insert into assessment_historical_outcomes(enrolment_id,recorded_status,recorded_credits) values($1,'planned',10)", [enrolmentId]);
  });
  afterEach(async () => { await db.exec("rollback"); });
  async function activationQuery<Value>(sql: string, parameters: unknown[]) {
    await db.exec("savepoint activation_request");
    try { return await scalar<Value>(sql, parameters); }
    catch (error) { await db.exec("rollback to activation_request"); throw error; }
    finally { await db.exec("release activation_request"); }
  }
  async function preview(keys = [enrolmentId]) {
    return activationQuery<{ enrolments: Array<{ enrolment_id: string; before: AssessmentEvaluation; after: AssessmentEvaluation }> }>("select preview_current_assessment_activation($1::uuid[]) value", [keys]);
  }
  async function activate(reviewed?: unknown, keys = [enrolmentId], reason = "Reviewed current cohort only") {
    return activationQuery("select activate_current_assessments($1::uuid[],$2::jsonb,$3,true) value", [keys, JSON.stringify(reviewed ?? await preview(keys)), reason]);
  }
  it("previews without writes, activates once and retains provenance, credits and baseline fields", async () => {
    const original = await scalar("select to_jsonb(enrolment) value from enrolments enrolment where id=$1", [enrolmentId]);
    const reviewed = await preview();
    expect(reviewed.enrolments[0].after).toMatchObject({ effective_status: "In progress", awarded_credits: 10, calculated_credits: 0 });
    expect(await scalar("select to_jsonb(enrolment) value from enrolments enrolment where id=$1", [enrolmentId])).toEqual(original);
    await activate(reviewed);
    expect(await evaluate()).toMatchObject({ effective_status: "In progress", awarded_credits: 10, activation: { preserved_credits: 10, original_record: { status: "planned", credits: 10 } } });
    expect((await evaluate()).historical).toBeUndefined();
    expect(await scalar("select jsonb_build_object('status',status,'credits',credits_awarded,'mark',final_mark,'grade',grade) value from enrolments where id=$1", [enrolmentId])).toEqual({ status: "planned", credits: 10, mark: null, grade: null });
    expect(await scalar("select count(*)::int value from audit_events where action='assessment.ActivateCurrentEnrolment' and entity_id=$1", [enrolmentId])).toBe(1);
    await expect(activate(reviewed)).rejects.toThrow(/already activated/);
  });
  it("preserves 10 through Fail, resit, Pass, correction and reversal; credit overrides are independent", async () => {
    await activate();
    const failed = await command(score(30));
    expect(failed.assessment).toMatchObject({ effective_status: "Fail", awarded_credits: 10, calculated_credits: 0 });
    await command({ type: "ScheduleResit", component: "theory", note: "Next term sitting" });
    expect((await evaluate()).effective_indicators).toContain("theory:Resit scheduled");
    const passed = await command({ ...score(70), sitting_date: "2025-07-01" });
    expect(passed.assessment).toMatchObject({ effective_status: "Pass", awarded_credits: 10 });
    const corrected = await command({ ...score(20), type: "CorrectManualAttempt", attempt_id: passed.assessment.components.theory.id, sitting_date: "2025-07-01" });
    expect(corrected).toMatchObject({ pass_reversed: true, assessment: { effective_status: "Fail", awarded_credits: 10 } });
    expect(await scalar("select count(*)::int value from module_assessment_attempts where enrolment_id=$1", [enrolmentId])).toBe(2);
    expect(await scalar("select count(*)::int value from module_assessment_attempt_revisions revision join module_assessment_attempts attempt on attempt.id=revision.attempt_id where attempt.enrolment_id=$1", [enrolmentId])).toBe(3);
    await command({ type: "SetAssessmentOverride", kind: "credits", value: 0 });
    expect((await evaluate()).awarded_credits).toBe(0);
    await command({ type: "SetAssessmentOverride", kind: "status", value: "Pass" });
    expect((await evaluate()).awarded_credits).toBe(0);
    await command({ type: "ClearAssessmentOverride", kind: "credits" });
    expect((await evaluate()).awarded_credits).toBe(10);
    await command({ type: "ClearAssessmentOverride", kind: "status" });
    expect(await evaluate()).toMatchObject({ effective_status: "Fail", awarded_credits: 10 });
  });
  it("keeps new calculation for a zero-credit baseline and permits resits after term ends", async () => {
    await db.exec("rollback; begin");
    await db.query("update terms set status='active',starts_on=current_date-30,ends_on=current_date+30 where id=$1", [termId]);
    await db.query("update enrolments set assessment_plan_id=null where id=$1", [enrolmentId]);
    await db.query("insert into assessment_historical_outcomes(enrolment_id,recorded_status,recorded_credits) values($1,'planned',0)", [enrolmentId]);
    await activate();
    expect((await evaluate()).awarded_credits).toBe(0);
    await command(score(30));
    await db.query("update terms set status='closed',ends_on=current_date-1 where id=$1", [termId]);
    expect((await command({ ...score(80), sitting_date: "2025-07-01" })).assessment).toMatchObject({ effective_status: "Pass", awarded_credits: 10 });
  });
  it.each([
    "update terms set status='closed' where id=$1",
    "update terms set starts_on=current_date+1,ends_on=current_date+30 where id=$1",
    "update terms set starts_on=current_date-30,ends_on=current_date-1 where id=$1"
  ])("rejects non-current terms: %s", async sql => {
    await db.query(sql, [termId]);
    await expect(preview()).rejects.toThrow(/active current term/);
  });
  it("rejects stale reviews after requirements, plans or decisions change", async () => {
    const reviewed = await preview();
    await db.query("update enrolments set presentation_required_override=true where id=$1", [enrolmentId]);
    await expect(activate(reviewed)).rejects.toThrow(/changed.*preview/i);
  });
  it("rejects a changed global plan rather than silently adopting it", async () => {
    const reviewed = await preview();
    await plan({ theory_pass_mark: 60 });
    await expect(activate(reviewed)).rejects.toThrow(/changed.*preview/i);
  });
  it("rejects a preview after new attendance evidence even when the outcome is unchanged", async () => {
    const reviewed = await preview();
    const sessionId = randomUUID();
    await db.query("insert into attendance_sessions(id,term_id,session_date,starts_at,ends_at,location) values($1,$2,current_date,'09:00','17:00','Synthetic room')", [sessionId, termId]);
    await db.query("insert into attendance_records(session_id,student_id,status) values($1,$2,'attended')", [sessionId, studentId]);
    await expect(activate(reviewed)).rejects.toThrow(/changed.*preview/i);
    await activate();
    expect((await evaluate()).effective_status).toBe("In progress");
  });
  it("activates a preserved In progress record without changing its original status", async () => {
    await db.exec("rollback; begin");
    await db.query("update terms set status='active',starts_on=current_date-30,ends_on=current_date+30 where id=$1", [termId]);
    await db.query("update enrolments set assessment_plan_id=null,status='in_progress',credits_awarded=10 where id=$1", [enrolmentId]);
    await db.query("insert into assessment_historical_outcomes(enrolment_id,recorded_status,recorded_credits) values($1,'in_progress',10)", [enrolmentId]);
    await activate();
    expect((await command(score(30))).assessment).toMatchObject({ effective_status: "Fail", awarded_credits: 10, activation: { original_record: { status: "in_progress" } } });
    expect(await scalar("select status::text value from enrolments where id=$1", [enrolmentId])).toBe("in_progress");
  });
  it("rejects result or decision history even when a decision is cleared", async () => {
    await command({ type: "SetAssessmentOverride", kind: "status", value: "In progress" });
    await command({ type: "ClearAssessmentOverride", kind: "status" });
    await expect(preview()).rejects.toThrow(/academic evidence/);
  });
  it("rejects legacy scores, inactive participation and missing global plans", async () => {
    await db.exec("savepoint eligibility");
    await db.query("insert into exam_results(student_id,offering_id,component_type,source_system,source_attempt_id,score,pass_mark,passed,resit_required,taken_on) values($1,$2,'theory','manual',$3,70,50,true,false,current_date)", [studentId, offeringId, randomUUID()]);
    await expect(preview()).rejects.toThrow(/academic evidence/);
    await db.exec("rollback to eligibility");
    await db.query("update students set status='withdrawn' where id=$1", [studentId]);
    await expect(preview()).rejects.toThrow(/active student/);
    await db.exec("rollback to eligibility");
    await db.query("update course_modules set active=false where id=$1", [moduleId]);
    await expect(preview()).rejects.toThrow(/active student/);
    await db.exec("rollback to eligibility");
    await db.query("update course_modules set assessment_plan_id=null where id=$1", [moduleId]);
    await expect(preview()).rejects.toThrow(/global module assessment plan/);
  });
  it("uses global weighted practical requirements without failing unfinished current teaching", async () => {
    await db.query("update course_modules set mode='practical' where id=$1", [moduleId]);
    await plan({ physics_weighting: true, practical_pass_mark: 50 });
    await db.query("update module_offerings set attendance_days_required_first_practical=2,attendance_days_required_subsequent_practical=2,presentation_required=true where id=$1", [offeringId]);
    await activate();
    expect(await evaluate()).toMatchObject({ effective_status: "In progress", awarded_credits: 10, attendance_actual: 0, attendance_required: 2, presentation_pending: true, effective_indicators: [] });
    await command({ ...score(80), items: [{ kind: "mcq", score: 80 }, { kind: "physics", score: 60 }] });
    expect((await evaluate()).components.theory.score).toBe(70);
    await command(score(70, "practical"));
    expect((await evaluate()).effective_status).toBe("In progress");
    const afterTerm = await scalar<AssessmentEvaluation>("select assessment_evaluate($1,current_date+31) value", [enrolmentId]);
    expect(afterTerm).toMatchObject({ effective_status: "Fail", awarded_credits: 10 });
    expect(afterTerm.effective_indicators).toEqual(expect.arrayContaining(["Attendance non-compliance", "Presentation incomplete"]));
  });
  it("uses Coursework/Viva combined Theory without introducing MCQ or Practical", async () => {
    await plan({ theory_scheme: "coursework_viva", requires_coursework: true, requires_viva: true });
    await activate();
    const result = await command({ ...score(65), items: [{ kind: "coursework", score: 60 }, { kind: "viva", score: 70 }] });
    expect(result.assessment).toMatchObject({ effective_status: "Pass", awarded_credits: 10, components: { theory: { score: 65 } } });
    expect(result.assessment.components.practical).toBeUndefined();
  });
  it("rejects tampered previews and hides activation reasons from teaching-role projections", async () => {
    const reviewed = await preview();
    reviewed.enrolments[0].after.awarded_credits = 0;
    await expect(activate(reviewed)).rejects.toThrow(/changed.*preview/i);
    await activate();
    await db.query("select set_config('test.actor',$1,false)", [teacherId]);
    await db.exec("set local role authenticated");
    expect(await scalar("select count(*)::int value from assessment_current_activations")).toBe(0);
    const assessment = await evaluate();
    expect(assessment.activation?.preserved_credits).toBe(10);
    expect(JSON.stringify(assessment)).not.toContain("Reviewed current cohort only");
    await db.exec("reset role");
  });
  it("requires an active administrator, explicit confirmation, a reason and unique scope", async () => {
    const reviewed = await preview();
    await expect(activate(reviewed, [enrolmentId], " ")).rejects.toThrow(/reason/);
    await expect(activationQuery("select activate_current_assessments($1::uuid[],$2::jsonb,'Reviewed',false) value", [[enrolmentId], JSON.stringify(reviewed)])).rejects.toThrow(/Confirm/);
    await expect(preview([enrolmentId, enrolmentId])).rejects.toThrow(/unique/);
    await db.query("select set_config('test.actor',$1,false)", [teacherId]);
    await expect(preview()).rejects.toThrow(/administrator/i);
    await expect(activate(reviewed)).rejects.toThrow(/administrator/i);
  });
  it("rejects a mixed eligible/archive batch atomically", async () => {
    await expect(activate({}, [enrolmentId, protectedEnrolment])).rejects.toThrow(/ongoing|active current term/);
    expect(await scalar("select count(*)::int value from assessment_current_activations")).toBe(0);
    expect((await evaluate()).historical?.protected).toBe(true);
  });
  it("retains immutable originals and ledger, without changing historical archives", async () => {
    const archived = await scalar("select read_enrolment_assessment($1) value", [protectedEnrolment]);
    await activate();
    await db.exec("savepoint immutable_check");
    await expect(db.query("update enrolments set credits_awarded=0 where id=$1", [enrolmentId])).rejects.toThrow(/Historical academic baseline/);
    await db.exec("rollback to immutable_check");
    await expect(db.query("delete from assessment_current_activations where enrolment_id=$1", [enrolmentId])).rejects.toThrow(/immutable/i);
    await db.exec("rollback to immutable_check");
    expect(await scalar("select read_enrolment_assessment($1) value", [protectedEnrolment])).toEqual(archived);
  });
});

describe("protected ongoing lifecycle", () => {
  beforeEach(async () => { await db.exec("begin"); });
  afterEach(async () => { await db.exec("rollback"); });
  it.each([0, 10])("shows current protected Planned enrolments as In progress while retaining %i credits", async credits => {
    await db.query("update terms set status='active' where id=$1", [termId]);
    await db.query("update enrolments set assessment_plan_id=null,credits_awarded=$2 where id=$1", [enrolmentId,credits]);
    await db.query("insert into assessment_historical_outcomes(enrolment_id,recorded_status,recorded_credits) values($1,'planned',$2)", [enrolmentId,credits]);
    const original = await scalar("select to_jsonb(enrolment) value from enrolments enrolment where id=$1", [enrolmentId]);
    const assessment = await scalar<AssessmentEvaluation>("select assessment_evaluate($1,'2025-03-01') value", [enrolmentId]);
    expect(assessment.effective_status).toBe("In progress");
    expect(assessment.awarded_credits).toBe(credits);
    expect(assessment.historical).toMatchObject({ protected: true, status: "planned", credits, current_term_in_progress: true });
    expect(assessment.effective_indicators).toEqual([]);
    expect(await scalar("select to_jsonb(enrolment) value from enrolments enrolment where id=$1", [enrolmentId])).toEqual(original);
  });
  it.each([
    ["before term", "2024-12-31", "active", "planned", "active", true, "Planned"],
    ["first day", "2025-01-01", "active", "planned", "active", true, "In progress"],
    ["last day", "2025-05-31", "active", "planned", "active", true, "In progress"],
    ["after term", "2025-06-01", "active", "planned", "active", true, "Planned"],
    ["closed term", "2025-03-01", "closed", "planned", "active", true, "Planned"],
    ["draft term", "2025-03-01", "draft", "planned", "active", true, "Planned"],
    ["inactive student", "2025-03-01", "active", "planned", "withdrawn", true, "Planned"],
    ["inactive module", "2025-03-01", "active", "planned", "active", false, "Planned"],
    ["recorded pass", "2025-03-01", "active", "completed", "active", true, "Pass"],
    ["recorded failure", "2025-03-01", "active", "failed", "active", true, "Fail"],
    ["recorded deferral", "2025-03-01", "active", "deferred", "active", true, "Historical"],
    ["recorded resit", "2025-03-01", "active", "resit", "active", true, "Historical"],
    ["recorded ongoing", "2025-03-01", "active", "in_progress", "active", true, "In progress"]
  ] as const)("respects %s without changing protected credits or original fields", async (_name, date, termStatus, status, studentStatus, moduleActive, expected) => {
    await db.query("update terms set status=$2::term_status where id=$1", [termId,termStatus]);
    await db.query("update students set status=$2::student_status where id=$1", [studentId,studentStatus]);
    await db.query("update course_modules set active=$2 where id=$1", [moduleId,moduleActive]);
    await db.query("update enrolments set assessment_plan_id=null,status=$2::enrolment_status,credits_awarded=10 where id=$1", [enrolmentId,status]);
    await db.query("insert into assessment_historical_outcomes(enrolment_id,recorded_status,recorded_credits) values($1,$2,10)", [enrolmentId,status]);
    const baseline = await scalar("select to_jsonb(baseline) value from assessment_historical_outcomes baseline where enrolment_id=$1", [enrolmentId]);
    const assessment = await scalar<AssessmentEvaluation>("select assessment_evaluate($1,$2::date) value", [enrolmentId,date]);
    expect(assessment.effective_status).toBe(expected);
    expect(assessment.awarded_credits).toBe(10);
    expect(assessment.historical?.current_term_in_progress).toBe(expected === "In progress");
    expect(await scalar("select to_jsonb(baseline) value from assessment_historical_outcomes baseline where enrolment_id=$1", [enrolmentId])).toEqual(baseline);
  });
  it("keeps explicit status amendments authoritative and restores ongoing teaching when cleared", async () => {
    await db.query("update terms set status='active',starts_on=current_date-5,ends_on=current_date+20 where id=$1", [termId]);
    await db.query("update enrolments set assessment_plan_id=null,credits_awarded=10 where id=$1", [enrolmentId]);
    await db.query("insert into assessment_historical_outcomes(enrolment_id,recorded_status,recorded_credits) values($1,'planned',10)", [enrolmentId]);
    expect((await evaluate()).effective_status).toBe("In progress");
    await command({ type: "SetAssessmentOverride", kind: "status", value: "Planned" });
    expect(await evaluate()).toMatchObject({ effective_status: "Planned", awarded_credits: 10 });
    await command({ type: "ClearAssessmentOverride", kind: "status" });
    expect(await evaluate()).toMatchObject({ effective_status: "In progress", awarded_credits: 10 });
    expect(await scalar("select status::text value from enrolments where id=$1", [enrolmentId])).toBe("planned");
    expect(await scalar("select recorded_credits value from assessment_historical_outcomes where enrolment_id=$1", [enrolmentId])).toBe(10);
  });
});

describe("release review regressions", () => {
  it("protects a historical pass and credits after reviewed backfill despite unrecorded attendance", async () => {
    await db.exec("begin");
    try {
      const approvals = await scalar("select jsonb_agg(jsonb_build_object('legacy_result_id',legacy_result_id,'legacy_hash',legacy_hash)) value from assessment_backfill_candidates where enrolment_id=$1", [protectedEnrolment]);
      await scalar("select backfill_assessment_results($1,'Reviewed historical fixture') value", [JSON.stringify(approvals)]);
      const result = await scalar<AssessmentEvaluation>("select read_enrolment_assessment($1) value", [protectedEnrolment]);
      expect(result.effective_status).toBe("Pass");
      expect(result.awarded_credits).toBe(10);
      expect(result.effective_indicators).not.toContain("Attendance non-compliance");
      expect(result.effective_indicators).not.toContain("Presentation incomplete");
      expect(result.historical).toMatchObject({ protected: true, status: "completed", credits: 10, final_mark: 73, grade: "Merit" });
      await db.query("update course_modules set credits=20 where id=$1", [protectedModule]);
      const nextPlan = await scalar<string>("select save_module_assessment_plan($1::jsonb,(select assessment_plan_id from enrolments where id=$2)) value", [JSON.stringify({ module_id: protectedModule, theory_scheme: "mcq", theory_pass_mark: 95, practical_pass_mark: 95, reason: "Future harder rules" }), protectedEnrolment]);
      const preview = await scalar("select preview_enrolment_assessment_plan($1,$2) value", [protectedEnrolment, nextPlan]);
      await command({ type: "ChangeEnrolmentAssessmentPlan", enrolment_id: protectedEnrolment, plan_id: nextPlan, preview }, await scalar("select assessment_revision value from enrolments where id=$1", [protectedEnrolment]));
      expect(await scalar("select read_enrolment_assessment($1) value", [protectedEnrolment])).toMatchObject({ effective_status: "Pass", awarded_credits: 10 });
      expect(await scalar("select count(*)::int value from attendance_records where student_id=$1", [legacyPresentationStudent])).toBe(0);
    } finally { await db.exec("rollback"); }
  });

  it("amends protected historical decisions without a plan and clears them back to the immutable baseline", async () => {
    await db.exec("begin");
    try {
      enrolmentId = protectedEnrolment;
      await db.query("update enrolments set assessment_plan_id=null where id=$1", [enrolmentId]);
      await db.query("update enrolments set assessment_projection=jsonb_build_object('calculated_status','Pass','effective_status','Pass') where id=$1", [enrolmentId]);
      const original = await scalar("select jsonb_build_object('status',status,'credits',credits_awarded,'final',final_mark,'grade',grade) value from enrolments where id=$1", [enrolmentId]);
      const baseline = await scalar("select to_jsonb(baseline) value from assessment_historical_outcomes baseline where enrolment_id=$1", [enrolmentId]);
      const failed = await command({ type: "SetAssessmentOverride", kind: "status", value: "Fail", reason: "Reviewed erroneous original award" });
      expect(failed.assessment).toMatchObject({ effective_status: "Fail", awarded_credits: 10, needs_plan: true });
      expect(failed.assessment.pass_reversed).toBe(false);
      expect((await command({ type: "SetAssessmentOverride", kind: "credits", value: 0 })).assessment).toMatchObject({ effective_status: "Fail", awarded_credits: 0 });
      expect((await command({ type: "SetAssessmentOverride", kind: "indicator", indicator: "Attendance non-compliance", value: true })).assessment.effective_indicators).toEqual(["Attendance non-compliance"]);
      expect((await command({ type: "ClearAssessmentOverride", kind: "indicator", indicator: "Attendance non-compliance" })).assessment.effective_indicators).toEqual([]);
      expect((await command({ type: "ClearAssessmentOverride", kind: "status" })).assessment).toMatchObject({ effective_status: "Pass", awarded_credits: 0 });
      expect((await command({ type: "ClearAssessmentOverride", kind: "credits" })).assessment).toMatchObject({ effective_status: "Pass", awarded_credits: 10 });
      expect(await scalar("select jsonb_build_object('status',status,'credits',credits_awarded,'final',final_mark,'grade',grade) value from enrolments where id=$1", [enrolmentId])).toEqual(original);
      expect(await scalar("select to_jsonb(baseline) value from assessment_historical_outcomes baseline where enrolment_id=$1", [enrolmentId])).toEqual(baseline);
      expect(await scalar("select count(*)::int value from audit_events where entity_id=$1 and metadata->>'historical_amendment'='true'", [enrolmentId])).toBe(6);
      expect(await scalar("select count(*)::int value from enrolment_assessment_overrides where enrolment_id=$1", [enrolmentId])).toBe(6);
    } finally { await db.exec("rollback"); }
  });

  it("protects historic failures while leaving new enrolments under ordinary attendance rules", async () => {
    await db.exec("begin");
    try {
      await db.query("update enrolments set attendance_days_required_override=0,presentation_required_override=false where id=$1", [protectedFailedEnrolment]);
      for (const component of ["theory", "practical"]) await scalar("select assessment_new_attempt($1,$2,$3,'Manual') value", [protectedFailedEnrolment, component, JSON.stringify({ ...score(70, component), reason: "Synthetic passing evidence", sitting_date: "2024-05-01", sitting_term_id: legacyPresentationTerm })]);
      expect(await scalar("select assessment_evaluate_current_rules($1) value", [protectedFailedEnrolment])).toMatchObject({ effective_status: "Pass", awarded_credits: 10 });
      expect(await scalar("select read_enrolment_assessment($1) value", [protectedFailedEnrolment])).toMatchObject({ effective_status: "Fail", awarded_credits: 0, historical: { protected: true, status: "failed" } });
      await db.query("update course_modules set mode='practical' where id=$1", [moduleId]);
      await plan({ practical_pass_mark: 50 }); await adopt();
      await db.query("update enrolments set attendance_days_required_override=2,presentation_required_override=true where id=$1", [enrolmentId]);
      await command(score(70)); await command(score(70, "practical"));
      expect(await evaluate()).toMatchObject({ effective_status: "Fail", awarded_credits: 0 });
      expect((await evaluate()).effective_indicators).toContain("Attendance non-compliance");
      expect((await evaluate()).historical).toBeUndefined();
    } finally { await db.exec("rollback"); }
  });

  it.each([
    [{ type: "SetAssessmentOverride", kind: "status", value: "Pass", reason: " " }, "reason"],
    [{ type: "SetAssessmentOverride", kind: "status", value: "unknown" }, "Invalid status"],
    [{ type: "SetAssessmentOverride", kind: "credits", value: -1 }, "nonnegative integer"],
    [{ type: "SetAssessmentOverride", kind: "credits", value: 1.5 }, "nonnegative integer"],
    [{ type: "SetAssessmentOverride", kind: "anything", value: 1 }, "Invalid historical decision"],
    [{ type: "SetAssessmentOverride", kind: "indicator", indicator: "anything", value: true }, "Invalid indicator"]
  ])("rejects invalid historical amendments atomically: %j", async (input, message) => {
    enrolmentId = protectedEnrolment;
    const before = await evaluate();
    await expect(command(input)).rejects.toThrow(String(message));
    expect(await evaluate()).toEqual(before);
    expect(await scalar("select count(*)::int value from enrolment_assessment_overrides where enrolment_id=$1", [enrolmentId])).toBe(0);
  });

  it("enforces historical amendment revision, admin and baseline retention guards", async () => {
    enrolmentId = protectedEnrolment;
    await expect(command({ type: "SetAssessmentOverride", kind: "status", value: "Pass" }, -1)).rejects.toThrow("changed");
    await db.query("select set_config('test.actor',$1,false)", [teacherId]);
    await expect(command({ type: "SetAssessmentOverride", kind: "status", value: "Pass" })).rejects.toThrow(/admin/i);
    await db.query("select set_config('test.actor',$1,false)", [adminId]);
    await expect(db.query("update assessment_historical_outcomes set recorded_credits=0 where enrolment_id=$1", [enrolmentId])).rejects.toThrow(/immutable/i);
    await expect(db.query("delete from assessment_historical_outcomes where enrolment_id=$1", [enrolmentId])).rejects.toThrow(/immutable/i);
    await expect(db.query("update enrolments set status='failed' where id=$1", [enrolmentId])).rejects.toThrow("baseline is preserved");
    await db.exec("set role authenticated");
    try {
      await expect(scalar("select assessment_evaluate_current_rules($1) value", [enrolmentId])).rejects.toThrow("permission denied");
      await expect(scalar("select execute_assessment_command_v7('{}',0) value")).rejects.toThrow("permission denied");
      await expect(db.query("insert into assessment_historical_outcomes(enrolment_id,recorded_status,recorded_credits) values($1,'completed',10)", [enrolmentId])).rejects.toThrow("permission denied");
      await db.query("select set_config('test.actor','',false)");
      expect(await scalar("select count(*)::int value from assessment_historical_outcomes")).toBe(0);
    } finally { await db.exec("reset role"); await db.query("select set_config('test.actor',$1,false)", [adminId]); }
  });

  it("retains original historical failures and online Practical records without creating attempts", async () => {
    await db.query("insert into exam_results(student_id,offering_id,component_type,source_system,source_attempt_id,score,pass_mark,passed,resit_required,taken_on) values($1,$2,'practical','manual',$3,42,50,false,true,'2025-06-15')", [studentId,offeringId,randomUUID()]);
    const before = await scalar("select jsonb_agg(to_jsonb(result)) value from exam_results result where student_id=$1", [studentId]);
    const historical = await scalar<Array<Record<string, unknown>>>("select jsonb_agg(to_jsonb(result)) value from assessment_historical_results result where student_id=$1", [studentId]);
    expect(historical).toHaveLength(1);
    expect(historical[0]).toMatchObject({ enrolment_id: enrolmentId, component: "practical", score: 42, pass_mark: 50, passed: false, resit_required: true, represented_by_attempt_id: null, reviewed_backfill: false });
    await expect(command(score(70))).rejects.toThrow("Historical records are retained read-only");
    await expect(command({ type: "SetAssessmentOverride", kind: "credits", value: 10 })).rejects.toThrow("Historical records are retained read-only");
    expect(await scalar("select jsonb_agg(to_jsonb(result)) value from exam_results result where student_id=$1", [studentId])).toEqual(before);
    expect(await scalar("select count(*)::int value from module_assessment_attempts where enrolment_id=$1", [enrolmentId])).toBe(0);
  });

  it("links imported historical evidence without treating an automatic match as reviewed backfill", async () => {
    const imported = source();
    await db.query("insert into exam_results(student_id,offering_id,component_type,source_system,source_attempt_id,score,pass_mark,passed,resit_required,taken_on) values($1,$2,'theory','theory_portal',$3,70,50,true,false,'2025-06-15')", [studentId,offeringId,imported.source_key]);
    await ingest([imported]);
    const original = await scalar<{ represented_by_attempt_id: string; reviewed_backfill: boolean }>("select to_jsonb(result) value from assessment_historical_results result where student_id=$1", [studentId]);
    expect(original.represented_by_attempt_id).toBe((await evaluate()).components.theory.id);
    expect(original.reviewed_backfill).toBe(false);
    await expect(command({ type: "SetAssessmentOverride", kind: "status", value: "Pass" })).rejects.toThrow("Historical records are retained read-only");
    const approvals = await scalar("select jsonb_agg(jsonb_build_object('legacy_result_id',legacy_result_id,'legacy_hash',legacy_hash)) value from assessment_backfill_candidates where enrolment_id=$1", [enrolmentId]);
    await scalar("select backfill_assessment_results($1,'Reviewed synthetic original evidence') value", [JSON.stringify(approvals)]);
    expect(await scalar("select reviewed_backfill value from assessment_historical_results where student_id=$1", [studentId])).toBe(true);
    expect(await scalar("select count(*)::int value from module_assessment_attempts where enrolment_id=$1", [enrolmentId])).toBe(1);
  });

  it("keeps historical evidence scoped by staff permissions and the internal command wrapper private", async () => {
    await db.exec("set role authenticated");
    try {
      await db.query("select set_config('test.actor',$1,false)", [teacherId]);
      await db.query("select id from assessment_historical_results limit 1");
      await expect(scalar("select execute_assessment_command_v6('{}',0) value")).rejects.toThrow("permission denied");
      await db.query("select set_config('test.actor','',false)");
      expect(await scalar("select count(*)::int value from assessment_historical_results")).toBe(0);
    } finally {
      await db.exec("reset role");
      await db.query("select set_config('test.actor',$1,false)", [adminId]);
    }
  });

  it("records a source score reversion as a new revision instead of retaining a later pass", async () => {
    const failed = source(undefined, 30);
    const passed = { ...failed, score: 70, items: [{ kind: "mcq", score: 70 }], raw_payload: { score: 70 } };
    await ingest([failed]);
    await ingest([passed]);
    expect((await evaluate()).effective_status).toBe("Pass");
    expect((await ingest([failed])).source_updated).toBe(1);
    expect(await evaluate()).toMatchObject({ effective_status: "Fail", awarded_credits: 0 });
    expect((await evaluate()).components.theory).toMatchObject({ score: 30, revision: 3, attempt_count: 1 });
    expect(await scalar<number>("select count(*)::int value from module_assessment_source_versions where source_id=(select id from module_assessment_source_results where source_key=$1)", [failed.source_key])).toBe(3);
    expect((await ingest([failed])).unchanged).toBe(1);
    expect((await evaluate()).components.theory.revision).toBe(3);
  });

  it.each(["manual replacement", "void", "unmatch"])("preserves %s decisions across source reversions", async decision => {
    const original = source();
    await ingest([original]);
    const attemptId = (await evaluate()).components.theory.id!;
    if (decision === "manual replacement") {
      await sourceCommand("CorrectImportedAttempt", original.source_key, { attempt_id: attemptId, items: [{ kind: "mcq", score: 40 }] });
    } else {
      await lifecycleCommand("ExcludeAttempt", attemptId, { category: decision === "void" ? "invalid" : "incorrect_ownership" });
    }
    await ingest([{ ...original, score: 90, items: [{ kind: "mcq", score: 90 }] }]);
    expect((await ingest([original])).source_updated).toBe(1);
    expect((await ingest([original])).unchanged).toBe(1);
    expect(await scalar<number>("select count(*)::int value from module_assessment_source_versions where source_id=(select id from module_assessment_source_results where source_key=$1)", [original.source_key])).toBe(3);
    const result = (await evaluate()).components.theory;
    if (decision === "manual replacement") expect(result).toMatchObject({ id: attemptId, origin: "Manual", score: 40, attempt_count: 1 });
    else expect(result.id).toBeNull();
  });

  it.each(["Fail", "Module deferred", "Abandoned"])("carries prior teaching evidence from a new-workflow %s despite legacy planned status", async status => {
    await db.query("update course_modules set mode='practical' where id=$1", [moduleId]);
    await plan({ practical_pass_mark: 50 }); await adopt();
    await db.query("update enrolments set attendance_days_required_override=1,presentation_required_override=true where id=$1", [enrolmentId]);
    const session = randomUUID();
    await db.query("insert into attendance_sessions(id,term_id,session_date,starts_at,ends_at,location) values($1,$2,'2025-03-01','09:00','17:00','Room')", [session,termId]);
    await db.query("insert into attendance_records(session_id,student_id,status) values($1,$2,'attended')", [session,studentId]);
    await db.query("insert into presentation_scores(student_id,offering_id,staff_user_id,occurred_on,total_score) values($1,$2,$3,'2025-03-01',70)", [studentId,offeringId,adminId]);
    await command(score(30));
    if (status !== "Fail") await command({ type: "SetEnrolmentDisposition", disposition: status });
    expect((await evaluate()).effective_status).toBe(status);
    expect(await scalar("select status::text value from enrolments where id=$1", [enrolmentId])).toBe("planned");
    const repeatTerm = randomUUID();
    const repeatOffering = randomUUID();
    const repeatEnrolment = randomUUID();
    await db.query("insert into terms(id,name,starts_on,ends_on) values($1::uuid,$1::text,'2025-09-01','2025-11-30')", [repeatTerm]);
    await db.query("insert into module_offerings(id,module_id,term_id,price_pence,capacity) values($1,$2,$3,0,20)", [repeatOffering,moduleId,repeatTerm]);
    await db.query("insert into enrolments(id,student_id,offering_id,attendance_days_required_override,presentation_required_override) values($1,$2,$3,1,true)", [repeatEnrolment,studentId,repeatOffering]);
    const repeated = await scalar<AssessmentEvaluation>("select read_enrolment_assessment($1) value", [repeatEnrolment]);
    expect(repeated).toMatchObject({ attendance_actual: 1, presentation_pending: false });
    expect(repeated.effective_indicators).not.toContain("Attendance non-compliance");
    expect(repeated.effective_indicators).not.toContain("Presentation incomplete");
    expect(repeated.components.theory.id).toBeNull();
    await command({ type: "SetAssessmentOverride", kind: "status", value: "Pass" });
    const revoked = await scalar<AssessmentEvaluation>("select read_enrolment_assessment($1) value", [repeatEnrolment]);
    expect(revoked).toMatchObject({ attendance_actual: 0, presentation_pending: true });
    expect(revoked.revision).toBeGreaterThan(repeated.revision);
    expect(await scalar("select assessment_projection->'attendance_actual' value from enrolments where id=$1", [repeatEnrolment])).toBe(0);
    await expect(command({ ...score(70), enrolment_id: repeatEnrolment }, repeated.revision)).rejects.toThrow("changed");
    await command({ type: "ClearAssessmentOverride", kind: "status" });
    const restored = await scalar<AssessmentEvaluation>("select read_enrolment_assessment($1) value", [repeatEnrolment]);
    expect(restored).toMatchObject({ attendance_actual: 1, presentation_pending: false });
    expect(restored.revision).toBeGreaterThan(revoked.revision);
    expect(await scalar("select projection->'attendance_actual' value from enrolment_assessment_history where enrolment_id=$1 and revision=$2", [repeatEnrolment, revoked.revision])).toBe(0);
    for (const component of ["theory", "practical"]) {
      const current = await scalar<AssessmentEvaluation>("select read_enrolment_assessment($1) value", [repeatEnrolment]);
      await command({ ...score(70, component), enrolment_id: repeatEnrolment, sitting_term_id: repeatTerm, sitting_date: "2025-11-15" }, current.revision);
    }
    expect(await scalar<AssessmentEvaluation>("select read_enrolment_assessment($1) value", [repeatEnrolment])).toMatchObject({ effective_status: "Pass", awarded_credits: 10 });
    expect((await evaluate()).components.theory.score).toBe(30);
    await db.query("update enrolments set status='failed',assessment_plan_id=null where id=$1", [enrolmentId]);
    expect(await scalar<AssessmentEvaluation>("select read_enrolment_assessment($1) value", [repeatEnrolment])).toMatchObject({ attendance_actual: 1, presentation_pending: false });
    await db.query("update enrolments set assessment_plan_id=$2 where id=$1", [enrolmentId, planId]);
  });
});

async function financeSnapshot() { return scalar<FinanceSnapshot>("select read_student_finance_workspace($1) value", [studentId]); }
async function financeInput() {
  return { id: randomUUID(), student_id: studentId, term_id: termId, expected_version: null, term_token: (await financeSnapshot()).terms[0].token,
    expected_amount_pence: 12345, invoice_amount_pence: null, paid_amount_pence: 0, invoice_status: "not_requested", payment_status: "not_due", notes: "Reviewed fees" };
}
async function saveFinance(input: unknown) { return scalar<string>("select save_student_finance($1::jsonb) value", [JSON.stringify(input)]); }
describe("student finance workspace", () => {
  it("creates an enrolled term record with exact amounts and preserves assessment results", async () => {
    const before = await evaluate(); const input = await financeInput();
    await saveFinance(input);
    const snapshot = await financeSnapshot();
    expect(snapshot.terms).toEqual([]); expect(snapshot.records[0]).toMatchObject({ expected_amount_pence: 12345, invoice_amount_pence: null, paid_amount_pence: 0 });
    expect(await scalar<string>("select actor_user_id value from audit_events where entity_id=$1", [input.id])).toBe(adminId);
    expect(await evaluate()).toEqual(before);
    await expect(saveFinance(input)).rejects.toThrow("already exists");
    expect(await scalar<number>("select count(*)::int value from finance_records where student_id=$1", [studentId])).toBe(1);
  });
  it("edits orphaned historical records without reassignment or clearing purchase order references", async () => {
    const input = await financeInput(); await saveFinance(input);
    const otherTerm = randomUUID(); await db.query("insert into terms(id,name,starts_on,ends_on) values($1,'Historical finance','2024-01-01','2024-05-01')", [otherTerm]);
    await db.query("update finance_records set term_id=$2,purchase_order_reference='PO-retained' where id=$1", [input.id,otherTerm]);
    const version = (await financeSnapshot()).records[0].version;
    await saveFinance({ ...input, term_id: otherTerm, expected_version: version, term_token: null, invoice_amount_pence: 0, paid_amount_pence: null, payment_status: "outstanding", notes: "Updated" });
    expect((await financeSnapshot()).records[0]).toMatchObject({ invoice_amount_pence: 0, paid_amount_pence: null, notes: "Updated" });
    expect(await scalar<string>("select purchase_order_reference value from finance_records where id=$1", [input.id])).toBe("PO-retained");
    await expect(saveFinance({ ...input, expected_version: (await financeSnapshot()).records[0].version, term_token: null })).rejects.toThrow("changed, moved or was deleted");
  });
  it.each(["edit", "move", "delete", "restore"])("rejects a draft after specialist %s without overwriting", async change => {
    const input = await financeInput(); await saveFinance(input); const version = (await financeSnapshot()).records[0].version;
    if (change === "edit") await db.query("update finance_records set notes='Specialist update',workspace_version=$2 where id=$1", [input.id, version]);
    if (change === "move") await db.query("update finance_records set student_id=$2 where id=$1", [input.id, (await scalar<string>("select id value from students where id<>$1 limit 1", [studentId]))]);
    if (change === "delete" || change === "restore") await db.query("delete from finance_records where id=$1", [input.id]);
    if (change === "restore") await db.query("insert into finance_records(id,student_id,term_id,expected_amount_pence,workspace_version) values($1,$2,$3,12345,$4)", [input.id,studentId,termId,version]);
    await expect(saveFinance({ ...input, term_token: null, expected_version: version })).rejects.toThrow("changed, moved or was deleted");
  });
  it("rejects changed prices, unenrolled terms and fabricated ownership", async () => {
    const input = await financeInput(); await db.query("update module_offerings set price_pence=45678 where id=$1", [offeringId]);
    await expect(saveFinance(input)).rejects.toThrow("offering prices changed");
    expect((await financeSnapshot()).terms[0].suggestedAmountPence).toBe(45678);
    await expect(saveFinance({ ...input, term_id: randomUUID() })).rejects.toThrow("enrolled terms");
    await saveFinance(await financeInput());
    const record = (await financeSnapshot()).records[0];
    await expect(saveFinance({ ...input, id: record.id, expected_version: record.version, term_token: null, student_id: randomUUID() })).rejects.toThrow("Student not found");
  });
  it.each([{ expected_amount_pence: null }, { expected_amount_pence: -1 }, { paid_amount_pence: 1.5 }, { paid_amount_pence: "1" }, { invoice_amount_pence: 2147483648 }, { actor_user_id: adminId }, { invoice_status: "paid" }, { notes: false }])("validates direct RPC fields %j", async extra => {
    await expect(saveFinance({ ...await financeInput(), ...extra })).rejects.toThrow(); expect((await financeSnapshot()).records).toEqual([]);
  });
  it("rolls back creation and updates when mandatory audit fails", async () => {
    const input = await financeInput(); await saveFinance(input); const original = (await financeSnapshot()).records[0];
    await db.exec("create function fail_finance_audit() returns trigger language plpgsql as $$ begin raise exception 'Audit unavailable'; end; $$; create trigger fail_finance_audit before insert on audit_events for each row execute function fail_finance_audit();");
    try {
      await expect(saveFinance({ ...input, expected_version: original.version, term_token: null, notes: "Must roll back" })).rejects.toThrow("Audit unavailable");
      expect((await financeSnapshot()).records[0]).toEqual(original);
      await db.query("delete from finance_records where id=$1", [input.id]);
      await expect(saveFinance(input)).rejects.toThrow("Audit unavailable"); expect((await financeSnapshot()).records).toEqual([]);
    } finally { await db.exec("drop trigger fail_finance_audit on audit_events; drop function fail_finance_audit();"); }
  });
  it("denies teacher, reception, inactive administrator and anonymous reads/writes and keeps helpers private", async () => {
    const input = await financeInput();
    try {
      for (const actor of [teacherId, "", adminId]) {
        if (actor === adminId) await db.query("update staff_profiles set active=false where id=$1", [adminId]);
        await db.query("select set_config('test.actor',$1,false)", [actor]); await expect(financeSnapshot()).rejects.toThrow("administrator"); await expect(saveFinance(input)).rejects.toThrow("administrator");
      }
      await db.query("update staff_profiles set role='reception' where id=$1", [teacherId]); await db.query("select set_config('test.actor',$1,false)", [teacherId]);
      await expect(financeSnapshot()).rejects.toThrow("administrator"); await expect(saveFinance(input)).rejects.toThrow("administrator");
      await db.exec("set role authenticated"); await expect(scalar("select student_finance_term_token($1,$2) value", [studentId,termId])).rejects.toThrow("permission denied");
    } finally { await db.exec("reset role"); await db.query("update staff_profiles set active=true where id=$1", [adminId]); await db.query("update staff_profiles set role='teacher' where id=$1", [teacherId]); await db.query("select set_config('test.actor',$1,false)", [adminId]); }
  });
});

async function attendanceRows(student = studentId) {
  return scalar<WorkspaceAttendance[]>("select public.read_student_attendance($1) value", [student]);
}
async function sharedSession(extra: Record<string, unknown> = {}) {
  return scalar<string>("select public.create_student_term_session($1::jsonb) value", [JSON.stringify({ studentId, sessionId: randomUUID(), termId, date: "2025-03-01", startsAt: "09:00", endsAt: "17:00", location: "Teaching room", reason: "Reviewed term schedule", ...extra })]);
}
async function markAttendance(sessionId: string, status = "attended", extra: Record<string, unknown> = {}) {
  const snapshot = (await attendanceRows()).find(row => row.id === sessionId)!;
  return scalar("select public.save_student_attendance($1::jsonb) value", [JSON.stringify({ studentId, sessionId, expectedRevision: snapshot.revision, expectedSessionRevision: snapshot.sessionRevision, status, expected: false, note: "Reviewed register", reason: "Evidence checked", confirmClear: false, ...extra })]);
}

describe("student attendance and shared term sessions", () => {
  it("preserves reception check-in permissions while denying workspace commands and private revision writes", async () => {
    const sessionId = await sharedSession();
    await markAttendance(sessionId, "expected");
    const original = (await attendanceRows())[0];
    const receptionId = randomUUID();
    await db.query("insert into auth.users(id) values($1)", [receptionId]);
    await db.query("insert into staff_profiles(id,full_name,role) values($1,'Reception','reception')", [receptionId]);
    await db.exec("grant insert,update on attendance_records to authenticated");
    await db.query("select set_config('test.actor',$1,false)", [receptionId]);
    await db.exec("set role authenticated");
    try {
      await db.query("insert into attendance_records(session_id,student_id,status,checked_in_at) values($1,$2,'attended','2025-03-01T09:00:00Z')", [sessionId,studentId]);
      await expect(attendanceRows()).rejects.toThrow("teaching staff");
      await expect(sharedSession()).rejects.toThrow("administrator");
      await expect(scalar("select save_student_attendance('{}') value")).rejects.toThrow("administrator");
      await expect(db.query("update attendance_workspace_versions set revision=0 where session_id=$1", [sessionId])).rejects.toThrow("permission denied");
    } finally { await db.exec("reset role"); await db.query("select set_config('test.actor',$1,false)", [adminId]); }
    expect((await attendanceRows())[0]).toMatchObject({ status: "attended", expected: true });
    await expect(markAttendance(sessionId, "missed", { expectedRevision: original.revision })).rejects.toThrow("Attendance changed");
  });
  it("creates one shared session visible to both enrolled students without expecting or attending anyone", async () => {
    const otherStudent = randomUUID();
    await db.query("insert into students(id,temporary_id,first_name,last_name,email,programme) values($1::uuid,$1::text,'Other','Student','other@example.test','pgcert')", [otherStudent]);
    await db.query("insert into enrolments(student_id,offering_id) values($1,$2)", [otherStudent,offeringId]);
    const sessionId = await sharedSession();
    expect((await attendanceRows())[0]).toMatchObject({ id: sessionId, status: "not_recorded", expected: false, revision: 0, sessionRevision: 0, canEdit: true });
    expect((await attendanceRows(otherStudent))[0]).toMatchObject({ id: sessionId, status: "not_recorded" });
    expect(await scalar<number>("select count(*)::int value from expected_attendance where session_id=$1", [sessionId])).toBe(0);
    expect(await scalar<number>("select count(*)::int value from attendance_records where session_id=$1", [sessionId])).toBe(0);
    await expect(sharedSession()).rejects.toThrow("already exists");
    await expect(sharedSession({ sessionId, date: "2025-04-01" })).rejects.toThrow("already exists");
    await expect(sharedSession({ termId: randomUUID() })).rejects.toThrow("Term no longer exists");
  });
  it("keeps expectations, actual attendance and Not recorded distinct with reasoned clearing", async () => {
    const sessionId = await sharedSession();
    await markAttendance(sessionId, "expected");
    expect((await attendanceRows())[0]).toMatchObject({ status: "expected", expected: true, hasRecord: false });
    await markAttendance(sessionId, "attended", { expected: true });
    expect((await attendanceRows())[0]).toMatchObject({ status: "attended", expected: true, note: "Reviewed register", hasRecord: true });
    await expect(markAttendance(sessionId, "not_recorded")).rejects.toThrow("Confirm clearing");
    await markAttendance(sessionId, "not_recorded", { confirmClear: true });
    expect((await attendanceRows())[0]).toMatchObject({ status: "not_recorded", expected: false, hasRecord: false });
    expect(await scalar<number>("select count(*)::int value from audit_events where entity_id=$1 and action='save_student_attendance'", [studentId])).toBe(3);
    expect(await scalar<string>("select metadata->'before'->>'admin_note' value from audit_events where entity_id=$1 and action='save_student_attendance' and metadata->'after'='null'::jsonb and metadata->'before' is distinct from 'null'::jsonb", [studentId])).toBe("Reviewed register");
  });
  it("preserves reception timestamps on corrections and rejects reception/expectation/session changes against an old draft", async () => {
    const sessionId = await sharedSession();
    await markAttendance(sessionId);
    const old = (await attendanceRows())[0];
    await db.query("update attendance_records set checked_in_at='2025-03-01T09:00:00Z',checked_out_at='2025-03-01T12:00:00Z',status='partial' where session_id=$1", [sessionId]);
    await expect(markAttendance(sessionId, "attended", { expectedRevision: old.revision })).rejects.toThrow("Attendance changed");
    await markAttendance(sessionId, "attended", { note: "Paper register confirms full day" });
    expect((await attendanceRows())[0]).toMatchObject({ status: "attended", checkedInAt: "2025-03-01T09:00:00+00:00", checkedOutAt: "2025-03-01T12:00:00+00:00" });
    const snapshot = (await attendanceRows())[0];
    await db.query("insert into expected_attendance(session_id,student_id) values($1,$2)", [sessionId,studentId]);
    await db.query("delete from expected_attendance where session_id=$1", [sessionId]);
    await expect(markAttendance(sessionId, "missed", { expectedRevision: snapshot.revision })).rejects.toThrow("Attendance changed");
    await db.query("update attendance_sessions set location='Changed room' where id=$1", [sessionId]);
    await expect(markAttendance(sessionId, "missed", { expectedSessionRevision: snapshot.sessionRevision })).rejects.toThrow("Session details changed");
    await expect(markAttendance(sessionId, "missed", { checkedInAt: null })).rejects.toThrow("Invalid attendance command");
  });
  it("detects intervening record creation/deletion without invalidating another student's revision", async () => {
    const sessionId = await sharedSession();
    const initial = (await attendanceRows())[0];
    await markAttendance(sessionId);
    await db.query("delete from attendance_records where session_id=$1", [sessionId]);
    await expect(markAttendance(sessionId, "attended", { expectedRevision: initial.revision })).rejects.toThrow("Attendance changed");
    const otherStudent = randomUUID();
    await db.query("insert into students(id,temporary_id,first_name,last_name,email,programme) values($1::uuid,$1::text,'Other','Student','other@example.test','pgcert')", [otherStudent]);
    const before = (await attendanceRows())[0];
    await db.query("insert into attendance_records(session_id,student_id,status) values($1,$2,'attended')", [sessionId,otherStudent]);
    expect((await attendanceRows())[0].revision).toBe(before.revision);
    await markAttendance(sessionId, "attended", { expectedRevision: before.revision });
  });
  it("rejects unauthorized writes, out-of-term attendance and non-participating session creation", async () => {
    const sessionId = await sharedSession();
    await expect(markAttendance(sessionId, "attended", { studentId: randomUUID() })).rejects.toThrow("enrolled terms");
    await command({ type: "SetEnrolmentDisposition", disposition: "Module deferred" });
    await expect(sharedSession({ date: "2025-04-01" })).rejects.toThrow("participating");
    await db.query("select set_config('test.actor',$1,false)", [teacherId]);
    expect((await attendanceRows()).length).toBe(1);
    await expect(markAttendance(sessionId)).rejects.toThrow("administrator");
    await expect(sharedSession()).rejects.toThrow("administrator");
    await db.query("select set_config('test.actor','',false)");
    await expect(attendanceRows()).rejects.toThrow("teaching staff");
    await expect(sharedSession()).rejects.toThrow("administrator");
  });
  it("rolls back all attendance/expectation/version changes when the final audit fails", async () => {
    const sessionId = await sharedSession();
    await markAttendance(sessionId);
    const before = await attendanceRows();
    await db.exec("create function fail_attendance_audit() returns trigger language plpgsql as $$ begin raise exception 'Audit unavailable'; end; $$; create trigger fail_attendance_audit before insert on audit_events for each row execute function fail_attendance_audit();");
    try {
      await expect(markAttendance(sessionId, "expected", { confirmClear: true })).rejects.toThrow("Audit unavailable");
      await expect(sharedSession({ date: "2025-04-01" })).rejects.toThrow("Audit unavailable");
    } finally { await db.exec("drop trigger fail_attendance_audit on audit_events; drop function fail_attendance_audit();"); }
    expect(await attendanceRows()).toEqual(before);
  });
  it("recalculates every affected Practical enrolment without changing exam evidence or independent credit decisions", async () => {
    await db.query("update course_modules set mode='practical' where id=$1", [moduleId]);
    await plan({ practical_pass_mark: 50 }); await adopt();
    await db.query("update enrolments set attendance_days_required_override=1,presentation_required_override=false where id=$1", [enrolmentId]);
    const secondModule = randomUUID(); const secondOffering = randomUUID(); const secondEnrolment = randomUUID();
    await db.query("insert into course_modules(id,code,title,mode) values($1::uuid,$1::text,'Second practical','practical')", [secondModule]);
    await scalar("select save_module_assessment_plan($1,null) value", [JSON.stringify({ module_id: secondModule, theory_scheme: "mcq", theory_pass_mark: 50, practical_pass_mark: 50, reason: "Reviewed" })]);
    await db.query("insert into module_offerings(id,module_id,term_id,price_pence,capacity) values($1,$2,$3,0,10)", [secondOffering,secondModule,termId]);
    await db.query("insert into enrolments(id,student_id,offering_id,attendance_days_required_override,presentation_required_override) values($1,$2,$3,1,false)", [secondEnrolment,studentId,secondOffering]);
    for (const target of [enrolmentId, secondEnrolment]) {
      for (const component of ["theory", "practical"]) {
        const projection = await scalar<AssessmentEvaluation>("select read_enrolment_assessment($1) value", [target]);
        await command({ ...score(70, component), enrolment_id: target }, projection.revision);
      }
    }
    await command({ type: "SetAssessmentOverride", kind: "credits", value: 5 });
    const firstSession = await sharedSession(); const secondSession = await sharedSession({ date: "2025-03-02" });
    await markAttendance(firstSession); await markAttendance(secondSession);
    expect((await evaluate()).effective_status).toBe("Pass");
    expect(await scalar<string>("select read_enrolment_assessment($1)->>'effective_status' value", [secondEnrolment])).toBe("Pass");
    await markAttendance(secondSession, "missed");
    expect((await evaluate()).effective_status).toBe("Fail");
    expect((await evaluate()).awarded_credits).toBe(5);
    expect(await scalar<string>("select read_enrolment_assessment($1)->>'effective_status' value", [secondEnrolment])).toBe("Fail");
    expect(await scalar<number>("select count(*)::int value from module_assessment_attempt_revisions where attempt_id in (select id from module_assessment_attempts where enrolment_id in ($1,$2))", [enrolmentId,secondEnrolment])).toBe(4);
  });
});

async function enrolmentWorkspace() {
  return scalar<EnrolmentWorkspace>("select read_student_enrolments($1) value", [studentId]);
}
async function manageEnrolment(input: Record<string, unknown> = {}) {
  const row = (await enrolmentWorkspace()).enrolments.find(candidate => candidate.id === enrolmentId)!;
  return command({ type: "SetEnrolmentRequirements", student_id: studentId, expected_token: row.token, attendance_days: 0, presentation_required: false, ...input }, row.revision);
}

describe("mistaken enrolment cancellation", () => {
  async function cancelInput() {
    const row = (await enrolmentWorkspace()).enrolments.find(candidate => candidate.id === enrolmentId)!;
    return { input: { type: "CancelMistakenEnrolment", student_id: studentId, expected_token: row.token, confirmed: true }, revision: row.revision };
  }
  async function cancel() { const { input, revision } = await cancelInput(); return command(input, revision); }
  async function recordedCount(table: string) { return scalar<number>(`select count(*)::int value from ${table} where enrolment_id=$1`, [enrolmentId]); }

  it("cancels unused enrolments even after abandonment, preserving all calculated and decision history", async () => {
    await command({ type: "SetEnrolmentDisposition", disposition: "Abandoned" });
    const history = await recordedCount("enrolment_assessment_history");
    expect(history).toBeGreaterThan(0);
    await cancel();
    expect(await evaluate()).toBeNull();
    expect(await recordedCount("enrolment_assessment_history")).toBe(history);
    expect(await recordedCount("enrolment_disposition_events")).toBe(1);
    expect(await recordedCount("enrolment_cancellations")).toBe(1);
    expect(await scalar<number>("select count(*)::int value from enrolments where id=$1", [enrolmentId])).toBe(1);
    expect(await scalar<number>("select count(*)::int value from active_module_enrolments where id=$1", [enrolmentId])).toBe(0);
    expect(await scalar<number>("select count(*)::int value from assessment_outcomes where enrolment_id=$1", [enrolmentId])).toBe(0);
    expect(await scalar<number>("select count(*)::int value from audit_events where entity_id=$1 and action='enrolment.added_in_error'", [enrolmentId])).toBe(1);
    const workspace = await enrolmentWorkspace();
    expect(workspace.enrolments[0].cancellation).toMatchObject({ reason: "Reviewed fixture evidence", actorName: "Admin" });
    expect(workspace.offerings.some(row => row.id === offeringId)).toBe(false);
    expect(await scalar("select read_enrolment_assessment($1,now()) value", [enrolmentId])).toMatchObject({ disposition: "Abandoned" });
    expect((await financeSnapshot()).terms).toEqual([]);
    await expect(cancel()).rejects.toThrow("already cancelled");
    await expect(command({ type: "ClearEnrolmentDisposition" }, 0)).rejects.toThrow("read-only");
    await expect(db.query("update enrolments set credits_awarded=10 where id=$1", [enrolmentId])).rejects.toThrow("read-only");
    await expect(db.query("delete from enrolments where id=$1", [enrolmentId])).rejects.toThrow("read-only");
    await expect(db.query("delete from enrolment_cancellations where enrolment_id=$1", [enrolmentId])).rejects.toThrow();
    await expect(db.query("insert into enrolments(student_id,offering_id) values($1,$2)", [studentId,offeringId])).rejects.toThrow();
  });
  it.each(["attempt", "voided attempt", "arrangement", "override", "observation", "finance", "attendance", "expected", "legacy outcome"])("blocks cancellation with %s evidence", async kind => {
    if (kind === "attempt" || kind === "voided attempt") {
      await command(score(30));
      if (kind === "voided attempt") await lifecycleCommand("ExcludeAttempt", (await evaluate()).components.theory.id!);
    }
    if (kind === "arrangement") await command({ type: "DeferAssessment", component: "theory", note: "Genuine postponement" });
    if (kind.includes("override")) {
      await command({ type: "SetAssessmentOverride", kind: "credits", value: 0 });
    }
    if (kind === "observation") await db.query("insert into encounter_logs(student_id,offering_id,staff_user_id,occurred_on,summary) values($1,$2,$3,'2025-02-01','Observed')", [studentId,offeringId,adminId]);
    if (kind === "finance") await db.query("insert into finance_records(student_id,term_id,expected_amount_pence) values($1,$2,0)", [studentId,termId]);
    if (kind === "attendance" || kind === "expected") {
      const session = randomUUID();
      await db.query("insert into attendance_sessions(id,term_id,session_date,starts_at,ends_at,location) values($1,$2,'2025-02-01','09:00','17:00','Room')", [session,termId]);
      if (kind === "attendance") await db.query("insert into attendance_records(session_id,student_id,status) values($1,$2,'attended')", [session,studentId]);
      else await db.query("insert into expected_attendance(session_id,student_id) values($1,$2)", [session,studentId]);
    }
    if (kind === "legacy outcome") await db.query("update enrolments set status='completed',credits_awarded=10 where id=$1", [enrolmentId]);
    expect((await enrolmentWorkspace()).enrolments[0].cancellationReasons.length).toBeGreaterThan(0);
    await expect(cancel()).rejects.toThrow("Cancellation blocked");
    expect(await recordedCount("enrolment_cancellations")).toBe(0);
  });
  it.each([
    { kind: "status", value: "In progress" },
    { kind: "credits", value: 0 },
    { kind: "indicator", indicator: "Attendance non-compliance", value: false }
  ])("requires explicit clearing of a non-awarding $kind decision before cancellation", async decision => {
    await command({ type: "SetAssessmentOverride", ...decision });
    await expect(cancel()).rejects.toThrow("Cancellation blocked");
    const { value: unusedValue, ...identity } = decision;
    void unusedValue;
    await command({ type: "ClearAssessmentOverride", ...identity });
    const history = await recordedCount("enrolment_assessment_history");
    await cancel();
    expect(await recordedCount("enrolment_assessment_overrides")).toBe(2);
    expect(await recordedCount("enrolment_evidence_retention")).toBe(1);
    expect(await recordedCount("enrolment_assessment_history")).toBe(history);
  });
  it("requires clearing every active decision, not only the outcome", async () => {
    await command({ type: "SetAssessmentOverride", kind: "status", value: "In progress" });
    await command({ type: "SetAssessmentOverride", kind: "credits", value: 0 });
    await command({ type: "ClearAssessmentOverride", kind: "status" });
    await expect(cancel()).rejects.toThrow("Cancellation blocked");
    await command({ type: "ClearAssessmentOverride", kind: "credits" });
    await cancel();
  });
  it("does not allow clearing a credit award to bypass historical award protection", async () => {
    await command({ type: "SetAssessmentOverride", kind: "credits", value: 5 });
    await command({ type: "ClearAssessmentOverride", kind: "credits" });
    expect((await evaluate()).awarded_credits).toBe(0);
    await expect(cancel()).rejects.toThrow("Cancellation blocked");
    expect(await recordedCount("enrolment_cancellations")).toBe(0);
  });
  it("rechecks new evidence even when an earlier cancellation snapshot was clear", async () => {
    const { input, revision } = await cancelInput();
    await db.query("insert into finance_records(student_id,term_id,expected_amount_pence) values($1,$2,0)", [studentId,termId]);
    await expect(command(input, revision)).rejects.toThrow("Finance records");
  });
  it("retains the cancellation restriction after audited finance is deleted", async () => {
    const input = await financeInput(); await saveFinance(input);
    await db.query("delete from finance_records where id=$1", [input.id]);
    await expect(cancel()).rejects.toThrow("Historical teaching, attendance or finance");
  });
  it("retains the cancellation restriction after an expected attendance entry is cleared", async () => {
    const session = randomUUID();
    await db.query("insert into attendance_sessions(id,term_id,session_date,starts_at,ends_at,location) values($1,$2,'2025-02-01','09:00','17:00','Room')", [session,termId]);
    await db.query("insert into expected_attendance(session_id,student_id) values($1,$2)", [session,studentId]);
    await db.query("delete from expected_attendance where session_id=$1", [session]);
    await expect(cancel()).rejects.toThrow("Historical teaching, attendance or finance");
  });
  it("uses active-view row security without granting mutations", async () => {
    await db.exec("set role authenticated");
    try {
      expect(await scalar<number>("select count(*)::int value from active_module_enrolments where id=$1", [enrolmentId])).toBe(1);
      await expect(db.query("delete from active_module_enrolments where id=$1", [enrolmentId])).rejects.toThrow("permission denied");
    } finally { await db.exec("reset role"); }
    await cancel();
    await db.exec("set role authenticated");
    try { expect(await scalar<number>("select count(*)::int value from active_module_enrolments where id=$1", [enrolmentId])).toBe(0); }
    finally { await db.exec("reset role"); }
  });
  it("blocks cancellation after legacy teaching evidence is removed", async () => {
    await db.query("insert into encounter_logs(student_id,offering_id,staff_user_id,occurred_on,summary) values($1,$2,$3,'2025-02-01','Observed')", [studentId,offeringId,adminId]);
    await db.query("delete from encounter_logs where student_id=$1", [studentId]);
    await expect(cancel()).rejects.toThrow("Cancellation blocked");
    expect(await recordedCount("enrolment_evidence_retention")).toBe(1);
    await expect(db.query("delete from enrolment_evidence_retention where enrolment_id=$1", [enrolmentId])).rejects.toThrow("immutable");
  });
  it("blocks cancellation even after the entire shared attendance session is deleted", async () => {
    const session = randomUUID();
    await db.query("insert into attendance_sessions(id,term_id,session_date,starts_at,ends_at,location) values($1,$2,'2025-02-01','09:00','17:00','Room')", [session,termId]);
    await db.query("insert into expected_attendance(session_id,student_id) values($1,$2)", [session,studentId]);
    await db.query("delete from attendance_sessions where id=$1", [session]);
    await expect(cancel()).rejects.toThrow("Cancellation blocked");
    expect(await recordedCount("enrolment_evidence_retention")).toBe(1);
  });
  it("rejects stale revisions, wrong ownership, missing confirmation and extra fields", async () => {
    const { input, revision } = await cancelInput();
    for (const change of [{ confirmed: false }, { reason: " " }, { reason: 123 }, { actor_id: adminId }, { student_id: randomUUID() }]) {
      await expect(command({ ...input, ...change }, revision)).rejects.toThrow();
    }
    await db.query("update enrolments set attendance_days_required_override=2 where id=$1", [enrolmentId]);
    await expect(command(input, revision)).rejects.toThrow("changed");
    expect(await recordedCount("enrolment_cancellations")).toBe(0);
  });
  it("rolls back cancellation if its audit cannot be written", async () => {
    await db.exec("create function fail_cancellation_audit() returns trigger language plpgsql as $$ begin if new.action='enrolment.added_in_error' then raise exception 'Audit unavailable'; end if; return new; end; $$; create trigger fail_cancellation_audit before insert on audit_events for each row execute function fail_cancellation_audit();");
    try { await expect(cancel()).rejects.toThrow("Audit unavailable"); }
    finally { await db.exec("drop trigger fail_cancellation_audit on audit_events; drop function fail_cancellation_audit();"); }
    expect(await recordedCount("enrolment_cancellations")).toBe(0);
    expect(await evaluate()).not.toBeNull();
  });
  it("denies teachers and direct cancellation-table writes", async () => {
    const { input, revision } = await cancelInput();
    await db.query("select set_config('test.actor',$1,false)", [teacherId]);
    await expect(command(input, revision)).rejects.toThrow("administrator");
    await db.exec("set role authenticated");
    try {
      await expect(db.query("insert into enrolment_cancellations(enrolment_id,actor_id,reason,before_record) values($1,$2,'Bypass','{}')", [enrolmentId,teacherId])).rejects.toThrow();
      await expect(db.query("select execute_assessment_command_v5($1,0)", [JSON.stringify(input)])).rejects.toThrow("permission denied");
    } finally { await db.exec("reset role"); }
  });
  it("excludes cancelled enrolments from import matching and blocks later evidence", async () => {
    await cancel();
    const imported = await ingest([source()]);
    expect(imported).toMatchObject({ auto_matched: 0, unmatched: 1, rejected: 0 });
    expect(await recordedCount("module_assessment_attempts")).toBe(0);
    await expect(command(score(70), 0)).rejects.toThrow("read-only");
    await expect(db.query("insert into encounter_logs(student_id,offering_id,staff_user_id,occurred_on,summary) values($1,$2,$3,'2025-02-01','Late')", [studentId,offeringId,adminId])).rejects.toThrow("cancelled");
    await expect(db.query("insert into finance_records(student_id,term_id,expected_amount_pence) values($1,$2,0)", [studentId,termId])).rejects.toThrow("cancelled");
    const session = randomUUID();
    await db.query("insert into attendance_sessions(id,term_id,session_date,starts_at,ends_at,location) values($1,$2,'2025-02-01','09:00','17:00','Room')", [session,termId]);
    await expect(db.query("insert into expected_attendance(session_id,student_id) values($1,$2)", [session,studentId])).rejects.toThrow("cancelled");
    expect(await scalar("select read_student_attendance($1) value", [studentId])).toEqual([]);
  });
  it("recalculates other practical modules and preserves the cancelled snapshot", async () => {
    await db.query("update course_modules set mode='practical' where id=$1", [moduleId]);
    await plan({ practical_pass_mark: 50 }); await adopt();
    await manageEnrolment({ attendance_days: 2 });
    const peerModule = randomUUID(); const peerOffering = randomUUID(); const peer = randomUUID();
    await db.query("insert into course_modules(id,code,title,mode) values($1::uuid,$1::text,'Peer','practical')", [peerModule]);
    await scalar("select save_module_assessment_plan($1,null) value", [JSON.stringify({ module_id: peerModule, theory_scheme: "mcq", theory_pass_mark: 50, practical_pass_mark: 50, reason: "Reviewed" })]);
    await db.query("insert into module_offerings(id,module_id,term_id,price_pence,capacity) values($1,$2,$3,100,10)", [peerOffering,peerModule,termId]);
    await db.query("insert into enrolments(id,student_id,offering_id,attendance_days_required_override) values($1,$2,$3,1)", [peer,studentId,peerOffering]);
    const projection = () => scalar<AssessmentEvaluation>("select assessment_projection value from enrolments where id=$1", [peer]);
    expect((await projection()).attendance_required).toBe(3);
    await cancel();
    expect((await projection()).attendance_required).toBe(1);
    expect((await financeSnapshot()).terms[0].suggestedAmountPence).toBe(100);
    const history = await recordedCount("enrolment_assessment_history");
    await db.query("update module_offerings set presentation_required=true where id=$1", [offeringId]);
    expect(await recordedCount("enrolment_assessment_history")).toBe(history);
    const session = randomUUID();
    await db.query("insert into attendance_sessions(id,term_id,session_date,starts_at,ends_at,location) values($1,$2,'2025-02-01','09:00','17:00','Room')", [session,termId]);
    await db.query("insert into attendance_records(session_id,student_id,status) values($1,$2,'attended')", [session,studentId]);
    expect((await projection()).attendance_actual).toBe(1);
    expect(await recordedCount("enrolment_assessment_history")).toBe(history);
  });
});

describe("student enrolment workspace", () => {
  it("creates a teaching enrolment with the current reviewed plan, no scores or automatic attendance, and rejects retries", async () => {
    const newStudent = randomUUID();
    await db.query("insert into students(id,temporary_id,first_name,last_name,email,programme) values($1::uuid,$1::text,'New','Student','new@example.test','pgcert')", [newStudent]);
    const workspace = await scalar<EnrolmentWorkspace>("select read_student_enrolments($1) value", [newStudent]);
    const offering = workspace.offerings.find(row => row.id === offeringId)!;
    const newEnrolment = randomUUID();
    const input = { type: "CreateModuleEnrolment", enrolment_id: newEnrolment, student_id: newStudent, offering_id: offeringId, offering_token: offering.token, attendance_days: null, presentation_required: null };
    const result = await command(input, 0);
    expect(result.assessment.plan.id).toBe(planId);
    expect(result.assessment.awarded_credits).toBe(0);
    expect(result.assessment.components.theory.attempt_count).toBe(0);
    expect(await scalar<number>("select count(*)::int value from expected_attendance where student_id=$1", [newStudent])).toBe(0);
    await expect(command(input, 0)).rejects.toThrow("already exists");
    await expect(command({ ...input, enrolment_id: randomUUID() }, 0)).rejects.toThrow("already exists");
  });
  it("rejects creation against unreviewed or changed offering configuration", async () => {
    const offering = (await enrolmentWorkspace()).enrolments[0].offering;
    const input = { type: "CreateModuleEnrolment", enrolment_id: randomUUID(), student_id: studentId, offering_id: offeringId, offering_token: offering.token, attendance_days: null, presentation_required: null };
    await db.query("update module_offerings set presentation_required=true where id=$1", [offeringId]);
    await expect(command(input, 0)).rejects.toThrow("configuration changed");
    await db.query("update course_modules set assessment_plan_id=null where id=$1", [moduleId]);
    try { await expect(command(input, 0)).rejects.toThrow("Review the module assessment plan"); }
    finally { await db.query("update course_modules set assessment_plan_id=$1 where id=$2", [planId,moduleId]); }
  });
  it("supports reasoned requirement changes and clearing in database live mode without reopening legacy outcome fields", async () => {
    await db.query("update course_modules set mode='practical' where id=$1", [moduleId]);
    await plan({ practical_pass_mark: 50 }); await adopt();
    await db.query("update module_offerings set presentation_required=true where id=$1", [offeringId]);
    await command(score(70)); await command(score(75, "practical"));
    await command({ type: "SetAssessmentOverride", kind: "credits", value: 5 });
    await db.exec("update assessment_rollout set mode='live'");
    try {
      expect((await evaluate()).effective_status).toBe("Fail");
      const passed = await manageEnrolment();
      expect(passed.assessment).toMatchObject({ effective_status: "Pass", attendance_required: 0, presentation_pending: false, awarded_credits: 5 });
      expect(passed.assessment.plan.id).toBe(planId);
      const restored = await manageEnrolment({ attendance_days: null, presentation_required: null });
      expect(restored.assessment).toMatchObject({ effective_status: "Fail", attendance_required: 3, presentation_pending: true, awarded_credits: 5 });
      expect(restored.pass_reversed).toBe(true);
      expect(await scalar<number>("select count(*)::int value from module_assessment_attempt_revisions where attempt_id in (select id from module_assessment_attempts where enrolment_id=$1)", [enrolmentId])).toBe(2);
      await expect(db.query("update enrolments set status='completed' where id=$1", [enrolmentId])).rejects.toThrow("read-only");
    } finally { await db.exec("update assessment_rollout set mode='shadow'"); }
  });
  it("recalculates peer modules for requirements and defer/abandon/resume without clearing overrides", async () => {
    await db.query("update course_modules set mode='practical' where id=$1", [moduleId]);
    await plan({ practical_pass_mark: 50 }); await adopt();
    await manageEnrolment({ attendance_days: 1 });
    const secondModule = randomUUID(); const secondOffering = randomUUID(); const secondEnrolment = randomUUID();
    await db.query("insert into course_modules(id,code,title,mode) values($1::uuid,$1::text,'Peer practical','practical')", [secondModule]);
    await scalar("select save_module_assessment_plan($1,null) value", [JSON.stringify({ module_id: secondModule, theory_scheme: "mcq", theory_pass_mark: 50, practical_pass_mark: 50, reason: "Reviewed" })]);
    await db.query("insert into module_offerings(id,module_id,term_id,price_pence,capacity) values($1,$2,$3,0,10)", [secondOffering,secondModule,termId]);
    await db.query("insert into enrolments(id,student_id,offering_id,attendance_days_required_override) values($1,$2,$3,1)", [secondEnrolment,studentId,secondOffering]);
    const projection = () => scalar<AssessmentEvaluation>("select assessment_projection value from enrolments where id=$1", [secondEnrolment]);
    expect((await projection()).attendance_required).toBe(2);
    await manageEnrolment({ attendance_days: 0 });
    expect((await projection()).attendance_required).toBe(1);
    await manageEnrolment({ attendance_days: 2 });
    const revision = (await projection()).revision;
    await command({ type: "SetEnrolmentDisposition", disposition: "Module deferred" });
    expect((await projection()).attendance_required).toBe(1);
    expect((await projection()).revision).toBeGreaterThan(revision);
    await command({ type: "SetEnrolmentDisposition", disposition: "Abandoned" });
    expect((await evaluate()).disposition).toBe("Abandoned");
    await command({ type: "ClearEnrolmentDisposition" });
    expect((await projection()).attendance_required).toBe(3);
    await expect(command({ type: "ClearEnrolmentDisposition" })).rejects.toThrow("no module participation");
  });
  it("preserves stale drafts against legacy requirement writes, configuration changes and wrong ownership", async () => {
    const row = (await enrolmentWorkspace()).enrolments[0];
    const input = { type: "SetEnrolmentRequirements", student_id: studentId, expected_token: row.token, attendance_days: 0, presentation_required: false };
    await db.query("update enrolments set attendance_days_required_override=4 where id=$1", [enrolmentId]);
    await expect(command(input, row.revision)).rejects.toThrow("Enrolment changed");
    const updated = (await enrolmentWorkspace()).enrolments[0];
    await expect(command({ ...input, expected_token: updated.token, student_id: randomUUID() }, updated.revision)).rejects.toThrow("does not belong");
    await db.query("update module_offerings set presentation_required=true where id=$1", [offeringId]);
    await expect(command({ ...input, expected_token: updated.token }, updated.revision)).rejects.toThrow("Enrolment changed");
  });
  it.each([{ attendance_days: -1 }, { attendance_days: 1.5 }, { attendance_days: "0" }, { presentation_required: "false" }, { pass_mark: 1 }, { assessment_plan_id: randomUUID() }, { status: "Pass" }, { reason: " " }])("rejects invalid fields rather than accepting global plans or legacy outcomes: %j", async fields => {
    await expect(manageEnrolment(fields)).rejects.toThrow();
  });
  it("blocks removal based on calculated history even without a visible score", async () => {
    const row = (await enrolmentWorkspace()).enrolments[0];
    expect(row.removalReasons).toContain("Calculated assessment history is retained, even when no exam score has been entered.");
    await expect(command({ type: "RemoveModuleEnrolment", student_id: studentId, expected_token: row.token, confirmed: true }, row.revision)).rejects.toThrow("Cannot remove");
    expect((await evaluate()).components.theory.attempt_count).toBe(0);
  });
  it("removes only confirmed genuinely unused legacy enrolments with atomic audit", async () => {
    const legacyModule = randomUUID(); const legacyOffering = randomUUID(); const legacyEnrolment = randomUUID();
    await db.query("insert into course_modules(id,code,title,mode) values($1::uuid,$1::text,'Legacy','online')", [legacyModule]);
    await db.query("insert into module_offerings(id,module_id,term_id,price_pence,capacity) values($1,$2,$3,0,10)", [legacyOffering,legacyModule,termId]);
    await db.query("insert into enrolments(id,student_id,offering_id) values($1,$2,$3)", [legacyEnrolment,studentId,legacyOffering]);
    const row = (await enrolmentWorkspace()).enrolments.find(candidate => candidate.id === legacyEnrolment)!;
    expect(row.removalReasons).toEqual([]);
    const input = { type: "RemoveModuleEnrolment", enrolment_id: legacyEnrolment, student_id: studentId, expected_token: row.token, confirmed: true };
    await expect(command({ ...input, confirmed: false }, row.revision)).rejects.toThrow("Confirm removal");
    await db.exec("create function fail_removal_audit() returns trigger language plpgsql as $$ begin raise exception 'Audit unavailable'; end; $$; create trigger fail_removal_audit before insert on audit_events for each row execute function fail_removal_audit();");
    try { await expect(command(input, row.revision)).rejects.toThrow("Audit unavailable"); }
    finally { await db.exec("drop trigger fail_removal_audit on audit_events; drop function fail_removal_audit();"); }
    expect(await scalar<number>("select count(*)::int value from enrolments where id=$1", [legacyEnrolment])).toBe(1);
    await command(input, row.revision);
    expect(await scalar<number>("select count(*)::int value from enrolments where id=$1", [legacyEnrolment])).toBe(0);
    expect(await scalar<number>("select count(*)::int value from audit_events where entity_id=$1 and action='assessment.RemoveModuleEnrolment'", [legacyEnrolment])).toBe(1);
    await db.query("delete from module_offerings where id=$1", [legacyOffering]);
    await db.query("delete from course_modules where id=$1", [legacyModule]);
  });
  it("rolls back requirement changes, peer recalculations and creation when auditing fails", async () => {
    const before = await enrolmentWorkspace();
    const newStudent = randomUUID(); const newEnrolment = randomUUID();
    await db.query("insert into students(id,temporary_id,first_name,last_name,email,programme) values($1::uuid,$1::text,'Rollback','Student','rollback@example.test','pgcert')", [newStudent]);
    await db.exec("create function fail_enrolment_audit() returns trigger language plpgsql as $$ begin raise exception 'Audit unavailable'; end; $$; create trigger fail_enrolment_audit before insert on audit_events for each row execute function fail_enrolment_audit();");
    try {
      await expect(manageEnrolment()).rejects.toThrow("Audit unavailable");
      await expect(command({ type: "SetEnrolmentDisposition", disposition: "Abandoned" })).rejects.toThrow("Audit unavailable");
      await expect(command({ type: "CreateModuleEnrolment", enrolment_id: newEnrolment, student_id: newStudent, offering_id: offeringId, offering_token: before.enrolments[0].offering.token, attendance_days: null, presentation_required: null }, 0)).rejects.toThrow("Audit unavailable");
    } finally { await db.exec("drop trigger fail_enrolment_audit on audit_events; drop function fail_enrolment_audit();"); }
    expect(await enrolmentWorkspace()).toEqual(before);
    expect(await scalar<number>("select count(*)::int value from enrolments where id=$1", [newEnrolment])).toBe(0);
  });
  it("denies teachers, anonymous actors, inactive administrators and direct helper access", async () => {
    const row = (await enrolmentWorkspace()).enrolments[0];
    for (const actor of [teacherId, ""]) {
      await db.query("select set_config('test.actor',$1,false)", [actor]);
      await expect(enrolmentWorkspace()).rejects.toThrow("administrator");
      await expect(command({ type: "SetEnrolmentRequirements", student_id: studentId, expected_token: row.token, attendance_days: 0, presentation_required: false }, row.revision)).rejects.toThrow("administrator");
      await expect(command({ type: "RemoveModuleEnrolment", student_id: studentId, expected_token: row.token, confirmed: true }, row.revision)).rejects.toThrow("administrator");
      await expect(command({ type: "CreateModuleEnrolment", student_id: studentId, offering_id: offeringId, offering_token: row.offering.token, attendance_days: null, presentation_required: null }, 0)).rejects.toThrow("administrator");
    }
    await db.query("select set_config('test.actor',$1,false)", [adminId]);
    await db.query("update staff_profiles set active=false where id=$1", [adminId]);
    try { await expect(enrolmentWorkspace()).rejects.toThrow("administrator"); }
    finally { await db.query("update staff_profiles set active=true where id=$1", [adminId]); }
    expect(await scalar<boolean>("select has_function_privilege('authenticated','student_enrolment_removal_reasons(uuid)','execute') value")).toBe(false);
    expect(await scalar<boolean>("select has_function_privilege('authenticated','execute_assessment_command_v4(jsonb,integer)','execute') value")).toBe(false);
  });
});

async function teachingOptions() { return scalar<TeachingOptions>("select read_student_teaching_options($1) value", [studentId]); }
async function teachingInput(kind = "observation", extra: Record<string, unknown> = {}) {
  const options = await teachingOptions(); const offering = options.offerings.find(row => row.id === offeringId)!;
  return { id: randomUUID(), student_id: studentId, offering_id: offeringId, offering_token: offering.token, occurred_on: "2025-03-01", kind,
    ...(kind === "observation" ? { summary: "Observed scan", concern_level: "watch" } : kind === "presentation" ? { presentation_type: "case_presentation", duration_minutes: 20, scores: Object.fromEntries(presentationRubricCriteria.map(criterion => [criterion.id, 4])), comments: "Reviewed presentation" } : {}), ...extra };
}
async function saveTeaching(input: Record<string, unknown>) { return scalar<{ id: string; kind: string }>("select create_student_teaching_record($1) value", [JSON.stringify(input)]); }
async function presentationInput(extra: Record<string, unknown> = {}) {
  const offering = (await teachingOptions()).presentations!.find(row => row.id === offeringId)!;
  return { id: randomUUID(), student_id: studentId, offering_id: offeringId, offering_token: offering.token, kind: "presentation",
    occurred_on: offering.event?.date ?? "2025-03-01", presentation_type: offering.event?.presentationType ?? "case_presentation",
    duration_minutes: offering.event?.durationMinutes ?? 20, scores: Object.fromEntries(presentationRubricCriteria.map(criterion => [criterion.id,4])), time_penalty: 0, comments: "Presentation feedback", ...extra };
}
async function presentationEdit(extra: Record<string, unknown> = {}) {
  const offering = (await teachingOptions()).presentations!.find(row => row.id === offeringId)!;
  return { id: offering.ownScore!.id, student_id: studentId, offering_id: offeringId, offering_token: offering.token, kind: "presentation",
    expected_revision: offering.ownScore!.revision, scores: offering.ownScore!.scores, time_penalty: 0, comments: "Edited feedback", ...extra };
}
async function editPresentation(input: Record<string, unknown>) {
  return scalar("select edit_student_presentation_score($1) value", [JSON.stringify(input)]);
}
async function teachingDefinition() {
  const definitionId = randomUUID();
  await db.query("insert into assessment_definitions(id,module_id,name,domains,score_min,score_max) values($1,$2,'Observed skill',$3,0,5)", [definitionId,moduleId,JSON.stringify([{ id: "image", label: "Image quality" }, { id: "interpret", label: "Interpretation" }])]);
  return (await teachingOptions()).definitions.find(row => row.id === definitionId)!;
}

async function protectCurrentTeaching(status = "planned") {
  await db.query("update enrolments set assessment_plan_id=null,status=$2::enrolment_status where id=$1", [enrolmentId,status]);
  await db.query("insert into assessment_historical_outcomes(enrolment_id,recorded_status,recorded_credits) values($1,$2,0)", [enrolmentId,status]);
}

describe("teacher calendar plans", () => {
  let sessionId: string;
  let nextSessionId: string;
  async function options() { return scalar<import("../teaching-plans").TeachingPlanOptions>("select read_student_teaching_plans($1) value", [studentId]); }
  async function input(extra: Record<string, unknown> = {}) { return { studentId, offeringId, token: (await options()).token, kind: "attendance", sessionId, fromSessionId: null, expected: true, ...extra }; }
  async function save(value: Record<string, unknown>) { return scalar("select save_student_teaching_plan($1) value", [JSON.stringify(value)]); }
  beforeEach(async () => {
    await db.query("update terms set status='active' where id=$1", [termId]);
    await db.query("update module_offerings set presentation_required=true where id=$1", [offeringId]);
    sessionId = randomUUID(); nextSessionId = randomUUID();
    await db.query("update course_modules set mode='practical' where id=$1", [moduleId]);
    await plan({ practical_pass_mark: 50 }); await adopt();
    for (const session of [sessionId,nextSessionId]) await db.query("insert into attendance_sessions(id,term_id,session_date,starts_at,ends_at,location) values($1,$2,'2099-03-01','09:00','17:00','Room')", [session,termId]);
    await db.query("select set_config('test.actor',$1,false)", [teacherId]);
  });
  it("plans, moves and cancels shared expectations without recording attendance", async () => {
    await save(await input());
    expect((await options()).sessions.find(session => session.id === sessionId)?.expected).toBe(true);
    await save(await input({ sessionId: nextSessionId, fromSessionId: sessionId }));
    expect((await options()).sessions.find(session => session.id === sessionId)?.expected).toBe(false);
    await save(await input({ sessionId: nextSessionId, expected: false }));
    expect(await scalar<number>("select count(*)::int value from attendance_records where student_id=$1", [studentId])).toBe(0);
    expect(await scalar<number>("select count(*)::int value from expected_attendance where student_id=$1", [studentId])).toBe(0);
    expect(await scalar<number>("select count(*)::int value from audit_events where entity_id=$1 and action='teaching.plan_saved'", [studentId])).toBe(3);
  });
  it("keeps presentation plans separate from expectations and completion", async () => {
    await save(await input());
    await save(await input({ kind: "presentation" }));
    expect((await evaluate()).presentation_pending).toBe(true);
    expect((await options()).offerings[0].plannedSessionId).toBe(sessionId);
    await save(await input({ kind: "presentation", sessionId: nextSessionId }));
    await save(await input({ kind: "presentation", sessionId: null }));
    expect((await options()).offerings[0]).toMatchObject({ plannedSessionId: null, planRevision: 3 });
    expect((await options()).sessions.find(session => session.id === sessionId)?.expected).toBe(true);
    expect(await scalar<number>("select count(*)::int value from presentation_scores where student_id=$1", [studentId])).toBe(0);
  });
  it("rejects stale and duplicate retries", async () => {
    const pending = await input(); await save(pending);
    await expect(save(pending)).rejects.toThrow("changed");
    await expect(save(await input())).rejects.toThrow("already saved");
  });
  it("rejects stale calendar and administrator expectation changes", async () => {
    const pending = await input();
    await db.query("update attendance_sessions set location='Updated room' where id=$1", [sessionId]);
    await expect(save(pending)).rejects.toThrow("changed");
    const next = await input();
    await db.query("insert into expected_attendance(session_id,student_id) values($1,$2)", [sessionId,studentId]);
    await expect(save(next)).rejects.toThrow("changed");
  });
  it("does not clear actual attendance or its expectations", async () => {
    await save(await input());
    await db.query("insert into attendance_records(session_id,student_id,status) values($1,$2,'attended')", [sessionId,studentId]);
    await expect(save(await input({ expected: false }))).rejects.toThrow("Recorded attendance");
    expect((await options()).sessions.find(session => session.id === sessionId)?.expected).toBe(true);
  });
  it.each(["closed term","inactive module","inactive student","passed","deferred","abandoned"])("blocks %s after the draft opens", async state => {
    const pending = await input();
    if (state === "closed term") await db.query("update terms set status='closed' where id=$1", [termId]);
    if (state === "inactive module") await db.query("update course_modules set active=false where id=$1", [moduleId]);
    if (state === "inactive student") await db.query("update students set status='withdrawn' where id=$1", [studentId]);
    if (["passed","deferred","abandoned"].includes(state)) {
      await db.query("select set_config('test.actor',$1,false)", [adminId]);
      await command(state === "passed" ? { type: "SetAssessmentOverride", kind: "status", value: "Pass" } : { type: "SetEnrolmentDisposition", disposition: state === "deferred" ? "Module deferred" : "Abandoned" });
    }
    await expect(save(pending)).rejects.toThrow();
  });
  it("allows Fail but blocks a completed presentation plan", async () => {
    await db.query("select set_config('test.actor',$1,false)", [adminId]); await command(score(30));
    await save(await input({ kind: "presentation" }));
    await saveTeaching(await presentationInput());
    expect((await evaluate()).effective_status).toBe("Fail");
    expect((await options()).offerings[0].canPresent).toBe(false);
    await expect(save(await input({ kind: "presentation", sessionId: nextSessionId }))).rejects.toThrow("complete");
    await save(await input());
  });
  it("rejects non-teaching callers and payload smuggling", async () => {
    const pending = await input();
    await expect(save({ ...pending, staff_user_id: adminId })).rejects.toThrow("Invalid");
    await expect(save({ ...pending, kind: null })).rejects.toThrow("Invalid");
    await expect(save({ ...pending, kind: "presentation", expected: false })).rejects.toThrow("cannot change attendance");
    await db.query("select set_config('test.actor','',false)");
    await expect(save(pending)).rejects.toThrow("staff required");
    await expect(options()).rejects.toThrow("staff required");
  });
  it("keeps direct mutation and private helper grants closed", async () => {
    for (const role of ["anon","authenticated","service_role"]) {
      expect(await scalar<boolean>("select has_table_privilege($1,'presentation_plans','INSERT') value", [role])).toBe(false);
      expect(await scalar<boolean>("select has_function_privilege($1,'student_teaching_plan_options(uuid)','EXECUTE') value", [role])).toBe(false);
    }
  });
  it("preserves two independent module plans on one calendar date", async () => {
    await save(await input({ kind: "presentation" }));
    const secondModule = randomUUID(), secondOffering = randomUUID(), secondEnrolment = randomUUID();
    await db.query("select set_config('test.actor',$1,false)", [adminId]);
    await db.query("insert into course_modules(id,code,title,mode) values($1::uuid,$1::text,'Second teaching module','practical')", [secondModule]);
    await scalar("select save_module_assessment_plan($1,null) value", [JSON.stringify({ module_id: secondModule, theory_scheme: "mcq", theory_pass_mark: 50, practical_pass_mark: 50, reason: "Reviewed plan" })]);
    await db.query("insert into module_offerings(id,module_id,term_id,price_pence,capacity,presentation_required) values($1,$2,$3,0,10,true)", [secondOffering,secondModule,termId]);
    await db.query("insert into enrolments(id,student_id,offering_id) values($1,$2,$3)", [secondEnrolment,studentId,secondOffering]);
    await save(await input({ kind: "presentation", offeringId: secondOffering }));
    await save(await input({ kind: "presentation", sessionId: null }));
    expect((await options()).offerings.find(offering => offering.id === secondOffering)?.plannedSessionId).toBe(sessionId);
  });
  it("retains ownership and calendar term identity once presentation intent is recorded", async () => {
    await save(await input({ kind: "presentation" }));
    await expect(db.query("update enrolments set student_id=$2 where id=$1", [enrolmentId,legacyPresentationStudent])).rejects.toThrow("ownership");
    await expect(db.query("update attendance_sessions set term_id=$2 where id=$1", [sessionId,legacyPresentationTerm])).rejects.toThrow("Cancel presentation plans");
    await expect(db.query("update module_offerings set term_id=$2 where id=$1", [offeringId,legacyPresentationTerm])).rejects.toThrow("module and term");
  });
  it("rejects past destinations and sessions from a different term", async () => {
    await db.query("update attendance_sessions set session_date='2020-01-01' where id=$1", [sessionId]);
    await expect(save(await input())).rejects.toThrow("future teaching date");
    await db.query("update attendance_sessions set term_id=$2 where id=$1", [nextSessionId,legacyPresentationTerm]);
    await expect(save(await input({ sessionId: nextSessionId }))).rejects.toThrow("existing date");
  });
  it.each([false,true])("does not offer another presentation when earlier evidence carries into a repeat enrolment (protected legacy: %s)", async protectedLegacy => {
    await db.exec("begin");
    try {
      await saveTeaching(await presentationInput());
      await db.query("select set_config('test.actor',$1,false)", [adminId]); await command(score(30));
      const nextTerm = randomUUID(), nextOffering = randomUUID(), nextEnrolment = randomUUID();
      await db.query("insert into terms(id,name,starts_on,ends_on,status) values($1::uuid,$1::text,'2025-09-01','2025-12-31','active')", [nextTerm]);
      await db.query("insert into module_offerings(id,module_id,term_id,price_pence,capacity,presentation_required) values($1,$2,$3,0,10,true)", [nextOffering,moduleId,nextTerm]);
      await db.query("insert into enrolments(id,student_id,offering_id) values($1,$2,$3)", [nextEnrolment,studentId,nextOffering]);
      if (protectedLegacy) {
        enrolmentId = nextEnrolment;
        await protectCurrentTeaching();
      }
      expect((await options()).offerings.find(offering => offering.id === nextOffering)?.canPresent).toBe(false);
      expect((await teachingOptions()).presentations!.some(offering => offering.id === nextOffering)).toBe(false);
    } finally { await db.exec("rollback"); }
  });
  it("allows attendance and presentation planning for protected current enrolments without an exam plan", async () => {
    await db.exec("begin");
    try {
      await protectCurrentTeaching();
      expect((await options()).offerings[0].canPresent).toBe(true);
      await save(await input());
      await save(await input({ kind: "presentation" }));
      expect((await options()).offerings[0].plannedSessionId).toBe(sessionId);
      expect((await options()).sessions.find(session => session.id === sessionId)?.expected).toBe(true);
      expect((await evaluate()).effective_status).toBe("Planned");
      expect(await scalar<number>("select count(*)::int value from attendance_records where student_id=$1", [studentId])).toBe(0);
    } finally { await db.exec("rollback"); }
  });
});

describe("presentation scoring foundation", () => {
  beforeEach(async () => {
    await db.query("update terms set status='active' where id=$1", [termId]);
  });
  it("links only unambiguous legacy groups without changing score values or academic history", async () => {
    expect(await scalar("select jsonb_agg(to_jsonb(score)-array['event_id','time_penalty','revision'] order by id) value from presentation_scores score where student_id=$1", [legacyPresentationStudent])).toEqual(legacyPresentationRows);
    expect(await scalar<number>("select count(*)::int value from presentation_scores where student_id=$1 and event_id is not null", [legacyPresentationStudent])).toBe(2);
    expect(await scalar<number>("select count(distinct event_id)::int value from presentation_scores where student_id=$1", [legacyPresentationStudent])).toBe(1);
    expect(await scalar<number>("select count(*)::int value from presentation_scores where student_id=$1 and time_penalty=0 and revision=1 and total_score=37", [legacyPresentationStudent])).toBe(8);
  });
  it("reports exact rubric-key failures and legacy conflicts without modifying the audited records", async () => {
    async function report() {
      const results = await db.exec(readFileSync("supabase/checks/presentation-preflight.sql", "utf8"));
      return JSON.parse(String(results.find(result => result.rows[0]?.report)!.rows[0].report)) as Record<string, number>;
    }
    const before = await report();
    expect(before.duplicate_author_groups).toBeGreaterThanOrEqual(1);
    expect(before.conflicting_metadata_groups).toBeGreaterThanOrEqual(1);
    expect(before.incomplete_metadata_groups).toBeGreaterThanOrEqual(1);
    expect(before.legacy_total_differences).toBeGreaterThanOrEqual(8);
    const rubric = Object.fromEntries(presentationRubricCriteria.map(criterion => [criterion.id,4]));
    delete rubric[presentationRubricCriteria[0].id]; rubric.unknown = 4;
    await db.query("insert into presentation_scores(student_id,offering_id,staff_user_id,occurred_on,scores,total_score) values($1,$2,$3,'2025-03-01',$4,40)", [studentId,offeringId,adminId,JSON.stringify(rubric)]);
    const snapshot = await scalar("select jsonb_agg(to_jsonb(score)) value from presentation_scores score where student_id=$1", [studentId]);
    expect((await report()).invalid_rubrics).toBe(before.invalid_rubrics+1);
    expect(await scalar("select jsonb_agg(to_jsonb(score)) value from presentation_scores score where student_id=$1", [studentId])).toEqual(snapshot);
  });
  it("keeps ambiguous legacy evidence readable but blocks ordinary scoring instead of choosing or merging it", async () => {
    await db.query("update terms set status='active' where id=$1", [legacyPresentationTerm]);
    try {
      const options = await scalar<TeachingOptions>("select read_student_teaching_options($1) value", [legacyPresentationStudent]);
      expect(options.presentations!.map(row => row.id)).toEqual([legacyPresentationOfferings[0]]);
      expect(options.offerings).toHaveLength(4);
      const current = options.presentations![0];
      expect(current.ownScore).toMatchObject({ requiresReview: true, totalScore: 37 });
      await expect(editPresentation({ id: current.ownScore!.id, kind: "presentation", student_id: legacyPresentationStudent,
        offering_id: current.id, offering_token: current.token, expected_revision: 1, scores: current.ownScore!.scores,
        time_penalty: 0, comments: "Comments-only edit must not change a legacy total" })).rejects.toThrow("needs reconciliation");
      await expect(saveTeaching({ ...await presentationInput(), student_id: legacyPresentationStudent, offering_id: legacyPresentationOfferings[1] })).rejects.toThrow("unreconciled");
    } finally { await db.query("update terms set status='closed' where id=$1", [legacyPresentationTerm]); }
  });
  it("retains one event and separate assessor scores after the first submission makes the enrolment Pass", async () => {
    await db.query("update course_modules set mode='practical' where id=$1", [moduleId]);
    await plan({ practical_pass_mark: 50 }); await adopt();
    await db.query("update enrolments set attendance_days_required_override=0 where id=$1", [enrolmentId]);
    await db.query("update module_offerings set presentation_required=true where id=$1", [offeringId]);
    await command(score(70)); await command(score(70,"practical"));
    const first = await saveTeaching(await presentationInput({ time_penalty: 3 }));
    expect((await evaluate()).effective_status).toBe("Pass");
    expect((await teachingOptions()).offerings).toEqual([]);
    const firstRow = await scalar("select to_jsonb(score) value from presentation_scores score where id=$1", [first.id]);
    await db.query("select set_config('test.actor',$1,false)", [teacherId]);
    expect((await teachingOptions()).presentations![0].ownScore).toBeNull();
    const second = await saveTeaching(await presentationInput({ time_penalty: 40 }));
    expect(await scalar("select total_score value from presentation_scores where id=$1", [second.id])).toBe(0);
    expect(await scalar<number>("select count(distinct event_id)::int value from presentation_scores where student_id=$1", [studentId])).toBe(1);
    expect(await scalar("select to_jsonb(score) value from presentation_scores score where id=$1", [first.id])).toEqual(firstRow);
    expect((await evaluate()).components.theory).toMatchObject({ score: 70, attempt_count: 1 });
    const edit = await presentationEdit({ time_penalty: 5 });
    expect(await editPresentation(edit)).toMatchObject({ id: second.id, revision: 2 });
    expect(await scalar("select total_score value from presentation_scores where id=$1", [second.id])).toBe(35);
    await expect(editPresentation(edit)).rejects.toThrow("already saved");
    expect(await scalar("select metadata->'before'->>'total_score' value from audit_events where action='teaching.presentation_edited' and entity_id=$1", [second.id])).toBe("0");
  });
  it("returns the original author submission for duplicate and lost-response retries without a second audit or score", async () => {
    const draft = await presentationInput();
    const saved = await saveTeaching(draft);
    expect(await saveTeaching(draft)).toMatchObject({ id: saved.id, status: "duplicate" });
    expect(await saveTeaching(await presentationInput())).toMatchObject({ id: saved.id, status: "duplicate" });
    expect(await scalar<number>("select count(*)::int value from presentation_scores where student_id=$1", [studentId])).toBe(1);
    expect(await scalar<number>("select count(*)::int value from audit_events where entity_id=$1", [saved.id])).toBe(1);
  });
  it("rejects an administrator editing another author's submission and does not disclose peer drafts in options", async () => {
    await db.query("select set_config('test.actor',$1,false)", [teacherId]);
    await saveTeaching(await presentationInput());
    const edit = await presentationEdit();
    await db.query("select set_config('test.actor',$1,false)", [adminId]);
    expect((await teachingOptions()).presentations![0].ownScore).toBeNull();
    await expect(editPresentation(edit)).rejects.toThrow("original author");
  });
  it("rejects a concurrent first-scorer snapshot and metadata changes without creating another event", async () => {
    const stale = await presentationInput();
    await saveTeaching(await presentationInput());
    await db.query("select set_config('test.actor',$1,false)", [teacherId]);
    await expect(saveTeaching(stale)).rejects.toThrow("details changed");
    for (const extra of [{ occurred_on: "2025-03-02" }, { presentation_type: "journal_club" }, { duration_minutes: 21 }]) {
      await expect(saveTeaching(await presentationInput(extra))).rejects.toThrow("existing presentation date");
    }
    expect(await scalar<number>("select count(*)::int value from presentation_events where enrolment_id=$1", [enrolmentId])).toBe(1);
  });
  it("never widens Pass eligibility for new events, encounters or formative records", async () => {
    const draft = await presentationInput();
    const observation = await teachingInput();
    await command(score(70));
    expect((await evaluate()).effective_status).toBe("Pass");
    expect((await teachingOptions()).presentations).toEqual([]);
    await expect(saveTeaching(draft)).rejects.toThrow("unavailable");
    await expect(saveTeaching(observation)).rejects.toThrow("current active teaching term");
  });
  it("keeps same-day presentations for two modules separate", async () => {
    const first = await saveTeaching(await presentationInput());
    const secondModule = randomUUID(), secondOffering = randomUUID();
    await db.query("insert into course_modules(id,code,title,mode) values($1::uuid,$1::text,'Second module','online')", [secondModule]);
    await scalar("select save_module_assessment_plan($1::jsonb,null) value", [JSON.stringify({ module_id: secondModule, theory_scheme: "mcq", theory_pass_mark: 50, reason: "Reviewed second module" })]);
    await db.query("insert into module_offerings(id,module_id,term_id,price_pence,capacity) values($1,$2,$3,0,20)", [secondOffering,secondModule,termId]);
    await db.query("insert into enrolments(student_id,offering_id) values($1,$2)", [studentId,secondOffering]);
    const secondOption = (await teachingOptions()).presentations!.find(row => row.id===secondOffering)!;
    const second = await saveTeaching({ ...await presentationInput(), offering_id: secondOffering, offering_token: secondOption.token });
    expect(first.id).not.toBe(second.id);
    expect(await scalar<number>("select count(distinct event_id)::int value from presentation_scores where student_id=$1 and occurred_on='2025-03-01'", [studentId])).toBe(2);
  });
  it("does not create an event for accepted carryover or unlock the closed original event", async () => {
    await db.query("update course_modules set mode='practical' where id=$1", [moduleId]);
    await plan({ practical_pass_mark: 50 }); await adopt();
    await db.query("update module_offerings set presentation_required=true where id=$1", [offeringId]);
    await command(score(30));
    await saveTeaching(await presentationInput());
    const originalEdit = await presentationEdit();
    await db.query("update terms set status='closed' where id=$1", [termId]);
    const laterTerm = randomUUID(), laterOffering = randomUUID(), laterEnrolment = randomUUID();
    await db.query("insert into terms(id,name,starts_on,ends_on,status) values($1::uuid,$1::text,'2026-01-01','2026-06-01','active')", [laterTerm]);
    await db.query("insert into module_offerings(id,module_id,term_id,price_pence,capacity,presentation_required) values($1,$2,$3,0,20,true)", [laterOffering,moduleId,laterTerm]);
    await db.query("insert into enrolments(id,student_id,offering_id) values($1,$2,$3)", [laterEnrolment,studentId,laterOffering]);
    expect(await scalar<AssessmentEvaluation>("select read_enrolment_assessment($1) value", [laterEnrolment])).toMatchObject({ presentation_pending: false });
    expect((await teachingOptions()).presentations).toEqual([]);
    await expect(editPresentation(originalEdit)).rejects.toThrow("unavailable");
    await expect(saveTeaching({ ...originalEdit, id: randomUUID(), offering_id: laterOffering, expected_revision: undefined, occurred_on: "2026-03-01", duration_minutes: 20, presentation_type: "case_presentation" })).rejects.toThrow("unavailable");
  });
  it.each(["Abandoned","Module deferred","Assessment deferred"])("keeps existing presentation edits blocked for %s even with an event", async status => {
    await saveTeaching(await presentationInput());
    const edit = await presentationEdit();
    await command({ type: "SetAssessmentOverride", kind: "status", value: status });
    expect((await teachingOptions()).presentations).toEqual([]);
    await expect(editPresentation(edit)).rejects.toThrow("unavailable");
  });
  it("does not let a Pass override bypass an explicit disposition or assessment deferral", async () => {
    await saveTeaching(await presentationInput());
    const edit = await presentationEdit();
    await command({ type: "SetEnrolmentDisposition", disposition: "Abandoned" });
    await command({ type: "SetAssessmentOverride", kind: "status", value: "Pass" });
    await expect(editPresentation(edit)).rejects.toThrow("unavailable");
    await command({ type: "ClearEnrolmentDisposition" });
    await command({ type: "DeferAssessment", component: "theory", note: "Assessment postponed" });
    await expect(editPresentation(edit)).rejects.toThrow("unavailable");
  });
  it("rejects cancelled owning enrolments without deleting their presentation evidence", async () => {
    const saved = await saveTeaching(await presentationInput());
    const edit = await presentationEdit();
    await db.query("insert into enrolment_cancellations(enrolment_id,actor_id,reason,before_record) select id,$2,'Synthetic cancellation',to_jsonb(enrolment) from enrolments enrolment where id=$1", [enrolmentId,adminId]);
    expect((await teachingOptions()).presentations).toEqual([]);
    await expect(editPresentation(edit)).rejects.toThrow("unavailable");
    expect(await scalar("select total_score value from presentation_scores where id=$1", [saved.id])).toBe(40);
  });
  it("enforces immutable shared metadata and event/author uniqueness at the table boundary", async () => {
    const saved = await saveTeaching(await presentationInput());
    await expect(db.query("update presentation_scores set occurred_on='2025-03-02' where id=$1", [saved.id])).rejects.toThrow("metadata must match");
    await expect(db.query("update presentation_scores set staff_user_id=$2 where id=$1", [saved.id,teacherId])).rejects.toThrow("ownership");
    await expect(db.query("update presentation_events set duration_minutes=21 where enrolment_id=$1", [enrolmentId])).rejects.toThrow();
    await expect(db.query("update enrolments set student_id=$2 where id=$1", [enrolmentId,legacyPresentationStudent])).rejects.toThrow("cannot be reassigned");
    await expect(db.query("update module_offerings set term_id=$2 where id=$1", [offeringId,legacyPresentationTerm])).rejects.toThrow("cannot be reassigned");
    await expect(db.query("insert into presentation_scores(student_id,offering_id,staff_user_id,event_id,occurred_on,presentation_type,duration_minutes,scores,total_score) select student_id,offering_id,staff_user_id,event_id,occurred_on,presentation_type,duration_minutes,scores,total_score from presentation_scores where id=$1", [saved.id])).rejects.toThrow("presentation_scores_event_author");
  });
  it.each([null,"",-1,1.5,41,"3",true])("rejects invalid time penalties without partial evidence: %j", async time_penalty => {
    await expect(saveTeaching(await presentationInput({ time_penalty }))).rejects.toThrow("Time penalty");
    expect(await scalar<number>("select count(*)::int value from presentation_events where enrolment_id=$1", [enrolmentId])).toBe(0);
  });
  it.each([{ scores: {} },{ scores: { wrong: 4 } },{ total_score: 50 },{ staff_user_id: teacherId }])("rejects malformed or forged presentation commands: %j", async extra => {
    await expect(saveTeaching(await presentationInput(extra))).rejects.toThrow();
  });
  it("does not allow shared metadata edits or missing revision/penalty fields", async () => {
    await saveTeaching(await presentationInput());
    for (const extra of [{ occurred_on: "2025-03-02" },{ expected_revision: null },{ time_penalty: null },{ event_id: randomUUID() }]) {
      await expect(editPresentation(await presentationEdit(extra))).rejects.toThrow();
    }
  });
  it("invalidates open edits on term closure, inactive module or assessment changes", async () => {
    await saveTeaching(await presentationInput());
    const edit = await presentationEdit();
    await db.query("update terms set status='closed' where id=$1", [termId]);
    await expect(editPresentation(edit)).rejects.toThrow("unavailable");
    await db.query("update terms set status='active' where id=$1", [termId]);
    await db.query("update course_modules set active=false where id=$1", [moduleId]);
    await expect(editPresentation(edit)).rejects.toThrow("unavailable");
    await db.query("update course_modules set active=true where id=$1", [moduleId]);
    await command(score(30));
    await expect(editPresentation(edit)).rejects.toThrow("details changed");
  });
  it("rolls back score edits if auditing fails", async () => {
    await saveTeaching(await presentationInput());
    const edit = await presentationEdit({ time_penalty: 10 });
    await db.exec("create function fail_presentation_audit() returns trigger language plpgsql as $$ begin raise exception 'Audit unavailable'; end; $$; create trigger fail_presentation_audit before insert on audit_events for each row execute function fail_presentation_audit();");
    try { await expect(editPresentation(edit)).rejects.toThrow("Audit unavailable"); }
    finally { await db.exec("drop trigger fail_presentation_audit on audit_events; drop function fail_presentation_audit();"); }
    expect((await teachingOptions()).presentations![0].ownScore).toMatchObject({ revision: 1, timePenalty: 0, totalScore: 40 });
  });
  it("keeps private helpers, event mutations and score table writes inaccessible", async () => {
    for (const signature of ["guard_presentation_owner()","presentation_rubric_subtotal(jsonb)","save_student_presentation(jsonb,boolean)","student_presentation_offering(uuid,uuid)","read_student_teaching_options_v2(uuid)","create_student_teaching_record_v2(jsonb)"]) {
      expect(await scalar<boolean>("select has_function_privilege('authenticated',$1,'execute') value", [signature])).toBe(false);
    }
    for (const table of ["presentation_scores","presentation_events"]) for (const privilege of ["INSERT","UPDATE","DELETE"]) {
      expect(await scalar<boolean>("select has_table_privilege('authenticated',$1,$2) value", [table,privilege])).toBe(false);
    }
    const draft = await presentationInput();
    await db.query("select set_config('test.actor','',false)");
    await expect(saveTeaching(draft)).rejects.toThrow("Active teaching staff");
    await expect(editPresentation({ ...draft, expected_revision: 1 })).rejects.toThrow("Active teaching staff");
  });
});

describe("student teaching workspace", () => {
  beforeEach(async () => {
    await db.exec("update terms set status='draft' where status='active'");
    await db.query("update terms set status='active' where id=$1", [termId]);
  });
  describe("protected current teaching", () => {
    beforeEach(async () => { await db.exec("begin"); });
    afterEach(async () => { await db.exec("rollback"); });
    it.each(["planned", "in_progress", "failed"])("allows current teaching on a protected legacy %s enrolment without an assessment plan", async status => {
      await protectCurrentTeaching(status);
      const baseline = await scalar("select to_jsonb(baseline) value from assessment_historical_outcomes baseline where enrolment_id=$1", [enrolmentId]);
      const before = await evaluate();
      expect((await teachingOptions()).offerings.map(offering => offering.id)).toEqual([offeringId]);
      const saved = await saveTeaching(await teachingInput());
      expect(await scalar("select summary value from encounter_logs where id=$1", [saved.id])).toBe("Observed scan");
      expect((await evaluate()).effective_status).toBe(before.effective_status);
      expect(await scalar("select to_jsonb(baseline) value from assessment_historical_outcomes baseline where enrolment_id=$1", [enrolmentId])).toEqual(baseline);
    });
    it.each([false, true])("records and edits protected current teaching evidence with assessment pause %s", async paused => {
      await db.query("update course_modules set mode='practical' where id=$1", [moduleId]);
      await db.query("update module_offerings set presentation_required=true where id=$1", [offeringId]);
      await protectCurrentTeaching();
      const before = await scalar("select jsonb_build_object('status',status,'credits',credits_awarded,'mark',final_mark,'grade',grade) value from enrolments where id=$1", [enrolmentId]);
      const definition = await teachingDefinition();
      await db.query("update assessment_operational_controls set writes_paused=$1", [paused]);
      await db.query("select set_config('test.actor',$1,false)", [teacherId]);
      const formative = await saveTeaching(await teachingInput("formative", { definition_id: definition.id, definition_token: definition.token, assessed_item_ids: ["image"], overall_score: 3, comments: null }));
      expect(await scalar("select staff_user_id value from assessment_attempts where id=$1", [formative.id])).toBe(teacherId);
      const presentation = await saveTeaching(await presentationInput());
      await editPresentation(await presentationEdit({ comments: "Corrected feedback" }));
      expect(await scalar("select revision value from presentation_scores where id=$1", [presentation.id])).toBe(2);
      await db.query("select set_config('test.actor',$1,false)", [adminId]);
      await saveTeaching(await presentationInput());
      expect(await scalar<number>("select count(*)::int value from presentation_events where enrolment_id=$1", [enrolmentId])).toBe(1);
      expect(await scalar<number>("select count(*)::int value from module_assessment_attempts where enrolment_id=$1", [enrolmentId])).toBe(0);
      expect(await scalar("select jsonb_build_object('status',status,'credits',credits_awarded,'mark',final_mark,'grade',grade) value from enrolments where id=$1", [enrolmentId])).toEqual(before);
      await db.exec("savepoint exam_guard");
      await expect(command(score(70))).rejects.toThrow("plan");
      await db.exec("rollback to savepoint exam_guard");
      await expect(db.query("update enrolments set status='completed' where id=$1", [enrolmentId])).rejects.toThrow(paused ? "temporarily paused" : "Historical academic baseline");
    });
    it.each(["closed term", "inactive student", "inactive module", "cancelled", "Pass", "Abandoned", "Module deferred", "Assessment deferred", "disposition", "deferral"])("retains the %s blocker for a protected unplanned enrolment and rejects open drafts", async blocker => {
      await db.query("update module_offerings set presentation_required=false where id=$1", [offeringId]);
      await protectCurrentTeaching();
      const draft = await teachingInput();
      const presentation = await presentationInput();
      if (blocker === "closed term") await db.query("update terms set status='closed' where id=$1", [termId]);
      else if (blocker === "inactive student") await db.query("update students set status='withdrawn' where id=$1", [studentId]);
      else if (blocker === "inactive module") await db.query("update course_modules set active=false where id=$1", [moduleId]);
      else if (blocker === "cancelled") await db.query("insert into enrolment_cancellations(enrolment_id,actor_id,reason,before_record) select id,$2,'Synthetic cancellation',to_jsonb(enrolment) from enrolments enrolment where id=$1", [enrolmentId,adminId]);
      else if (blocker === "disposition") await db.query("insert into enrolment_disposition_events(enrolment_id,disposition,reason,actor_id) values($1,'Abandoned','Synthetic disposition',$2)", [enrolmentId,adminId]);
      else if (blocker === "deferral") await db.query("insert into module_assessment_arrangements(enrolment_id,component,kind,state,note,reason,actor_id) values($1,'theory','assessment_deferral','active','Later sitting','Synthetic deferral',$2)", [enrolmentId,adminId]);
      else await command({ type: "SetAssessmentOverride", kind: "status", value: blocker });
      expect((await teachingOptions()).offerings).toEqual([]);
      expect((await teachingOptions()).presentations).toEqual([]);
      await db.exec("savepoint teaching_guard");
      await expect(saveTeaching(draft)).rejects.toThrow("active student");
      await db.exec("rollback to savepoint teaching_guard");
      await expect(saveTeaching(presentation)).rejects.toThrow("Presentation scoring");
    });
    it("keeps protected-teaching eligibility helpers private", async () => {
      for (const role of ["anon", "authenticated", "service_role"]) {
        for (const helper of ["student_teaching_plan_ready(uuid,jsonb)", "student_teaching_presentation_pending(uuid,jsonb)"]) {
          expect(await scalar<boolean>("select has_function_privilege($1,$2,'EXECUTE') value", [role,helper])).toBe(false);
        }
      }
    });
  });
  it("scopes options to enrolled offerings and active module definitions without finance data", async () => {
    const definition = await teachingDefinition();
    const options = await teachingOptions();
    expect(options.offerings.map(row => row.id)).toEqual([offeringId]);
    expect(options.definitions.map(row => row.id)).toEqual([definition.id]);
    expect(options.offerings[0]).not.toHaveProperty("price_pence");
    await db.query("update assessment_definitions set active=false where id=$1", [definition.id]);
    expect((await teachingOptions()).definitions).toEqual([]);
  });
  it("allows teachers to record observations with server-owned authorship and atomic audit", async () => {
    const input = await teachingInput();
    await db.query("select set_config('test.actor',$1,false)", [teacherId]);
    const saved = await saveTeaching(input);
    expect(await scalar("select jsonb_build_object('author',staff_user_id,'concern',concern_level,'summary',summary) value from encounter_logs where id=$1", [saved.id])).toEqual({ author: teacherId, concern: "watch", summary: "Observed scan" });
    expect(await scalar("select metadata->'record'->>'staff_user_id' value from audit_events where entity_id=$1", [saved.id])).toBe(teacherId);
    expect((await evaluate()).components.theory.attempt_count).toBe(0);
    expect((await evaluate()).calculated_status).toBe("In progress");
  });
  it("records formative items and a zero overall score without creating a summative attempt", async () => {
    const definition = await teachingDefinition();
    const input = await teachingInput("formative", { definition_id: definition.id, definition_token: definition.token, assessed_item_ids: ["image"], overall_score: 0, comments: "Zero is recorded evidence" });
    const saved = await saveTeaching(input);
    expect(await scalar("select jsonb_build_object('score',overall_score,'items',assessed_item_ids,'scores',scores) value from assessment_attempts where id=$1", [saved.id])).toEqual({ score: 0, items: ["image"], scores: {} });
    expect((await evaluate()).components.theory.attempt_count).toBe(0);
    expect(await scalar("select metadata->'definition'->>'name' value from audit_events where entity_id=$1", [saved.id])).toBe("Observed skill");
  });
  it("uses all rubric criteria, calculates the total and resolves presentation compliance without altering scores or credits overrides", async () => {
    await db.query("update course_modules set mode='practical' where id=$1", [moduleId]);
    await plan({ practical_pass_mark: 50 }); await adopt();
    await db.query("update enrolments set attendance_days_required_override=0,presentation_required_override=true where id=$1", [enrolmentId]);
    await command(score(70)); await command(score(75,"practical"));
    await command({ type: "SetAssessmentOverride", kind: "credits", value: 5 });
    expect((await evaluate()).presentation_pending).toBe(true);
    const saved = await saveTeaching(await teachingInput("presentation"));
    expect(await scalar("select total_score value from presentation_scores where id=$1", [saved.id])).toBe(40);
    expect((await evaluate())).toMatchObject({ presentation_pending: false, effective_status: "Pass", awarded_credits: 5 });
    expect((await evaluate()).components.theory).toMatchObject({ score: 70, attempt_count: 1 });
    expect((await evaluate()).components.practical).toMatchObject({ score: 75, attempt_count: 1 });
  });
  it("rejects stale enrolment and definition snapshots without writing partial records", async () => {
    const definition = await teachingDefinition();
    const input = await teachingInput("formative", { definition_id: definition.id, definition_token: definition.token, assessed_item_ids: ["image"], overall_score: 3, comments: null });
    await db.query("update assessment_definitions set name='Changed scale' where id=$1", [definition.id]);
    await expect(saveTeaching(input)).rejects.toThrow("configuration changed");
    const observation = await teachingInput();
    await db.query("update module_offerings set presentation_required=true where id=$1", [offeringId]);
    await expect(saveTeaching(observation)).rejects.toThrow("details changed");
    expect(await scalar<number>("select count(*)::int value from assessment_attempts where student_id=$1", [studentId])).toBe(0);
  });
  it.each([{ assessed_item_ids: [] }, { assessed_item_ids: ["other"] }, { assessed_item_ids: ["image","image"] }, { overall_score: 6 }, { overall_score: 1.5 }, { staff_user_id: teacherId }])("validates formative fields: %j", async extra => {
    const definition = await teachingDefinition();
    await expect(saveTeaching(await teachingInput("formative", { definition_id: definition.id, definition_token: definition.token, assessed_item_ids: ["image"], overall_score: 3, comments: null, ...extra }))).rejects.toThrow();
  });
  it("rejects a definition from another module even when the client supplies its correct snapshot", async () => {
    const definition = await teachingDefinition(); const otherModule = randomUUID();
    await db.query("insert into course_modules(id,code,title,mode) values($1::uuid,$1::text,'Other','online')", [otherModule]);
    await db.query("update assessment_definitions set module_id=$1 where id=$2", [otherModule,definition.id]);
    const token = await scalar<string>("select md5(to_jsonb(definition)::text) value from assessment_definitions definition where id=$1", [definition.id]);
    await expect(saveTeaching(await teachingInput("formative", { definition_id: definition.id, definition_token: token, assessed_item_ids: ["image"], overall_score: 3, comments: null }))).rejects.toThrow("for this module");
    await db.query("update assessment_definitions set module_id=$1 where id=$2", [moduleId,definition.id]);
    await db.query("delete from course_modules where id=$1", [otherModule]);
  });
  it.each([{ scores: {} }, { duration_minutes: 0 }, { presentation_type: "exam" }, { total_score: 50 }, { scores: Object.fromEntries(presentationRubricCriteria.map(criterion => [criterion.id, 6])) }])("rejects incomplete, forged or invalid presentation evidence: %j", async extra => {
    await expect(saveTeaching(await teachingInput("presentation", extra))).rejects.toThrow();
  });
  it("rejects spoofed authors, empty observations, non-enrolled offerings and repeat identifiers", async () => {
    await expect(saveTeaching(await teachingInput("observation", { staff_user_id: teacherId }))).rejects.toThrow("Invalid teaching record fields");
    await expect(saveTeaching(await teachingInput("observation", { summary: " " }))).rejects.toThrow("observation details");
    await expect(saveTeaching(await teachingInput("observation", { offering_id: randomUUID() }))).rejects.toThrow("current active teaching term");
    const input = await teachingInput(); await saveTeaching(input);
    const latest = await teachingInput("observation", { id: input.id });
    await expect(saveTeaching(latest)).rejects.toThrow("already saved");
    expect(await scalar<number>("select count(*)::int value from encounter_logs where student_id=$1", [studentId])).toBe(1);
  });
  it("rolls back teaching evidence, recalculation and audit together", async () => {
    const before = await evaluate(); const input = await teachingInput("presentation");
    await db.exec("create function fail_teaching_audit() returns trigger language plpgsql as $$ begin raise exception 'Audit unavailable'; end; $$; create trigger fail_teaching_audit before insert on audit_events for each row execute function fail_teaching_audit();");
    try { await expect(saveTeaching(input)).rejects.toThrow("Audit unavailable"); }
    finally { await db.exec("drop trigger fail_teaching_audit on audit_events; drop function fail_teaching_audit();"); }
    expect(await evaluate()).toEqual(before);
    expect(await scalar<number>("select count(*)::int value from presentation_scores where student_id=$1", [studentId])).toBe(0);
    expect(await scalar<number>("select count(*)::int value from presentation_events where enrolment_id=$1", [enrolmentId])).toBe(0);
  });
  it("rejects reception, anonymous and inactive teachers, and keeps helpers private", async () => {
    const input = await teachingInput();
    await db.query("update staff_profiles set role='reception' where id=$1", [teacherId]);
    try {
      for (const actor of [teacherId, ""]) {
        await db.query("select set_config('test.actor',$1,false)", [actor]);
        await expect(teachingOptions()).rejects.toThrow("Active teaching staff");
        await expect(saveTeaching(input)).rejects.toThrow("Active teaching staff");
      }
      await db.query("update staff_profiles set role='teacher',active=false where id=$1", [teacherId]);
      await db.query("select set_config('test.actor',$1,false)", [teacherId]);
      await expect(saveTeaching(input)).rejects.toThrow("Active teaching staff");
    } finally { await db.query("update staff_profiles set role='teacher',active=true where id=$1", [teacherId]); await db.query("select set_config('test.actor',$1,false)", [adminId]); }
    expect(await scalar<boolean>("select has_function_privilege('authenticated','student_teaching_offering(uuid,uuid)','execute') value")).toBe(false);
    expect(await scalar<boolean>("select has_function_privilege('authenticated','create_student_teaching_record_v1(jsonb)','execute') value")).toBe(false);
  });
  it("preserves active-student/current-term teaching scope and rejects lifecycle changes while a draft is open", async () => {
    const input = await teachingInput();
    await db.query("update students set status='withdrawn' where id=$1", [studentId]);
    expect((await teachingOptions()).offerings).toEqual([]);
    await expect(saveTeaching(input)).rejects.toThrow("active student");
    await db.query("update students set status='active' where id=$1", [studentId]);
    await db.query("update terms set status='closed' where id=$1", [termId]);
    expect((await teachingOptions()).offerings).toEqual([]);
    await expect(saveTeaching(input)).rejects.toThrow("current active teaching term");
    await db.query("update terms set status='active' where id=$1", [termId]);
    await expect(saveTeaching(await teachingInput("observation", { occurred_on: "infinity" }))).rejects.toThrow("calendar date");
  });
  it("allows a current failure but invalidates teaching drafts when academic evidence changes", async () => {
    const draft = await teachingInput();
    await command(score(20));
    expect((await teachingOptions()).offerings.map(offering => offering.id)).toEqual([offeringId]);
    await expect(saveTeaching(draft)).rejects.toThrow("details changed");
    await saveTeaching(await teachingInput());
    expect((await evaluate()).effective_status).toBe("Fail");
  });
  it.each(["Pass", "Abandoned", "Module deferred", "Assessment deferred"])("blocks %s enrolments at both options and save boundaries", async status => {
    const draft = await teachingInput();
    await command({ type: "SetAssessmentOverride", kind: "status", value: status });
    expect((await teachingOptions()).offerings).toEqual([]);
    await expect(saveTeaching(draft)).rejects.toThrow("active student");
  });
  it("does not let an outcome override reopen an explicit disposition or assessment deferral", async () => {
    await command({ type: "SetEnrolmentDisposition", disposition: "Abandoned" });
    await command({ type: "SetAssessmentOverride", kind: "status", value: "In progress" });
    expect((await teachingOptions()).offerings).toEqual([]);
    await command({ type: "ClearEnrolmentDisposition" });
    await command({ type: "DeferAssessment", component: "theory", note: "Awaiting later assessment" });
    expect((await teachingOptions()).offerings).toEqual([]);
  });
  it("blocks inactive catalogue modules without removing historical teaching records", async () => {
    const saved = await saveTeaching(await teachingInput());
    const draft = await teachingInput();
    await db.query("update course_modules set active=false where id=$1", [moduleId]);
    expect((await teachingOptions()).offerings).toEqual([]);
    await expect(saveTeaching(draft)).rejects.toThrow("active student");
    expect(await scalar("select summary value from encounter_logs where id=$1", [saved.id])).toBe("Observed scan");
  });
  it("fails closed for an unreviewed assessment plan", async () => {
    const draft = await teachingInput();
    await db.query("update enrolments set assessment_plan_id=null where id=$1", [enrolmentId]);
    try {
      expect((await teachingOptions()).offerings).toEqual([]);
      await expect(saveTeaching(draft)).rejects.toThrow("active student");
    } finally { await db.query("update enrolments set assessment_plan_id=$2 where id=$1", [enrolmentId,planId]); }
  });
  it("excludes a cancelled-in-error enrolment and rejects its already-open draft", async () => {
    const draft = await teachingInput();
    await db.query("insert into enrolment_cancellations(enrolment_id,actor_id,reason,before_record) select id,$2,'Synthetic mistaken enrolment',to_jsonb(enrolment) from enrolments enrolment where id=$1", [enrolmentId,adminId]);
    expect((await teachingOptions()).offerings).toEqual([]);
    await expect(saveTeaching(draft)).rejects.toThrow("active student");
  });
  it("considers each active term rather than silently picking the newest one", async () => {
    const laterTerm = randomUUID(), laterOffering = randomUUID();
    await db.query("insert into terms(id,name,starts_on,ends_on,status) values($1::uuid,$1::text,'2026-01-01','2026-06-01','active')", [laterTerm]);
    await db.query("insert into module_offerings(id,module_id,term_id,price_pence,capacity) values($1,$2,$3,0,20)", [laterOffering,moduleId,laterTerm]);
    await db.query("insert into enrolments(student_id,offering_id) values($1,$2)", [studentId,laterOffering]);
    expect((await teachingOptions()).offerings.map(offering => offering.id).sort()).toEqual([offeringId,laterOffering].sort());
  });
  it("denies authenticated direct teaching mutations, retaining only reads and the guarded command", async () => {
    for (const table of ["encounter_logs", "assessment_attempts", "presentation_scores"]) {
      for (const privilege of ["INSERT", "UPDATE", "DELETE", "TRUNCATE", "TRIGGER", "REFERENCES"]) {
        expect(await scalar<boolean>("select has_table_privilege('authenticated',$1,$2) value", [table,privilege])).toBe(false);
      }
      expect(await scalar<boolean>("select has_table_privilege('authenticated',$1,'SELECT') value", [table])).toBe(true);
    }
    const input = await teachingInput();
    await db.query("select set_config('test.actor',$1,false)", [teacherId]);
    await db.exec("set role authenticated");
    try {
      await expect(db.query("insert into encounter_logs(student_id,offering_id,staff_user_id,occurred_on,summary,concern_level) values($1,$2,$3,'2025-03-01','Forged direct insert','none')", [studentId,offeringId,adminId])).rejects.toThrow("permission denied");
      const saved = await saveTeaching(input);
      expect(await scalar("select staff_user_id value from encounter_logs where id=$1", [saved.id])).toBe(teacherId);
    } finally { await db.exec("reset role"); }
  });
});

describe("assessment PostgreSQL commands and evaluator", () => {
  it.each(["MatchSourceResult", "UnmatchSourceResult", "ReplaceSourceResult", "VoidSourceResult", "RestoreSourceResult"])("blocks %s even for administrators without mutating accepted evidence", async type => {
    const input = source(); await ingest([input]);
    const before = await evaluate();
    const sourceBefore = await scalar("select to_jsonb(source) value from module_assessment_source_results source where source_key=$1", [input.source_key]);
    const auditCount = await scalar<number>("select count(*)::int value from audit_events where entity_id=$1", [enrolmentId]);
    await expect(sourceCommand(type, input.source_key, { identity_override_reason: "Reviewed identity", items: [{ kind: "mcq", score: 40 }] })).rejects.toThrow("disabled");
    expect(await evaluate()).toEqual(before);
    expect(await scalar("select to_jsonb(source) value from module_assessment_source_results source where source_key=$1", [input.source_key])).toEqual(sourceBefore);
    expect(await scalar<number>("select count(*)::int value from audit_events where entity_id=$1", [enrolmentId])).toBe(auditCount);
  });
  it("does not expose previous command entry points to API roles", async () => {
    for (const role of ["anon", "authenticated", "service_role"]) {
      for (const version of ["v1", "v2", "v3"]) {
        expect(await scalar<boolean>("select has_function_privilege($1,$2,'execute') value", [role, `public.execute_assessment_command_${version}(jsonb,integer)`])).toBe(false);
      }
    }
    await db.exec("set role authenticated");
    try {
      await expect(db.query("select public.execute_assessment_command_v3('{}',0)")).rejects.toThrow("permission denied");
    } finally { await db.exec("reset role"); }
  });
  it("excludes and restores a Manual result without deleting or inventing an attempt", async () => {
    const initial = await command(score(70));
    const attemptId = initial.assessment.components.theory.id;
    const excluded = await command({ type: "ExcludeAttempt", attempt_id: attemptId, category: "invalid" });
    expect(excluded.assessment.components.theory.attempt_count).toBe(0);
    expect(excluded.assessment.awarded_credits).toBe(0);
    expect(excluded.pass_reversed).toBe(true);
    const exclusionId = await scalar<string>("select id value from assessment_attempt_events where attempt_id=$1 and kind='exclude'", [attemptId]);
    const restored = await command({ type: "RestoreAttempt", attempt_id: attemptId, exclusion_id: exclusionId });
    expect(restored.assessment.components.theory).toMatchObject({ id: attemptId, score: 70, attempt_count: 1, sequence: 1, revision: 1 });
    expect(restored.assessment.awarded_credits).toBe(10);
    expect(await scalar<number>("select count(*)::int value from assessment_attempt_history where enrolment_id=$1", [enrolmentId])).toBe(1);
  });
  it.each(["invalid", "incorrect_ownership"])("excludes imported %s evidence and restores only the reviewed original score", async category => {
    const imported = source(); await ingest([imported]);
    const original = await evaluate();
    const attemptId = original.components.theory.id!;
    await lifecycleCommand("ExcludeAttempt", attemptId, { category });
    expect(await scalar<string>("select state value from module_assessment_source_results where source_key=$1", [imported.source_key])).toBe(category === "invalid" ? "Voided" : "Unmatched");
    await ingest([{ ...imported, score: 95, items: [{ kind: "mcq", score: 95 }] }]);
    expect((await evaluate()).components.theory.attempt_count).toBe(0);
    await expect(lifecycleCommand("RestoreAttempt", attemptId, { reviewed_source_version_id: null })).rejects.toThrow("latest source evidence");
    await expect(sourceCommand("MatchSourceResult", imported.source_key)).rejects.toThrow("disabled");
    await expect(sourceCommand("RestoreSourceResult", imported.source_key)).rejects.toThrow("disabled");
    const restored = await lifecycleCommand("RestoreAttempt", attemptId);
    expect(restored.assessment.components.theory).toMatchObject({ id: attemptId, score: 70, revision: 1, sequence: 1, attempt_count: 1 });
    expect(await scalar<string>("select state value from module_assessment_source_results where source_key=$1", [imported.source_key])).toBe("Matched");
    await ingest([{ ...imported, score: 20, items: [{ kind: "mcq", score: 20 }] }]);
    expect((await evaluate()).components.theory.score).toBe(70);
  });
  it("restores a Manual replacement without reviving the incorrect imported score or clearing credit decisions", async () => {
    const imported = source(); await ingest([imported]);
    const attemptId = (await evaluate()).components.theory.id!;
    await sourceCommand("CorrectImportedAttempt", imported.source_key, { attempt_id: attemptId, items: [{ kind: "mcq", score: 40 }] });
    await command({ type: "SetAssessmentOverride", kind: "credits", value: 7 });
    const excluded = await lifecycleCommand("ExcludeAttempt", attemptId);
    expect(excluded.assessment.awarded_credits).toBe(7);
    const restored = await lifecycleCommand("RestoreAttempt", attemptId);
    expect(restored.assessment.components.theory).toMatchObject({ score: 40, origin: "Manual", revision: 2, attempt_count: 1 });
    expect(restored.assessment.awarded_credits).toBe(7);
    expect(await scalar<string>("select state value from module_assessment_source_results where source_key=$1", [imported.source_key])).toBe("Replaced manually");
  });
  it("guards stale, unauthorized, repeated and cross-enrolment lifecycle requests", async () => {
    const imported = source(); await ingest([imported]);
    const initial = await evaluate();
    const attemptId = initial.components.theory.id!;
    await expect(lifecycleCommand("ExcludeAttempt", attemptId, { expected_source_revision: -1 })).rejects.toThrow("Source changed");
    await expect(lifecycleCommand("ExcludeAttempt", attemptId, { enrolment_id: randomUUID() })).rejects.toThrow("not owned");
    await expect(lifecycleCommand("ExcludeAttempt", attemptId, { score: 90 })).rejects.toThrow("cannot edit");
    await expect(lifecycleCommand("ExcludeAttempt", attemptId, { reason: " " })).rejects.toThrow("reason");
    await expect(command({ type: "ExcludeAttempt", attempt_id: attemptId, category: "invalid", expected_source_revision: 1 }, initial.revision - 1)).rejects.toThrow("Assessment changed");
    await db.query("select set_config('test.actor',$1,false)", [teacherId]);
    await expect(lifecycleCommand("ExcludeAttempt", attemptId)).rejects.toThrow("administrator");
    await db.query("select set_config('test.actor',$1,false)", [adminId]);
    expect(await evaluate()).toEqual(initial);
    await lifecycleCommand("ExcludeAttempt", attemptId);
    await expect(lifecycleCommand("ExcludeAttempt", attemptId)).rejects.toThrow("already excluded");
    await expect(lifecycleCommand("RestoreAttempt", attemptId, { exclusion_id: randomUUID() })).rejects.toThrow("current exclusion");
    await db.exec("set role authenticated");
    try {
      await expect(db.query("select public.execute_assessment_command_v2('{}'::jsonb,0)")).rejects.toThrow("permission denied");
      await expect(db.query("delete from assessment_attempt_events where attempt_id=$1", [attemptId])).rejects.toThrow("permission denied");
    } finally { await db.exec("reset role"); }
  });
  it("blocks restoration with later attempts, incompatible plans or changed carried evidence", async () => {
    await plan({ physics_weighting: true }); await adopt();
    const initial = await command({ ...score(30), items: [{ kind: "mcq", score: 0 }, { kind: "physics", score: 60 }] });
    const firstId = initial.assessment.components.theory.id!;
    const carriedId = await scalar<string>("select item.id value from module_assessment_items item join assessment_current_revisions revision on revision.id=item.revision_id where revision.attempt_id=$1 and item.kind='physics'", [firstId]);
    const resit = await command({ ...score(70), items: [{ kind: "mcq", score: 80 }, { kind: "physics", carried_from_item_id: carriedId }] });
    const resitId = resit.assessment.components.theory.id!;
    await expect(lifecycleCommand("ExcludeAttempt", firstId)).rejects.toThrow("later active attempt");
    await lifecycleCommand("ExcludeAttempt", resitId);
    await command({ ...score(30), type: "CorrectManualAttempt", attempt_id: firstId, items: [{ kind: "mcq", score: 0 }, { kind: "physics", score: 60 }] });
    await expect(lifecycleCommand("RestoreAttempt", resitId)).rejects.toThrow("Carried evidence");
    await lifecycleCommand("ExcludeAttempt", firstId);
    await plan({ physics_weighting: false }); await adopt();
    await expect(lifecycleCommand("RestoreAttempt", resitId)).rejects.toThrow("incompatible");
    await command(score(60));
    await expect(lifecycleCommand("RestoreAttempt", firstId)).rejects.toThrow("later active attempt");
  });
  it("blocks restoration after source identity conflict or an intervening earlier pass", async () => {
    const imported = source(undefined, 30); await ingest([imported]);
    const firstId = (await evaluate()).components.theory.id!;
    const resit = await command(score(70));
    await lifecycleCommand("ExcludeAttempt", resit.assessment.components.theory.id!);
    await sourceCommand("CorrectImportedAttempt", imported.source_key, { attempt_id: firstId, items: [{ kind: "mcq", score: 65 }] });
    await expect(lifecycleCommand("RestoreAttempt", resit.assessment.components.theory.id!)).rejects.toThrow("earlier accepted result conflicts");
    await lifecycleCommand("ExcludeAttempt", firstId);
    await ingest([{ ...imported, student_identifier: "different student" }]);
    await expect(lifecycleCommand("RestoreAttempt", firstId)).rejects.toThrow("unresolved conflict");
  });
  it.each(["ExcludeAttempt", "RestoreAttempt"] as const)("rolls back %s and its lifecycle event if the final audit fails", async operation => {
    const imported = source(); await ingest([imported]);
    const attemptId = (await evaluate()).components.theory.id!;
    if (operation === "RestoreAttempt") await lifecycleCommand("ExcludeAttempt", attemptId);
    const before = await evaluate();
    await db.exec(`create function public.test_reject_exclusion_audit() returns trigger language plpgsql as $$ begin
      if new.action = 'assessment.${operation}' then raise exception 'Simulated exclusion audit failure'; end if; return new; end $$;
      create trigger test_exclusion_failure before insert on public.audit_events for each row execute function public.test_reject_exclusion_audit();`);
    try { await expect(lifecycleCommand(operation, attemptId)).rejects.toThrow("Simulated exclusion audit failure"); }
    finally { await db.exec("drop trigger test_exclusion_failure on public.audit_events; drop function public.test_reject_exclusion_audit();"); }
    expect(await evaluate()).toEqual(before);
    expect(await scalar<number>("select count(*)::int value from assessment_attempt_events where enrolment_id=$1", [enrolmentId])).toBe(operation === "RestoreAttempt" ? 1 : 0);
    expect(await scalar<string>("select state value from module_assessment_source_results where source_key=$1", [imported.source_key])).toBe(operation === "RestoreAttempt" ? "Voided" : "Matched");
  });
  it("atomically corrects an imported result on the same sitting without an intermediate pass reversal", async () => {
    const imported = { ...source(), pass_mark: 45 };
    await ingest([imported]);
    const before = await evaluate();
    const result = await sourceCommand("CorrectImportedAttempt", imported.source_key, { attempt_id: before.components.theory.id, items: [{ kind: "mcq", score: 65 }] });
    expect(result.pass_reversed).toBe(false);
    expect(result.assessment).toMatchObject({ revision: before.revision + 1, effective_status: "Pass", awarded_credits: 10 });
    expect(result.assessment.components.theory).toMatchObject({ id: before.components.theory.id, score: 65, pass_mark: 45, origin: "Manual", attempt_count: 1, sequence: 1, revision: 2 });
    expect(await scalar<string>("select state value from module_assessment_source_results where source_key=$1", [imported.source_key])).toBe("Replaced manually");
    expect(await scalar<number>("select count(*)::int value from assessment_revision_history where attempt_id=$1", [before.components.theory.id])).toBe(2);
    expect(await scalar<number>("select (payload->>'score')::float8 value from module_assessment_source_versions where source_id=(select id from module_assessment_source_results where source_key=$1)", [imported.source_key])).toBe(70);
  });
  it("leaves an imported result fully accepted when correction validation or revision checks fail", async () => {
    const imported = source();
    await ingest([imported]);
    const before = await evaluate();
    const sourceRow = await scalar<{ id: string; revision: number }>("select jsonb_build_object('id',id,'revision',revision) value from module_assessment_source_results where source_key=$1", [imported.source_key]);
    const correction = { type: "CorrectImportedAttempt", attempt_id: before.components.theory.id, source_id: sourceRow.id, expected_source_revision: sourceRow.revision, items: [{ kind: "mcq", score: 40 }] };
    await expect(command({ ...correction, items: [] })).rejects.toThrow("missing");
    await expect(command({ ...correction, expected_source_revision: sourceRow.revision - 1 })).rejects.toThrow("Source changed");
    await expect(command(correction, before.revision - 1)).rejects.toThrow("Assessment changed");
    for (const injection of [{ pass_mark: 10 }, { sitting_date: "2025-06-16" }, { component: "practical" }, { identity_override_reason: "move" }]) {
      await expect(command({ ...correction, ...injection })).rejects.toThrow("cannot change");
    }
    await expect(command({ ...correction, attempt_id: randomUUID() })).rejects.toThrow("owned by this enrolment");
    expect(await evaluate()).toEqual(before);
    expect(await scalar<string>("select state value from module_assessment_source_results where id=$1", [sourceRow.id])).toBe("Matched");
    expect(await scalar<number>("select revision value from module_assessment_source_results where id=$1", [sourceRow.id])).toBe(sourceRow.revision);
    expect(await scalar<number>("select count(*)::int value from assessment_revision_history where attempt_id=$1", [before.components.theory.id])).toBe(1);
    await db.query("select set_config('test.actor',$1,false)", [teacherId]);
    await expect(command(correction, before.revision)).rejects.toThrow("administrator");
    await db.exec("set role authenticated");
    try {
      await expect(db.query("select public.execute_assessment_command_v1('{}'::jsonb,0)")).rejects.toThrow("permission denied");
    } finally { await db.exec("reset role"); }
  });
  it.each([[30, 70, false], [70, 30, true]] as const)("corrects an imported %i to %i with only the net pass reversal %s and protects the replacement", async (originalScore, correctedScore, reversed) => {
    const imported = source(undefined, originalScore);
    await ingest([imported]);
    await command({ type: "SetAssessmentOverride", kind: "credits", value: 7 });
    const original = await evaluate();
    const result = await sourceCommand("CorrectImportedAttempt", imported.source_key, { attempt_id: original.components.theory.id, items: [{ kind: "mcq", score: correctedScore }] });
    expect(result.pass_reversed).toBe(reversed);
    expect(result.assessment.awarded_credits).toBe(7);
    expect(result.assessment.components.theory).toMatchObject({ id: original.components.theory.id, score: correctedScore, attempt_count: 1, revision: 2 });
    const audit = await scalar<{ before: AssessmentEvaluation; after: AssessmentEvaluation }>("select metadata value from audit_events where entity_id=$1 and action='assessment.CorrectImportedAttempt'", [enrolmentId]);
    expect(audit.before.components.theory.score).toBe(originalScore);
    expect(audit.after.components.theory.score).toBe(correctedScore);
    expect(audit.after.pass_reversed).toBe(reversed);
    await ingest([{ ...imported, score: 90, items: [{ kind: "mcq", score: 90 }] }]);
    expect((await evaluate()).components.theory).toMatchObject({ score: correctedScore, revision: 2 });
    expect(await scalar<number>("select count(*)::int value from module_assessment_source_versions where source_id=(select id from module_assessment_source_results where source_key=$1)", [imported.source_key])).toBe(2);
    const manualCorrection = await command({ ...score(60), type: "CorrectManualAttempt", attempt_id: original.components.theory.id });
    expect(manualCorrection.assessment.components.theory).toMatchObject({ score: 60, attempt_count: 1, revision: 3 });
  });
  it("rolls back the imported correction if the final audit write fails", async () => {
    const imported = source();
    await ingest([imported]);
    const before = await evaluate();
    await db.exec(`create function public.test_reject_correction_audit() returns trigger language plpgsql as $$ begin
      if new.action = 'assessment.CorrectImportedAttempt' then raise exception 'Simulated final write failure'; end if; return new; end $$;
      create trigger test_correction_failure before insert on public.audit_events for each row execute function public.test_reject_correction_audit();`);
    try {
      await expect(sourceCommand("CorrectImportedAttempt", imported.source_key, { attempt_id: before.components.theory.id, items: [{ kind: "mcq", score: 40 }] })).rejects.toThrow("Simulated final write failure");
    } finally { await db.exec("drop trigger test_correction_failure on public.audit_events; drop function public.test_reject_correction_audit();"); }
    expect(await evaluate()).toEqual(before);
    expect(await scalar<string>("select state value from module_assessment_source_results where source_key=$1", [imported.source_key])).toBe("Matched");
    expect(await scalar<number>("select count(*)::int value from assessment_revision_history where attempt_id=$1", [before.components.theory.id])).toBe(1);
  });
  it("rejects imported correction with a later attempt or unresolved source conflict", async () => {
    const imported = source(undefined, 30);
    await ingest([imported]);
    const first = await evaluate();
    await command(score(65));
    const before = await evaluate();
    await expect(sourceCommand("CorrectImportedAttempt", imported.source_key, { attempt_id: first.components.theory.id, items: [{ kind: "mcq", score: 70 }] })).rejects.toThrow("later attempt");
    expect(await evaluate()).toEqual(before);
    await ingest([{ ...imported, student_identifier: "Changed external identity" }]);
    await expect(sourceCommand("CorrectImportedAttempt", imported.source_key, { attempt_id: first.components.theory.id, items: [{ kind: "mcq", score: 70 }] })).rejects.toThrow("unresolved conflict");
    expect(await evaluate()).toEqual(before);
  });
  it("uses the inherited weighted Theory plan for imported corrections", async () => {
    await plan({ physics_weighting: true }); await adopt();
    const imported = { ...source(undefined, 40), items: [{ kind: "mcq", score: 20 }, { kind: "physics", score: 60 }] };
    await ingest([imported]);
    const original = await evaluate();
    const result = await sourceCommand("CorrectImportedAttempt", imported.source_key, { attempt_id: original.components.theory.id, items: [{ kind: "mcq", score: 80 }, { kind: "physics", score: 60 }] });
    expect(result.assessment.components.theory).toMatchObject({ id: original.components.theory.id, score: 70, passed: true, attempt_count: 1 });
  });
  it("corrects imported Practical scores without changing the Theory attempt", async () => {
    await db.query("update course_modules set mode='practical' where id=$1", [moduleId]);
    await plan({ practical_pass_mark: 50 }); await adopt();
    const theory = await command(score(70));
    const imported = { ...source(undefined, 30), source_system: "Practical CSV", component: "practical", items: [] };
    await ingest([imported]);
    const original = await evaluate();
    const result = await sourceCommand("CorrectImportedAttempt", imported.source_key, { attempt_id: original.components.practical?.id, items: [], score: 65 });
    expect(result.assessment.components.practical).toMatchObject({ id: original.components.practical?.id, score: 65, passed: true, attempt_count: 1 });
    expect(result.assessment.components.theory).toEqual(theory.assessment.components.theory);
  });
  it("uses inherited pass marks for new Manual attempts and rejects staff-supplied regrading", async () => {
    await expect(command({ ...score(45), pass_mark: 40 })).rejects.toThrow("Pass marks");
    expect((await evaluate()).components.theory.attempt_count).toBe(0);
    const saved = await command(score(45));
    expect(saved.assessment.components.theory.pass_mark).toBe(50);
    expect(saved.assessment.components.theory.passed).toBe(false);
    await expect(command({ ...score(45), type: "CorrectManualAttempt", attempt_id: saved.assessment.components.theory.id, pass_mark: 40 })).rejects.toThrow("Pass marks");
    expect((await evaluate()).components.theory.revision).toBe(1);
  });
  it("preserves the original threshold after a course-plan change and retains the same sitting on correction", async () => {
    const initial = await command(score(40));
    await plan({ theory_pass_mark: 60 });
    await adopt();
    const corrected = await command({ ...score(55), type: "CorrectManualAttempt", attempt_id: initial.assessment.components.theory.id });
    expect(corrected.assessment.components.theory).toMatchObject({ score: 55, pass_mark: 50, passed: true, attempt_count: 1, sequence: 1, revision: 2 });
    await expect(command({ ...score(55), type: "CorrectManualAttempt", attempt_id: initial.assessment.components.theory.id, sitting_date: "2025-06-16" })).rejects.toThrow("original sitting");
    expect((await evaluate()).components.theory.revision).toBe(2);
  });
  it("rejects earlier Manual corrections with dependent later attempts without changing either result", async () => {
    const initial = await command(score(30));
    await command(score(65));
    await expect(command({ ...score(70), type: "CorrectManualAttempt", attempt_id: initial.assessment.components.theory.id })).rejects.toThrow("later attempt");
    expect((await evaluate()).components.theory).toMatchObject({ score: 65, attempt_count: 2, sequence: 2 });
    expect(await scalar<number>("select count(*)::int value from assessment_revision_history where attempt_id=$1", [initial.assessment.components.theory.id])).toBe(1);
  });
  it("keeps source-supplied thresholds as imported evidence and protects the internal revision function", async () => {
    await ingest([{ ...source(undefined, 45), pass_mark: 40 }]);
    expect((await evaluate()).components.theory).toMatchObject({ score: 45, pass_mark: 40, passed: true });
    await db.exec("set role authenticated");
    try {
      await expect(db.query("select public.assessment_write_revision_v1($1,'{}'::jsonb,'bypass',null)", [randomUUID()])).rejects.toThrow("permission denied");
    } finally { await db.exec("reset role"); }
  });
  it.each([
    {theory_scheme:"mcq",physics_weighting:false},
    {theory_scheme:"mcq",physics_weighting:true},
    {theory_scheme:"coursework_viva",requires_coursework:true},
    {theory_scheme:"coursework_viva",requires_viva:true},
    {theory_scheme:"coursework_viva",requires_coursework:true,requires_viva:true}
  ])("accepts each valid Theory plan: %j", async configuration => {
    await plan(configuration);
    await adopt();
    expect((await evaluate()).plan.theory_scheme).toBe(configuration.theory_scheme);
  });
  it.each([
    {theory_scheme:"mcq",requires_viva:true},
    {theory_scheme:"mcq",requires_coursework:true},
    {theory_scheme:"coursework_viva"},
    {theory_scheme:"coursework_viva",requires_viva:true,physics_weighting:true},
    {theory_pass_mark:-1}, {theory_pass_mark:101}, {practical_pass_mark:50}
  ])("rejects invalid plan: %j", async configuration => {
    await expect(plan(configuration)).rejects.toThrow();
  });
  it("inherits reviewed immutable plans and rejects invalid plan combinations", async () => {
    expect((await evaluate()).plan.id).toBe(planId);
    await expect(plan({ theory_scheme: "coursework_viva" })).rejects.toThrow();
    await expect(plan({ requires_coursework: true })).rejects.toThrow();
    await expect(plan({ practical_pass_mark: 50 })).rejects.toThrow();
    await plan({ theory_scheme: "coursework_viva", requires_coursework: true });
    expect((await evaluate()).plan.id).not.toBe(planId);
    await expect(db.query("update module_assessment_plans set theory_pass_mark=40 where id=$1",[planId])).rejects.toThrow("immutable");
  });
  it("applies an online-only plan to new enrolments without changing historical Practical evidence", async () => {
    await db.exec("begin");
    try {
      await db.query("update enrolments set assessment_plan_id=null,final_mark=73,grade='Historic' where id=$1", [enrolmentId]);
      await db.query("insert into exam_results(student_id,offering_id,component_type,source_system,source_attempt_id,score,pass_mark,passed,resit_required,taken_on) values($1,$2,'practical','manual',$3,73,50,true,false,'2025-06-15')", [studentId,offeringId,randomUUID()]);
      const historicalEnrolment = await scalar("select to_jsonb(enrolment) value from enrolments enrolment where id=$1", [enrolmentId]);
      const historicalResults = await scalar("select jsonb_agg(to_jsonb(result) order by id) value from exam_results result where student_id=$1", [studentId]);
      await plan({ physics_weighting: false });
      const futureTerm = randomUUID();
      const futureOffering = randomUUID();
      const futureEnrolment = randomUUID();
      await db.query("insert into terms(id,name,starts_on,ends_on) values($1::uuid,$1::text,'2025-09-01','2025-11-30')", [futureTerm]);
      await db.query("insert into module_offerings(id,module_id,term_id,price_pence,capacity) values($1,$2,$3,0,20)", [futureOffering,moduleId,futureTerm]);
      await db.query("insert into enrolments(id,student_id,offering_id) values($1,$2,$3)", [futureEnrolment,studentId,futureOffering]);
      const futureAssessment = await scalar<AssessmentEvaluation>("select read_enrolment_assessment($1) value", [futureEnrolment]);
      expect(futureAssessment.plan).toMatchObject({ id: planId, mode: "online", theory_scheme: "mcq", physics_weighting: false, theory_pass_mark: 50, practical_pass_mark: null });
      expect(await scalar("select to_jsonb(enrolment) value from enrolments enrolment where id=$1", [enrolmentId])).toEqual(historicalEnrolment);
      expect(await scalar("select jsonb_agg(to_jsonb(result) order by id) value from exam_results result where student_id=$1", [studentId])).toEqual(historicalResults);
      expect(await scalar("select review_reason value from assessment_backfill_candidates where enrolment_id=$1", [enrolmentId])).toBe("unreviewed_plan");
      await expect(command({ ...score(73, "practical"), enrolment_id: futureEnrolment, sitting_term_id: futureTerm, sitting_date: "2025-11-15" }, futureAssessment.revision)).rejects.toThrow("Invalid component for this plan");
    } finally {
      await db.exec("rollback");
    }
  });
  it("uses MCQ and weighted physics, with pass/fail only on combined Theory", async () => {
    await plan({ physics_weighting: true }); await adopt();
    const result = await command({ ...score(20), items: [{kind:"mcq",score:20},{kind:"physics",score:90}] });
    expect(result.assessment.components.theory.score).toBe(55);
    expect(result.assessment.effective_status).toBe("Pass");
    expect(result.assessment.awarded_credits).toBe(10);
    await expect(command(score(90))).rejects.toThrow("passed component");
  });
  it("requires supplied Coursework/Viva Theory without calculating supporting scores", async () => {
    await plan({ theory_scheme:"coursework_viva",requires_coursework:true,requires_viva:true }); await adopt();
    await expect(command({...score(70), score:undefined,items:[{kind:"coursework",score:80},{kind:"viva",score:90}]})).rejects.toThrow();
    const result = await command({...score(45),items:[{kind:"coursework",score:80},{kind:"viva",score:90}]});
    expect(result.assessment.components.theory.score).toBe(45);
    expect(result.assessment.effective_status).toBe("Fail");
    const itemId = await scalar<string>("select item.id value from module_assessment_items item join module_assessment_attempt_revisions revision on revision.id=item.revision_id join module_assessment_attempts attempt on attempt.id=revision.attempt_id where attempt.enrolment_id=$1 and item.kind='coursework'",[enrolmentId]);
    const resit = await command({...score(65),items:[{kind:"coursework",carried_from_item_id:itemId},{kind:"viva",score:30}]});
    expect(resit.assessment.components.theory.sequence).toBe(2);
    expect(resit.assessment.effective_status).toBe("Pass");
  });
  it("rejects implicit or invalid carry-forward and missing required items", async () => {
    await plan({physics_weighting:true}); await adopt();
    await expect(command(score(40))).rejects.toThrow("missing");
    await expect(command({...score(40),items:[{kind:"mcq",score:40},{kind:"physics",carried_from_item_id:randomUUID()}]})).rejects.toThrow("earlier attempt");
  });
  it("corrects the same attempt, uses latest valid result, and warns on pass reversal", async () => {
    const initial = await command(score(70));
    const corrected = await command({...score(20),type:"CorrectManualAttempt",attempt_id:initial.assessment.components.theory.id});
    expect(corrected.pass_reversed).toBe(true);
    expect(corrected.assessment.awarded_credits).toBe(0);
    expect(corrected.assessment.components.theory.sequence).toBe(1);
    const second = await command(score(10));
    expect(second.assessment.components.theory.score).toBe(10);
    expect(second.assessment.components.theory.attempt_count).toBe(2);
    expect(await scalar<number>("select count(*)::int value from module_assessment_attempt_revisions where attempt_id=$1",[initial.assessment.components.theory.id])).toBe(2);
  });
  it("schedules, cancels and completes resits without creating teaching enrolments", async () => {
    await command(score(30));
    await expect(command({type:"ScheduleResit",component:"theory",note:" "})).rejects.toThrow("note");
    let result = await command({type:"ScheduleResit",component:"theory",note:"Arranged for next month"});
    expect(result.assessment.effective_indicators).toEqual(["theory:Resit scheduled"]);
    await expect(command({type:"DeferAssessment",component:"theory",note:"Postponed"})).rejects.toThrow("active arrangement");
    result = await command({type:"CancelResit",component:"theory"});
    expect(result.assessment.effective_indicators).toEqual(["theory:Resit required"]);
    await command({type:"ScheduleResit",component:"theory",note:"Next month"});
    result = await command(score(40));
    expect(result.assessment.components.theory.arrangement_state).toBe("completed");
    expect(result.assessment.effective_indicators).toEqual(["theory:Resit required"]);
    result = await command(score(70));
    expect(result.assessment.effective_indicators).toEqual([]);
    expect(result.assessment.effective_status).toBe("Pass");
  });
  it("records missing predecessor without inventing a sequence", async () => {
    const result = await command({...score(30),previous_result_unavailable:"Paper resit record, previous mark unavailable"});
    expect(result.assessment.components.theory.sequence).toBeNull();
    expect((await command(score(70))).assessment.components.theory.sequence).toBeNull();
  });
  it("retains unmatched imported resits for reconciliation without enabling manual matching",async()=>{
    const input={...source(),known_resit:true};
    expect((await ingest([input])).unmatched).toBe(1);
    expect((await evaluate()).components.theory.id).toBeNull();
    await expect(sourceCommand("MatchSourceResult",input.source_key)).rejects.toThrow("disabled");
    await expect(sourceCommand("MatchSourceResult",input.source_key,{previous_result_unavailable:"Reviewed archive confirms a resit; original mark unavailable"})).rejects.toThrow("disabled");
    expect((await evaluate()).components.theory.id).toBeNull();
    expect(await scalar<string>("select state value from module_assessment_source_results where source_key=$1", [input.source_key])).toBe("Unmatched");
  });
  it("defers an assessment without an attempt and gives dispositions precedence", async () => {
    let result = await command({type:"DeferAssessment",component:"theory",note:"Awaiting examiner"});
    expect(result.assessment.effective_status).toBe("Assessment deferred");
    expect(result.assessment.components.theory.attempt_count).toBe(0);
    await command({type:"ClearAssessmentDeferral",component:"theory"});
    await command(score(30));
    result = await command({type:"SetEnrolmentDisposition",disposition:"Module deferred"});
    expect(result.assessment.effective_status).toBe("Module deferred");
    result = await command({type:"ClearEnrolmentDisposition"});
    expect(result.assessment.effective_status).toBe("Fail");
  });
  it("keeps overrides while facts change and calculates exceptional credits separately", async () => {
    await command({type:"SetAssessmentOverride",kind:"status",value:"Pass"});
    const result = await command(score(20));
    expect(result.assessment.calculated_status).toBe("Fail");
    expect(result.assessment.effective_status).toBe("Pass");
    expect(result.assessment.awarded_credits).toBe(10);
    expect(result.assessment.calculated_credits).toBe(0);
    await command({type:"SetAssessmentOverride",kind:"credits",value:5});
    expect((await evaluate()).awarded_credits).toBe(5);
    await command({type:"ClearAssessmentOverride",kind:"status"});
    expect((await evaluate()).effective_status).toBe("Fail");
    expect((await evaluate()).awarded_credits).toBe(5);
    await command({type:"ClearAssessmentOverride",kind:"credits"});
    expect((await evaluate()).awarded_credits).toBe(0);
  });
  it("rejects stale revisions atomically including concurrent next-attempt requests", async () => {
    const revision = (await evaluate()).revision;
    const results = await Promise.allSettled([command(score(20),revision),command(score(30),revision)]);
    expect(results.filter(result=>result.status==="fulfilled")).toHaveLength(1);
    expect(results.filter(result=>result.status==="rejected")).toHaveLength(1);
    expect((await evaluate()).components.theory.attempt_count).toBe(1);
    await expect(command({...score(40),reason:" "})).rejects.toThrow("reason");
  });
  it("restricts commands to active admins and makes teacher projections read-only", async () => {
    await db.query("select set_config('test.actor',$1,false)",[teacherId]);
    expect((await evaluate()).plan.id).toBe(planId);
    await expect(command(score(70))).rejects.toThrow("administrator");
    await db.exec("set role authenticated");
    try {
      await expect(db.query("insert into module_assessment_source_results(source_system,source_key,student_identifier,component) values('Portal','forged','x','theory')")).rejects.toThrow();
      await expect(db.query("select public.assessment_evaluate($1)",[enrolmentId])).rejects.toThrow("permission denied");
      expect((await evaluate()).plan.id).toBe(planId);
    } finally { await db.exec("reset role"); }
  });
  it("imports idempotently, revises changed sources, and preserves ownership exclusions", async () => {
    const input = source();
    expect((await ingest([input])).auto_matched).toBe(1);
    expect((await ingest([input])).unchanged).toBe(1);
    const changed = {...input,score:30,items:[{kind:"mcq",score:30}]};
    expect((await ingest([changed])).source_updated).toBe(1);
    expect((await evaluate()).components.theory.revision).toBe(2);
    expect((await evaluate()).effective_status).toBe("Fail");
    expect((await ingest([input])).source_updated).toBe(1);
    expect((await evaluate()).components.theory.score).toBe(70);
    await lifecycleCommand("ExcludeAttempt", (await evaluate()).components.theory.id!, { category: "incorrect_ownership" });
    expect((await ingest([{...changed,score:90,items:[{kind:"mcq",score:90}]}])).auto_matched).toBe(0);
    expect((await evaluate()).components.theory.id).toBeNull();
  });
  it("reverses a pass on ownership exclusion and restores the same sitting", async () => {
    const input = source(); await ingest([input]);
    const attemptId = (await evaluate()).components.theory.id!;
    const result = await lifecycleCommand("ExcludeAttempt", attemptId, { category: "incorrect_ownership" });
    expect(result.pass_reversed).toBe(true);
    expect(result.assessment.awarded_credits).toBe(0);
    await lifecycleCommand("RestoreAttempt", attemptId);
    expect((await evaluate()).components.theory.sequence).toBe(1);
  });
  it("replaces an incorrect import on the same attempt and never refreshes over Manual evidence", async () => {
    const input = source(); await ingest([input]);
    const original = (await evaluate()).components.theory.id;
    await expect(command({...score(30),type:"CorrectManualAttempt",attempt_id:original})).rejects.toThrow("Imported results");
    await sourceCommand("CorrectImportedAttempt",input.source_key,{attempt_id:original,items:[{kind:"mcq",score:40}]});
    await ingest([{...input,score:95,items:[{kind:"mcq",score:95}]}]);
    const result = await evaluate();
    expect(result.components.theory.id).toBe(original);
    expect(result.components.theory.origin).toBe("Manual");
    expect(result.components.theory.score).toBe(40);
  });
  it("retains invalid-result exclusions across refresh and restores only the accepted original", async () => {
    const input=source(); await ingest([input]);
    const attemptId = (await evaluate()).components.theory.id!;
    await lifecycleCommand("ExcludeAttempt", attemptId);
    await ingest([{...input,score:90,items:[{kind:"mcq",score:90}]}]);
    expect(await scalar<string>("select state value from module_assessment_source_results where source_key=$1",[input.source_key])).toBe("Voided");
    await expect(sourceCommand("RestoreSourceResult",input.source_key)).rejects.toThrow("disabled");
    await lifecycleCommand("RestoreAttempt", attemptId);
    expect((await evaluate()).components.theory).toMatchObject({ id: attemptId, score: 70 });
  });
  it("retains ambiguous rows and refuses silent improvement attempts", async () => {
    const input=source(); await ingest([input]);
    expect((await ingest([source()])).unmatched).toBe(1);
    expect((await evaluate()).components.theory.attempt_count).toBe(1);
    const otherTerm=randomUUID(); const otherOffering=randomUUID();
    await db.query("insert into terms(id,name,starts_on,ends_on) values($1::uuid,$1::text,'2024-01-01','2024-05-31')",[otherTerm]);
    await db.query("insert into module_offerings(id,module_id,term_id,price_pence,capacity) values($1,$2,$3,0,10)",[otherOffering,moduleId,otherTerm]);
    await db.query("insert into enrolments(student_id,offering_id) values($1,$2)",[studentId,otherOffering]);
    expect((await ingest([source()])).unmatched).toBe(1);
  });
  it("keeps cross-student evidence unmatched even when an identity override is supplied", async () => {
    const input={...source(),student_identifier:"different-student"}; await ingest([input]);
    await expect(sourceCommand("MatchSourceResult",input.source_key)).rejects.toThrow("disabled");
    await expect(sourceCommand("MatchSourceResult",input.source_key,{identity_override_reason:"Verified original identity transcription error"})).rejects.toThrow("disabled");
    await ingest([{...input,score:20,items:[{kind:"mcq",score:20}]}]);
    expect((await evaluate()).components.theory.id).toBeNull();
    expect(await scalar<string>("select state value from module_assessment_source_results where source_key=$1", [input.source_key])).toBe("Unmatched");
  });
  it("keeps attendance and presentation pending until term end and retains passed Theory", async () => {
    await db.query("update course_modules set mode='practical' where id=$1",[moduleId]);
    await plan({practical_pass_mark:50}); await adopt();
    await db.query("update module_offerings set presentation_required=true where id=$1",[offeringId]);
    await command(score(80)); await command(score(30,"practical"));
    expect((await evaluate()).effective_indicators).toEqual(["practical:Resit required","Attendance non-compliance","Presentation incomplete"]);
    await command(score(70,"practical"));
    const pending=await scalar<AssessmentEvaluation>("select public.assessment_evaluate($1,'2025-03-01') value",[enrolmentId]);
    expect(pending.calculated_status).toBe("In progress");
    expect(pending.calculated_indicators).toEqual([]);
    expect(pending.components.theory.attempt_count).toBe(1);
    for (const date of ["2025-02-01","2025-02-02","2025-02-03"]) {
      const sessionId=randomUUID();
      await db.query("insert into attendance_sessions(id,term_id,session_date,starts_at,ends_at,location) values($1,$2,$3,'09:00','17:00','Local')",[sessionId,termId,date]);
      await db.query("insert into attendance_records(session_id,student_id,status) values($1,$2,'attended')",[sessionId,studentId]);
    }
    await db.query("insert into presentation_scores(student_id,offering_id,staff_user_id,occurred_on,total_score) values($1,$2,$3,'2025-03-01',70)",[studentId,offeringId,adminId]);
    expect((await evaluate()).effective_status).toBe("Pass");
    expect(await scalar<number>("select count(*)::int value from enrolment_assessment_history where enrolment_id=$1",[enrolmentId])).toBeGreaterThan(4);
  });
  it("returns historical projections and keeps audit records for each command", async () => {
    await command(score(70));
    const history=await scalar<AssessmentEvaluation>("select public.read_enrolment_assessment($1,now()) value",[enrolmentId]);
    expect(history.effective_status).toBe("Pass");
    expect(await scalar<number>("select count(*)::int value from audit_events where entity_id=$1",[enrolmentId])).toBe(1);
  });
  it("retains inherited Practical attendance requirements after module mode changes",async()=>{
    await db.query("update course_modules set mode='practical' where id=$1",[moduleId]);
    await plan({practical_pass_mark:50}); await adopt();
    expect((await evaluate()).attendance_required).toBe(3);
    await db.query("update course_modules set mode='online' where id=$1",[moduleId]);
    expect((await evaluate()).plan.mode).toBe("practical");
    expect((await evaluate()).attendance_required).toBe(3);
    expect((await evaluate()).calculated_indicators).toContain("Attendance non-compliance");
    await plan();
  });
  it("rejects retroactive attempt ordering and incompatible plan changes", async () => {
    await command(score(30));
    await expect(command({...score(20),sitting_date:"2025-01-01"})).rejects.toThrow("Historical sitting");
    await plan({theory_scheme:"coursework_viva",requires_viva:true});
    await expect(adopt()).rejects.toThrow("incompatible");
    expect((await evaluate()).plan.theory_scheme).toBe("mcq");
  });
  it("retains changed source evidence, rejects malformed rows independently, and detects replacement agreement", async () => {
    const input=source();
    const summary=await ingest([input,{...source(),items:[{kind:"mcq",score:"not a number"}]}]);
    expect(summary.created).toBe(1); expect(summary.rejected).toBe(1);
    await sourceCommand("CorrectImportedAttempt",input.source_key,{attempt_id:(await evaluate()).components.theory.id,items:[{kind:"mcq",score:40}]});
    expect(await scalar<boolean>("select replacement_agrees value from assessment_import_reconciliation where source_key=$1",[input.source_key])).toBe(false);
    await ingest([{...input,score:40,items:[{kind:"mcq",score:40}]}]);
    expect(await scalar<boolean>("select replacement_agrees value from assessment_import_reconciliation where source_key=$1",[input.source_key])).toBe(true);
    expect(await scalar<number>("select count(*)::int value from module_assessment_source_versions version join module_assessment_source_results source on source.id=version.source_id where source.source_key=$1",[input.source_key])).toBe(2);
  });
  it.each(["deferred","resit","did_not_complete"])("requires review before backfilling legacy %s", async status => {
    await db.query("update enrolments set status=$1::enrolment_status where id=$2",[status,enrolmentId]);
    await db.query("insert into exam_results(student_id,offering_id,component_type,source_system,source_attempt_id,score,pass_mark,passed,resit_required,taken_on) values($1,$2,'theory','theory_portal',$3,70,50,true,false,'2025-06-15')",[studentId,offeringId,randomUUID()]);
    expect(await scalar<string>("select review_reason value from assessment_backfill_candidates where enrolment_id=$1",[enrolmentId])).toBe("legacy_status_requires_review");
  });
  it("backfills reviewed legacy rows idempotently while preserving original marks", async () => {
    await db.query("update enrolments set final_mark=91,grade='Historic' where id=$1",[enrolmentId]);
    await db.query("insert into exam_results(student_id,offering_id,component_type,source_system,source_attempt_id,score,pass_mark,passed,resit_required,taken_on) values($1,$2,'theory','theory_portal',$3,70,50,true,false,'2025-06-15')",[studentId,offeringId,randomUUID()]);
    const approvals=await scalar("select jsonb_agg(jsonb_build_object('legacy_result_id',legacy_result_id,'legacy_hash',legacy_hash)) value from assessment_backfill_candidates where enrolment_id=$1",[enrolmentId]);
    expect(await scalar("select public.backfill_assessment_results($1,'Reviewed migration') value",[JSON.stringify(approvals)])).toEqual({imported:1,already_backfilled:0});
    expect(await scalar("select public.backfill_assessment_results($1,'Reviewed retry') value",[JSON.stringify(approvals)])).toEqual({imported:0,already_backfilled:1});
    expect((await evaluate()).components.theory.score).toBe(70);
    expect(await scalar<number>("select final_mark::int value from enrolments where id=$1",[enrolmentId])).toBe(91);
    expect(await scalar<number>("select count(*)::int value from exam_results where student_id=$1",[studentId])).toBe(1);
  });
  it("requires sign-offs and blocks legacy writes at cutover, with reversible rollback", async () => {
    await expect(scalar("select public.set_assessment_rollout('live','{}','Cutover') value")).rejects.toThrow("sign-off");
    await scalar("select public.set_assessment_rollout('live',$1,'Synthetic sign-offs') value",[JSON.stringify({reconciliation_review:"review",sanitized_rehearsal:"fixture",pilot_signoff:"cohort",backup_restore:"backup",module_plans_review:"review",historical_outcomes_review:"review"})]);
    try {
      await expect(db.query("update enrolments set credits_awarded=10 where id=$1",[enrolmentId])).rejects.toThrow("read-only");
      await expect(db.query("insert into exam_results(student_id,offering_id,component_type,source_system,source_attempt_id,score,pass_mark,passed,resit_required,taken_on) values($1,$2,'theory','theory_portal',$3,70,50,true,false,'2025-06-15')",[studentId,offeringId,randomUUID()])).rejects.toThrow("read-only");
    } finally { await scalar("select public.set_assessment_rollout('shadow','{}','Rollback') value"); }
    expect((await evaluate()).plan.id).toBe(planId);
  });
});
