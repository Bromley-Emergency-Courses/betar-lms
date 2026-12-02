import { expect, it } from "vitest";
import { mapEffectiveExamResults } from "./lms-data-mappers";
import type { AssessmentAttempt, HistoricalAssessmentResult } from "./assessment/types";

it("retains independent historical results without double-counting results represented by active attempts", () => {
  const legacy = ["retained", "represented", "removed"].map(id => ({
    id, student_id: "student", offering_id: "offering", component_type: "theory", source_system: "manual",
    source_attempt_id: id, score: 40, pass_mark: 50, passed: false, resit_required: true,
    attempt_number: 2, prior_attempt_missing: true, taken_on: "2025-01-01", imported_at: "2025-01-01"
  }));
  const attempt: AssessmentAttempt = {
    id: "modern", enrolment_id: "enrolment", component: "theory", origin: "Manual", active: true,
    is_current: true, ordinal: 1, sequence: 3, previous_result_unavailable: "Legacy register reference",
    score: 60, pass_mark: 50, passed: true, sitting_date: "2026-01-01",
    source_id: null, revision: 1, revision_id: "revision", sitting_term: null, sitting_term_id: null,
    reason: "Historical resit evidence", items: []
  };
  const results = mapEffectiveExamResults(legacy, [{ id: "enrolment", student_id: "student", offering_id: "offering" }], {
    attempts: [attempt, { ...attempt, id: "superseded", is_current: false }, { ...attempt, id: "excluded", active: false }],
    historicalResults: [{ id: "retained" }, { id: "represented", represented_by_attempt_id: "modern" }] as HistoricalAssessmentResult[]
  });
  expect(results.map(result => result.id)).toEqual(["retained", "modern"]);
  expect(results[0]).toMatchObject({ score: 40, resitRequired: true, attemptNumber: 2, priorAttemptMissing: true });
  expect(results[1]).toMatchObject({ studentId: "student", offeringId: "offering", score: 60, resitRequired: false, isResit: true, attemptNumber: 3, priorAttemptMissing: true });
  expect(mapEffectiveExamResults(legacy, [], null).map(result => result.id)).toEqual(["retained", "represented", "removed"]);
});
