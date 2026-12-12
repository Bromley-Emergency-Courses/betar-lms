import "server-only";

import { cache } from "react";
import { createSupabaseServerClient, isSupabaseConfigured } from "@/lib/supabase";
import { getAppData } from "@/lib/seed";
import { assessmentWorkflowMode, studentWorkspaceEnabled } from "@/lib/assessment/feature";
import { readAssessmentSnapshot, readAssessmentSummaries } from "@/lib/assessment";
import type { AppData, Student } from "@/lib/types";
import { mapStudent, mapAdmissionLead, mapTerm, mapCourseModule, mapOffering, mapEnrolment, mapAttendanceSession, mapAttendanceRecord, mapEncounter, mapAssessmentAttempt, mapPresentation, mapFinance, mapEffectiveExamResults, mapExamPortalMapping, mapExamPortalSubmission, mapManagedFile, mapStaff, type DbRow } from "./lms-data-mappers";

async function selectRows(table: string, columns = "*", order?: { column: string; ascending?: boolean }): Promise<DbRow[]> {
  const supabase = await createSupabaseServerClient();
  let query = supabase.from(table).select(columns);
  if (order) {
    query = query.order(order.column, { ascending: order.ascending ?? true });
  }
  const { data, error } = await query;
  if (error) {
    throw new Error(`Failed to load ${table}: ${error.message}`);
  }
  return (data ?? []) as unknown as DbRow[];
}

export const getLmsData = cache(async (): Promise<AppData> => {
  if (!isSupabaseConfigured()) {
    return getAppData();
  }

  const [
    admissionLeadRows,
    staffRows,
    studentRows,
    termRows,
    moduleRows,
    offeringRows,
    enrolmentRows,
    sessionRows,
    expectedAttendanceRows,
    attendanceRows,
    assessmentDefinitionRows,
    encounterRows,
    assessmentAttemptRows,
    presentationRows,
    financeRows,
    examRows,
    examPortalMappingRows,
    examPortalSubmissionRows,
    managedFileRows,
    riskRows
  ] = await Promise.all([
    selectRows("admission_leads", "*", { column: "created_at", ascending: false }),
    selectRows("staff_profiles", "*", { column: "full_name" }),
    selectRows("students", "*", { column: "last_name" }),
    selectRows("terms", "*", { column: "starts_on", ascending: false }),
    selectRows("course_modules", "*", { column: "code" }),
    selectRows("module_offerings"),
    selectRows("active_module_enrolments"),
    selectRows("attendance_sessions", "*", { column: "session_date", ascending: false }),
    selectRows("expected_attendance"),
    selectRows("attendance_records"),
    selectRows("assessment_definitions"),
    selectRows("current_encounter_logs", "*", { column: "occurred_on", ascending: false }),
    selectRows("current_assessment_attempts", "*", { column: "occurred_on", ascending: false }),
    selectRows("current_presentation_scores", "*", { column: "occurred_on", ascending: false }),
    selectRows("finance_records"),
    selectRows("current_exam_results", "*", { column: "taken_on", ascending: false }),
    selectRows("exam_portal_mappings", "*", { column: "created_at", ascending: false }),
    selectRows("exam_portal_submissions", "*", { column: "completed_at", ascending: false }),
    selectRows("managed_files", "*", { column: "created_at", ascending: false }),
    selectRows("student_risk_state", "id,revision,level,reviewed_revision,reason,actor_id,decided_at,changed_because")
  ]);

  const expectedBySession = new Map<string, string[]>();
  expectedAttendanceRows.forEach((row) => {
    const sessionId = String(row.session_id);
    expectedBySession.set(sessionId, [...(expectedBySession.get(sessionId) ?? []), String(row.student_id)]);
  });

  const liveAssessment = assessmentWorkflowMode() === "live";
  const academic = liveAssessment ? await readAssessmentSnapshot() : studentWorkspaceEnabled()
    ? { outcomes: await readAssessmentSummaries(enrolmentRows.map(row => String(row.id))), attempts: [], historicalResults: [] } : null;
  const assessmentOutcomes = new Map(academic?.outcomes.map(outcome => [outcome.enrolment_id, outcome]));

  const riskByStudent = new Map(riskRows.map(decision => [decision.id, decision]));
  return {
    admissionLeads: admissionLeadRows.map(mapAdmissionLead),
    staffUsers: staffRows.map(mapStaff),
    students: studentRows.map(row => ({ ...mapStudent(row), riskDecision: riskByStudent.get(row.id) as unknown as import("./student-risk").RiskDecision | undefined })),
    terms: termRows.map(mapTerm),
    modules: moduleRows.map(mapCourseModule),
    offerings: offeringRows.map(mapOffering),
    enrolments: enrolmentRows.map(row => {
      const enrolment = mapEnrolment(row);
      const assessment = assessmentOutcomes.get(enrolment.id)?.assessment;
      return assessment ? {...enrolment,assessment,creditsAwarded:assessment.awarded_credits ?? 0} : enrolment;
    }),
    sessions: sessionRows.map((row) => mapAttendanceSession(row, expectedBySession.get(String(row.id)) ?? [])),
    attendance: attendanceRows.map(mapAttendanceRecord),
    assessmentDefinitions: assessmentDefinitionRows.map((row) => ({
      id: String(row.id),
      moduleId: String(row.module_id),
      name: String(row.name),
      domains: (row.domains ?? []) as AppData["assessmentDefinitions"][number]["domains"],
      scoreMin: Number(row.score_min ?? 0),
      scoreMax: Number(row.score_max ?? 10),
      active: Boolean(row.active)
    })),
    encounters: encounterRows.map(mapEncounter),
    assessmentAttempts: assessmentAttemptRows.map(mapAssessmentAttempt),
    presentationScores: presentationRows.map(mapPresentation),
    financeRecords: financeRows.map(mapFinance),
    examResults: mapEffectiveExamResults(examRows, enrolmentRows, liveAssessment ? academic : null),
    examPortalMappings: examPortalMappingRows.map(mapExamPortalMapping),
    examPortalSubmissions: examPortalSubmissionRows.map(mapExamPortalSubmission),
    managedFiles: managedFileRows.map(mapManagedFile)
  };
});

export async function getStudentProfileData(studentId: string): Promise<{ data: AppData; student: Student | undefined }> {
  const data = await getLmsData();
  return {
    data,
    student: data.students.find((student) => student.id === studentId)
  };
}
