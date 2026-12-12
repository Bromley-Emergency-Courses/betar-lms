import { z } from "zod";
import { calculatedStudentAcademicRisk } from "./rules";
import type { AppData, Student } from "./types";

export const riskLabels = { none: "None", watch: "Watch", support_needed: "Support needed" } as const;
export type RiskLevel = keyof typeof riskLabels;
export interface RiskDecision { revision: number; level: RiskLevel | null; reviewed_revision: number | null; reason?: string; decided_at?: string; changed_because?: string; actor_id?: string; actor_name?: string }
export interface StudentRiskSummary { calculated: RiskLevel; effective: RiskLevel; decision?: RiskDecision; needsReview: boolean; reasons: Array<{ label: string; href: string }> }
export interface StudentRiskReview { summary: StudentRiskSummary; revision: number; history: Array<{ action: string; created_at: string; actor_name?: string; metadata: { after?: { level?: string; reason?: string }; cause?: string } }> }
export const riskCommandSchema = z.object({ studentId: z.uuid(), expectedRevision: z.number().int().nonnegative(), level: z.enum(["none", "watch", "support_needed"]).nullable(), reason: z.string().trim().min(1).max(4000), requestId: z.uuid() });

export function effectiveStudentRisk(calculated: RiskLevel, decision?: RiskDecision): RiskLevel {
  return decision?.level && decision.reviewed_revision === decision.revision ? decision.level : calculated;
}

export function studentRiskSummary(student: Student, data: Pick<AppData, "enrolments" | "encounters" | "examResults">): StudentRiskSummary {
  const calculated = calculatedStudentAcademicRisk(student.id, data);
  const reasons: StudentRiskSummary["reasons"] = data.encounters.filter(row => row.studentId === student.id && row.concernLevel !== "none").map(row => ({
    label: `Teaching concern: ${riskLabels[row.concernLevel]}${row.occurredOn ? ` · ${row.occurredOn}` : ""}`,
    href: `/students/${student.id}?tab=teaching&record=${row.id}#record-${row.id}`
  }));
  const assessed = data.enrolments.filter(row => row.studentId === student.id && row.assessment);
  for (const row of assessed) {
    const assessment = row.assessment!;
    if (!["Abandoned", "Module deferred", "Assessment deferred"].includes(assessment.effective_status) && (assessment.effective_status === "Fail" || assessment.effective_indicators?.length)) {
      reasons.push({ label: [assessment.effective_status === "Fail" ? "Failed module" : "Outstanding module requirement", ...(assessment.effective_indicators ?? [])].join(" · "), href: `/students/${student.id}?tab=modules&enrolment=${row.id}` });
    }
  }
  if (!assessed.length && data.examResults.some(row => row.studentId === student.id && row.resitRequired)) reasons.push({ label: "Outstanding legacy assessment resit", href: `/students/${student.id}?tab=modules` });
  return { calculated, effective: effectiveStudentRisk(calculated, student.riskDecision), decision: student.riskDecision,
    needsReview: Boolean(student.riskDecision?.level && student.riskDecision.reviewed_revision !== student.riskDecision.revision), reasons };
}
