import { z } from "zod";

export interface RemovalItem {
  key: string; table: string; id?: string; scope: "shared" | "history" | "enrolment"; label: string;
  details: Record<string, unknown>; excluded: boolean; canMove: boolean;
}
export interface RemovalReview {
  enrolmentId: string; studentId: string; enrolmentLabel: string; token: string; cancelled: boolean; credits: number;
  items: RemovalItem[]; destinations: Array<{ id: string; label: string }>;
  history: Array<{ cancelled: boolean; reason: string; createdAt: string; actor: string }>;
}
export interface RemovalImpactRow { enrolmentId: string; label: string; before: { status: string; credits: number; indicators: string[] }; after: { status: string; credits: number; indicators: string[] } }
export interface RemovalPreview { impactToken: string; impact: RemovalImpactRow[] }
export const removalCommandSchema = z.strictObject({
  requestId: z.uuid(), enrolmentId: z.uuid(), studentId: z.uuid(), token: z.string().regex(/^[a-f0-9]{32}$/),
  impactToken: z.string().regex(/^[a-f0-9]{32}$/).optional(),
  operation: z.enum(["cancel", "restore", "restore_evidence"]), reason: z.string().trim().min(1).max(4000), confirmed: z.literal(true),
  choices: z.array(z.strictObject({ key: z.string().min(1).max(200), action: z.enum(["exclude", "move", "keep", "acknowledge", "restore"]), destination: z.uuid().optional() })).max(5000)
});

export function removalRecordHref(studentId: string, enrolmentId: string, item: RemovalItem) {
  const tab = item.table === "finance_records" ? "finance" : ["attendance_records", "expected_attendance"].includes(item.table) ? "attendance"
    : ["encounter_logs", "assessment_attempts", "presentation_scores"].includes(item.table) ? "teaching" : "modules";
  const query = new URLSearchParams({ tab });
  if (tab === "modules") query.set("enrolment", enrolmentId);
  if (item.details.term_id) query.set("term", String(item.details.term_id));
  const recordId = item.table === "enrolment_baseline" ? "baseline" : item.table === "module_assessment_arrangements" ? `arrangement-${item.details.component}` : tab === "attendance" ? String(item.details.session_id ?? item.id ?? "") : item.id;
  if (recordId) query.set("record", recordId);
  return `/students/${studentId}?${query}${recordId && tab !== "modules" ? `#record-${recordId}` : ""}`;
}
