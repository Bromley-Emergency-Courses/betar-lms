import { describe, expect, it } from "vitest";
import { applicationCycleCommandSchema, applicationCycleConfirmation, type ApplicationCycle } from "./application-cycle";

const cycle: ApplicationCycle = { id: "11111111-1111-4111-8111-111111111111", name: "Winter 2026", opens_on: "2026-11-30", closes_on: null, offers_by: "2026-12-30", enrol_by: "2027-01-08", closed: false };
describe("registration-of-interest timetable", () => {
  it("uses the configured public dates without inventing an application deadline", () => {
    const result = applicationCycleConfirmation(cycle, new Date("2026-12-12T12:00:00Z"));
    expect(result.phase).toBe("open");
    expect(result.dates).toEqual([{ label: "Applications open", value: "30 November 2026" }, { label: "Offers issued by", value: "30 December 2026" }, { label: "Accept offer and complete enrolment by", value: "8 January 2027" }]);
    expect(result.message).toContain("contact you about receiving an application link");
  });
  it("honours London midnight and includes the complete deadline date in summer", () => {
    const summer = { ...cycle, opens_on: "2026-06-01", closes_on: "2026-06-30" };
    expect(applicationCycleConfirmation(summer, new Date("2026-05-31T22:59:59Z")).phase).toBe("upcoming");
    expect(applicationCycleConfirmation(summer, new Date("2026-05-31T23:00:00Z")).phase).toBe("open");
    expect(applicationCycleConfirmation(summer, new Date("2026-06-30T22:59:59Z")).phase).toBe("open");
    expect(applicationCycleConfirmation(summer, new Date("2026-06-30T23:00:00Z")).phase).toBe("closed");
  });
  it("closes only for explicit closure or the public application deadline", () => {
    expect(applicationCycleConfirmation(cycle, new Date("2027-02-01Z")).phase).toBe("open");
    expect(applicationCycleConfirmation({ ...cycle, closed: true }, new Date("2026-11-01Z")).phase).toBe("closed");
  });
  it("handles missing opening dates and absent cycles without claims about opening", () => {
    expect(applicationCycleConfirmation(null).dates).toEqual([]);
    expect(applicationCycleConfirmation({ ...cycle, opens_on: null }).phase).toBe("unconfigured");
  });
  it("rejects invalid calendar dates and inverted milestone order", () => {
    const input = { cycle: { ...cycle, publish: true }, expectedRevision: 0, requestId: cycle.id };
    expect(applicationCycleCommandSchema.safeParse(input).success).toBe(true);
    expect(applicationCycleCommandSchema.safeParse({ ...input, cycle: { ...input.cycle, closes_on: "2026-02-30" } }).success).toBe(false);
    expect(applicationCycleCommandSchema.safeParse({ ...input, cycle: { ...input.cycle, closes_on: "2026-11-01" } }).success).toBe(false);
  });
});
