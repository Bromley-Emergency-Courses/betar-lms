import { beforeEach, expect, it, vi } from "vitest";
import { getNewStudentAdmissionsSummary } from "./admissions-workspace-data";
import { createSupabaseServerClient } from "./supabase";
import { requirePermission } from "./auth";

vi.mock("server-only", () => ({}));
vi.mock("./supabase", () => ({ createSupabaseServerClient: vi.fn(), isSupabaseConfigured: () => true }));
vi.mock("./auth", () => ({ requirePermission: vi.fn() }));

beforeEach(() => vi.clearAllMocks());

it("counts every new-student page without depending on returning admissions or batches", async () => {
  const rows = [
    ...Array.from({ length: 1001 }, () => ({ journey_stage: "application", needs_staff_attention: true, is_ready_to_progress: false, is_awaiting_applicant: true })),
    { journey_stage: "complete", needs_staff_attention: false, is_ready_to_progress: false, is_awaiting_applicant: false },
    { journey_stage: "closed", needs_staff_attention: false, is_ready_to_progress: true, is_awaiting_applicant: false }
  ];
  const from = vi.fn((table: string) => {
    if (table !== "staff_new_student_admissions_operations") throw new Error("Unrelated admissions query timed out");
    const query = {
      select: () => query,
      order: () => query,
      range: async (start: number, end: number) => ({ data: rows.slice(start, end + 1), error: null })
    };
    return query;
  });
  vi.mocked(createSupabaseServerClient).mockResolvedValue({ from } as unknown as Awaited<ReturnType<typeof createSupabaseServerClient>>);
  const result = await getNewStudentAdmissionsSummary();
  expect(result.newStudents).toEqual({ active: 1001, attention: 1001, ready: 1, waiting: 1001, stages: { application: 1001, complete: 1, closed: 1 } });
  expect(from).toHaveBeenCalledTimes(3);
  expect(requirePermission).toHaveBeenCalledWith("manage_admissions");
});

it("checks admissions permission before reading records", async () => {
  vi.mocked(requirePermission).mockRejectedValueOnce(new Error("Denied"));
  await expect(getNewStudentAdmissionsSummary()).rejects.toThrow("Denied");
  expect(createSupabaseServerClient).not.toHaveBeenCalled();
});

it("reports a failed required read instead of presenting zero counts", async () => {
  const query = { select: () => query, order: () => query, range: async () => ({ data: null, error: { message: "Statement timeout" } }) };
  vi.mocked(createSupabaseServerClient).mockResolvedValue({ from: () => query } as unknown as Awaited<ReturnType<typeof createSupabaseServerClient>>);
  await expect(getNewStudentAdmissionsSummary()).rejects.toThrow("Statement timeout");
});
