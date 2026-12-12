import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getStudentDirectoryData, getFinanceWorkspaceData } from "./workspace-data";
import { createSupabaseServerClient, isSupabaseConfigured } from "./supabase";
import { requirePermission } from "./auth";

vi.mock("server-only", () => ({}));
vi.mock("./supabase", () => ({ createSupabaseServerClient: vi.fn(), isSupabaseConfigured: vi.fn(() => true) }));
vi.mock("./auth", () => ({ requirePermission: vi.fn() }));

type Row = Record<string, unknown>;
let tables: Record<string, Row[]>;
let failedTable: string | undefined;
const calls: string[] = [];
function from(table: string) {
  calls.push(table);
  let start = 0, end = 499;
  const query = {
    select: () => query,
    order: () => query,
    range: (first: number, last: number) => { start = first; end = last; return query; },
    then: (resolve: (result: unknown) => unknown) => Promise.resolve({ data: (tables[table] ?? tables[table.replace(/^current_/, "")] ?? []).slice(start, end + 1), error: failedTable === table ? { message: "Read unavailable" } : null }).then(resolve),
    single: async () => ({ data: { mode: "live" }, error: null })
  };
  return query;
}
const student = (id: string) => ({ id, first_name: "Test", last_name: id, temporary_id: id, email: `${id}@example.test`, programme: "pgcert", status: "active", admission_stage: "accepted", notes: "Private detail is not a directory field" });
const enrolment = (id: string, studentId: string, credits = 0) => ({ id, student_id: studentId, offering_id: "offering", status: "planned", credits_awarded: credits });
const outcome = (id: string, studentId: string, status: string, credits: number) => ({ enrolment_id: id, student_id: studentId, legacy_status: "planned", legacy_credits: 0, legacy_final_mark: null, legacy_grade: null, assessment: { effective_status: status, effective_indicators: [], awarded_credits: credits, components: {} } });

beforeEach(() => {
  vi.clearAllMocks(); calls.length = 0; failedTable = undefined;
  vi.stubEnv("ASSESSMENT_WORKFLOW_MODE", "live"); vi.stubEnv("STUDENT_WORKSPACE_ENABLED", "true");
  vi.mocked(isSupabaseConfigured).mockReturnValue(true);
  vi.mocked(requirePermission).mockResolvedValue({ id: "admin", fullName: "Admin", role: "admin", active: true });
  vi.mocked(createSupabaseServerClient).mockResolvedValue({ from } as unknown as Awaited<ReturnType<typeof createSupabaseServerClient>>);
  tables = { students: [student("one")], terms: [{ id: "term", name: "Term", starts_on: "2026-01-01", ends_on: "2026-06-01", status: "closed" }], active_module_enrolments: [enrolment("enrolment", "one")], assessment_outcomes: [outcome("enrolment", "one", "Pass", 10)], assessment_historical_results: [], assessment_attempt_history: [], encounter_logs: [], exam_results: [], finance_records: [] };
});
afterEach(() => vi.unstubAllEnvs());

