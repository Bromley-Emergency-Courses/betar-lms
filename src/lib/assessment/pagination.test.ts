import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAssessmentSnapshot, readAssessmentTable } from ".";
import { createSupabaseServerClient } from "../supabase";
import type { AssessmentOutcome } from "./types";

vi.mock("server-only", () => ({}));
vi.mock("../supabase", () => ({ createSupabaseServerClient: vi.fn() }));

type Row = Record<string, unknown>;
let rows: Row[];
let calls: Array<{ start: number; after?: string; student?: string }>;
let afterFirstPage: (() => void) | undefined;
let failSecondPage: boolean;
const id = (index: number) => `00000000-0000-0000-0000-${String(index).padStart(12, "0")}`;
const outcome = (index: number, student = "one") => ({
  enrolment_id: id(index), student_id: student, legacy_status: "planned", legacy_credits: 0,
  legacy_final_mark: null, legacy_grade: null,
  assessment: { activation: { active: true }, components: {}, awarded_credits: index % 2 ? 10 : 0 }
});

beforeEach(() => {
  rows = []; calls = []; afterFirstPage = undefined; failSecondPage = false;
  vi.stubEnv("ASSESSMENT_WORKFLOW_MODE", "live");
  const from = (table: string) => {
    let start = 0, end = 499, after: string | undefined, student: string | undefined;
    const query = {
      select: () => query,
      order: (column: string) => { expect(column).toBe(table === "assessment_outcomes" ? "enrolment_id" : "id"); return query; },
      range: (first: number, last: number) => { start = first; end = last; return query; },
      gt: (column: string, value: string) => { expect(column).toBe("enrolment_id"); after = value; return query; },
      eq: (column: string, value: string) => { expect(column).toBe("student_id"); student = value; return query; },
      single: async () => ({ data: { mode: "live" }, error: null }),
      then: (resolve: (value: unknown) => unknown) => {
        if (table !== "assessment_outcomes") return Promise.resolve({ data: [], error: null }).then(resolve);
        calls.push({ start, after, student });
        const data = rows.filter(row => (!after || String(row.enrolment_id) > after) && (!student || row.student_id === student))
          .sort((a, b) => String(a.enrolment_id).localeCompare(String(b.enrolment_id))).slice(start, end + 1);
        if (calls.length === 1) afterFirstPage?.();
        return Promise.resolve({ data, error: failSecondPage && calls.length === 2 ? { message: "Read unavailable" } : null }).then(resolve);
      }
    };
    return query;
  };
  vi.mocked(createSupabaseServerClient).mockResolvedValue({ from } as unknown as Awaited<ReturnType<typeof createSupabaseServerClient>>);
});
afterEach(() => vi.unstubAllEnvs());

describe("assessment outcome pagination", () => {
  it.each([0, 499, 500, 1000, 1005])("returns all %i outcomes once without offsetting over calculated rows", async count => {
    rows = Array.from({ length: count }, (_, index) => outcome(index + 1));
    const expected = [...rows];
    const result = await readAssessmentSnapshot();
    expect(result.outcomes).toEqual(expected);
    expect(calls).toHaveLength(Math.floor(count / 500) + 1);
    expect(calls.every(call => call.start === 0)).toBe(true);
    for (let page = 1; page < calls.length; page++) expect(calls[page].after).toBe(id(page * 500));
  });
  it("retains the student filter on every page", async () => {
    rows = Array.from({ length: 1200 }, (_, index) => outcome(index + 1, index % 2 ? "one" : "two"));
    const expected = rows.filter(row => row.student_id === "one");
    expect(await readAssessmentTable<AssessmentOutcome>("assessment_outcomes", { column: "student_id", value: "one" })).toEqual(expected);
    expect(calls).toEqual([{ start: 0, after: undefined, student: "one" }, { start: 0, after: id(1000), student: "one" }]);
  });
  it("does not skip a later enrolment when an earlier enrolment disappears between pages", async () => {
    rows = Array.from({ length: 501 }, (_, index) => outcome(index + 1));
    const expected = [...rows];
    afterFirstPage = () => { rows.shift(); };
    expect((await readAssessmentSnapshot()).outcomes).toEqual(expected);
  });
  it("rejects a failed later page rather than returning partial academic summaries", async () => {
    rows = Array.from({ length: 501 }, (_, index) => outcome(index + 1)); failSecondPage = true;
    await expect(readAssessmentSnapshot()).rejects.toThrow("Read unavailable");
  });
});
