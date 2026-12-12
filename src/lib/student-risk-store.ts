import "server-only";
import { createSupabaseServerClient } from "./supabase";
import { requirePermission } from "./auth";
import { readAssessmentSummaries } from "./assessment";
import { assessmentWorkflowMode } from "./assessment/feature";
import { mapStudent, mapEnrolment, mapEncounter, mapExamResult, type DbRow } from "./lms-data-mappers";
import { studentRiskSummary, type RiskDecision, type StudentRiskSummary } from "./student-risk";

// Bounded batches, shared by the selected-student review and the staff risk filter.
export async function readStudentRiskSummaries(studentIds: string[]): Promise<Map<string, StudentRiskSummary>> {
  await requirePermission("view_students");
  const client = await createSupabaseServerClient();
  const result = new Map<string, StudentRiskSummary>();
  for (let start = 0; start < studentIds.length; start += 50) {
    const ids = studentIds.slice(start, start + 50);
    async function rows(table: string, columns: string, column = "student_id", filterIds = ids) {
      if (!filterIds.length) return [];
      const records: DbRow[] = [];
      for (let offset = 0; ; offset += 500) {
        const { data, error } = await client.from(table).select(columns).in(column, filterIds).order("id").range(offset, offset + 499);
        if (error) throw new Error("Student risk could not be loaded. Please try again.");
        records.push(...data as unknown as DbRow[]);
        if (data.length < 500) return records;
      }
    }
    // Capture the decision revision before reading its evidence; a concurrent change makes saves stale.
    const decisions = await rows("student_risk_state", "id,revision,level,reviewed_revision,reason,actor_id,decided_at,changed_because", "id");
    const [students, enrolments, encounters] = await Promise.all([
      rows("students", "id,first_name,last_name,status", "id"),
      rows("active_module_enrolments", "id,student_id,offering_id,status,credits_awarded"),
      rows("current_encounter_logs", "id,student_id,offering_id,concern_level,occurred_on")
    ]);
    const academic = assessmentWorkflowMode() !== "off" ? await readAssessmentSummaries(enrolments.map(row => String(row.id))) : [];
    const academicByEnrolment = new Map(academic.map(outcome => [outcome.enrolment_id, outcome.assessment]));
    const decisionByStudent = new Map(decisions.map(decision => [decision.id, decision]));
    const covered = new Set(enrolments.filter(row => academicByEnrolment.has(String(row.id))).map(row => String(row.student_id)));
    const exams = await rows("current_exam_results", "id,student_id,offering_id,resit_required", "student_id", ids.filter(id => !covered.has(id)));
    const data = { enrolments: enrolments.map(row => ({ ...mapEnrolment(row), assessment: academicByEnrolment.get(String(row.id)) })), encounters: encounters.map(mapEncounter), examResults: exams.map(mapExamResult) };
    for (const row of students) result.set(String(row.id), studentRiskSummary({ ...mapStudent(row), riskDecision: decisionByStudent.get(row.id) as unknown as RiskDecision | undefined }, data));
  }
  return result;
}
