import "server-only";

import { cache } from "react";
import { requirePermission } from "./auth";
import { createSupabaseServerClient, isSupabaseConfigured } from "./supabase";
import { getAppData } from "./seed";
import { assessmentWorkflowMode, studentWorkspaceEnabled } from "./assessment/feature";
import { readAssessmentSnapshot, readAssessmentTable } from "./assessment";
import type { AssessmentOutcome } from "./assessment/types";
import {
  mapStudent,
  mapEnrolment,
  mapEncounter,
  mapEffectiveExamResults,
  mapFinance,
  mapTerm,
  type DbRow
} from "./lms-data-mappers";
import { studentDirectoryRows } from "./student-directory";
import type { AppData } from "./types";

export type FinanceWorkspaceData = Pick<AppData, "students" | "terms" | "financeRecords">;

const studentColumns = "id,first_name,last_name,cccu_student_id,temporary_id,email,phone,programme,status,admission_stage";

async function readWorkspaceRows(
  client: Awaited<ReturnType<typeof createSupabaseServerClient>>,
  table: string,
  columns: string,
  order = "id",
  ascending = true
): Promise<DbRow[]> {
  const result: DbRow[] = [];
  for (let offset = 0; ; offset += 500) {
    let request = client.from(table).select(columns).order(order, { ascending });
    if (order !== "id") request = request.order("id");
    const { data, error } = await request.range(offset, offset + 499);
    if (error) throw new Error(`Failed to load ${table}: ${error.message}`);
    result.push(...data as unknown as DbRow[]);
    if (data.length < 500) return result;
  }
}

export const getStudentDirectoryData = cache(async () => {
  const profile = await requirePermission("view_students");
  if (!isSupabaseConfigured()) {
    const data = getAppData();
    return {
      rows: studentDirectoryRows(data),
      terms: profile.role === "admin" ? data.terms.map(({ id, name }) => ({ id, name })) : []
    };
  }

  const client = await createSupabaseServerClient();
  const mode = assessmentWorkflowMode();
  const [students, enrolments, encounters, exams, terms, academic, riskDecisions] = await Promise.all([
    readWorkspaceRows(client, "students", studentColumns, "last_name"),
    readWorkspaceRows(client, "active_module_enrolments", "id,student_id,offering_id,status,grade,final_mark,credits_awarded"),
    readWorkspaceRows(client, "current_encounter_logs", "id,student_id,concern_level"),
    readWorkspaceRows(client, "current_exam_results", "*"),
    profile.role === "admin" ? readWorkspaceRows(client, "terms", "id,name", "starts_on", false) : Promise.resolve([]),
    mode === "live"
      ? readAssessmentSnapshot()
      : studentWorkspaceEnabled()
        ? readAssessmentTable<AssessmentOutcome>("assessment_outcomes").then(outcomes => ({ outcomes, attempts: [], historicalResults: [] }))
        : Promise.resolve(null),
    readWorkspaceRows(client, "student_risk_state", "id,revision,level,reviewed_revision")
  ]);
  const mappedEnrolments = enrolments.map(mapEnrolment);
  const outcomes = new Map(academic?.outcomes.map(outcome => [outcome.enrolment_id, outcome]));
  for (const enrolment of mappedEnrolments) {
    const assessment = outcomes.get(enrolment.id)?.assessment;
    if (assessment) {
      enrolment.assessment = assessment;
      enrolment.creditsAwarded = assessment.awarded_credits ?? 0;
    }
  }
  const examResults = mapEffectiveExamResults(exams, enrolments, mode === "live" ? academic : null);
  const riskByStudent = new Map(riskDecisions.map(decision => [decision.id, decision]));
  return {
    rows: studentDirectoryRows({
      students: students.map(row => ({ ...mapStudent(row), riskDecision: riskByStudent.get(row.id) as unknown as import("./student-risk").RiskDecision | undefined })),
      enrolments: mappedEnrolments,
      encounters: encounters.map(mapEncounter),
      examResults
    }),
    terms: terms.map(row => ({ id: String(row.id), name: String(row.name) }))
  };
});

export const getFinanceWorkspaceData = cache(async (): Promise<FinanceWorkspaceData> => {
  await requirePermission("manage_finance");
  if (!isSupabaseConfigured()) {
    const { students, terms, financeRecords } = getAppData();
    return { students, terms, financeRecords };
  }

  const client = await createSupabaseServerClient();
  const [students, terms, finance] = await Promise.all([
    readWorkspaceRows(client, "students", studentColumns, "last_name"),
    readWorkspaceRows(client, "terms", "*", "starts_on", false),
    readWorkspaceRows(client, "finance_records", "id,student_id,term_id,expected_amount_pence,invoice_status,invoice_amount_pence,payment_status,paid_amount_pence,notes")
  ]);
  return {
    students: students.map(mapStudent),
    terms: terms.map(mapTerm),
    financeRecords: finance.map(mapFinance)
  };
});