describe("task-scoped workspace reads", () => {
  it("loads directory credits and risk without finance, admissions, attendance or document dependencies", async () => {
    failedTable = "finance_records";
    const result = await getStudentDirectoryData();
    expect(result.rows[0]).toMatchObject({ credits: 10, risk: "none", student: { id: "one" } });
    expect(result.terms).toEqual([{ id: "term", name: "Term" }]);
    expect(result.rows[0].student).not.toHaveProperty("notes");
    expect(calls).not.toEqual(expect.arrayContaining(["finance_records", "managed_files", "admission_leads", "attendance_records", "exam_portal_submissions"]));
    expect(calls.filter(table => table === "assessment_historical_results")).toHaveLength(1);
  });
  it("applies one bulk risk decision read without exposing review history in directory rows", async () => {
    tables.students = Array.from({ length: 1005 }, (_, index) => student(`student-${index}`));
    tables.student_risk_state = [{ id: "student-0", revision: 5, reviewed_revision: 5, level: "support_needed", reason: "Private review" }];
    const result = await getStudentDirectoryData();
    expect(result.rows[0].risk).toBe("support_needed");
    expect(calls.filter(table => table === "student_risk_state")).toHaveLength(1);
    expect(result.rows[0].student).not.toHaveProperty("riskDecision");
    expect(JSON.stringify(result)).not.toContain("Private review");
    tables.student_risk_state[0].revision = 6;
    expect((await getStudentDirectoryData()).rows[0].risk).toBe("none");
  });
  it("retains exceptional historical credits and failed-score risk", async () => {
    tables.assessment_outcomes = [{ ...outcome("enrolment", "one", "Planned", 0), legacy_status: "completed", legacy_credits: 20, assessment: { needs_plan: true, components: {} } }];
    tables.assessment_historical_results = [{ id: "result", enrolment_id: "enrolment", student_id: "one", component: "theory", score: 30, pass_mark: 50, passed: false, resit_required: true, taken_on: "2025-01-01", attempt_number: 1, reviewed_backfill: false }];
    const result = await getStudentDirectoryData();
    expect(result.rows[0]).toMatchObject({ credits: 20, risk: "watch" });
  });
  it("preserves support precedence and assessment-versus-legacy fallback for mixed enrolments", async () => {
    tables.students.push(student("two"), student("three"));
    tables.active_module_enrolments.push(enrolment("uncovered", "one"));
    tables.assessment_outcomes = [outcome("enrolment", "one", "Assessment deferred", 0)];
    tables.encounter_logs = [{ student_id: "two", concern_level: "support_needed" }];
    tables.exam_results = [{ id: "a", student_id: "one", resit_required: true }, { id: "b", student_id: "three", resit_required: true }];
    vi.stubEnv("ASSESSMENT_WORKFLOW_MODE", "shadow");
    failedTable = "assessment_attempt_history";
    expect((await getStudentDirectoryData()).rows.map(row => row.risk)).toEqual(["none", "support_needed", "watch"]);
    expect(calls).not.toContain("assessment_attempt_history");
  });
  it("reads every page beyond the backend row limit with stable ordering", async () => {
    vi.stubEnv("ASSESSMENT_WORKFLOW_MODE", "off");
    tables.students = Array.from({ length: 1005 }, (_, index) => student(`student-${index}`));
    expect((await getStudentDirectoryData()).rows).toHaveLength(1005);
    expect(calls.filter(table => table === "students")).toHaveLength(3);
    expect(calls).not.toContain("assessment_outcomes");
  });
  it.each([
    ["off", "true", 2],
    ["shadow", "false", 2],
    ["shadow", "true", 10],
    ["live", "false", 10]
  ])("preserves directory credits in %s mode with workspace flag %s", async (mode, workspace, credits) => {
    vi.stubEnv("ASSESSMENT_WORKFLOW_MODE", mode);
    vi.stubEnv("STUDENT_WORKSPACE_ENABLED", workspace);
    tables.active_module_enrolments = [enrolment("enrolment", "one", 2)];
    expect((await getStudentDirectoryData()).rows[0].credits).toBe(credits);
  });
  it("omits administrator creation data for teachers", async () => {
    vi.mocked(requirePermission).mockResolvedValue({ id: "teacher", fullName: "Teacher", role: "teacher", active: true });
    const result = await getStudentDirectoryData();
    expect(result.rows).toHaveLength(1);
    expect(result.terms).toEqual([]);
    expect(calls).not.toContain("terms");
  });
  it("keeps finance independent of all assessment and teaching reads", async () => {
    failedTable = "assessment_outcomes";
    tables.finance_records = [{ id: "finance", student_id: "one", term_id: "term", expected_amount_pence: 10000, invoice_amount_pence: null, paid_amount_pence: 0, invoice_status: "not_requested", payment_status: "outstanding" }];
    const data = await getFinanceWorkspaceData();
    expect(data.financeRecords[0]).toMatchObject({ expectedAmountPence: 10000, invoiceAmountPence: undefined, paidAmountPence: 0 });
    expect(new Set(calls)).toEqual(new Set(["students", "terms", "finance_records"]));
  });
  it("checks permission before any read and propagates required-data failure", async () => {
    vi.mocked(requirePermission).mockRejectedValueOnce(new Error("Denied"));
    await expect(getFinanceWorkspaceData()).rejects.toThrow("Denied");
    expect(calls).toEqual([]);
    failedTable = "students";
    await expect(getStudentDirectoryData()).rejects.toThrow("Read unavailable");
  });
});
