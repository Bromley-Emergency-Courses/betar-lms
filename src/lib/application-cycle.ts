import { z } from "zod";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const parsed = new Date(`${value}T12:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}, "Enter a valid calendar date.").nullable();

export const applicationCycleSchema = z.object({
  id: z.uuid(), name: z.string().trim().min(1).max(120),
  opens_on: date, closes_on: date, offers_by: date, enrol_by: date, closed: z.boolean()
});
export type ApplicationCycle = z.infer<typeof applicationCycleSchema>;
export interface ApplicationCycleSettings { revision: number; published_id: string | null; cycles: ApplicationCycle[] }
export const applicationCycleCommandSchema = z.object({
  cycle: applicationCycleSchema.extend({ publish: z.boolean() }),
  expectedRevision: z.number().int().nonnegative(), requestId: z.uuid()
}).superRefine(({ cycle }, ctx) => {
  for (const [earlier, later] of [["opens_on", "closes_on"], ["opens_on", "offers_by"], ["offers_by", "enrol_by"], ["closes_on", "enrol_by"]] as const) {
    if (cycle[earlier] && cycle[later] && cycle[earlier]! > cycle[later]!) {
      ctx.addIssue({ code: "custom", path: ["cycle", later], message: "Check the order of the application-cycle dates." });
    }
  }
});

export const applicationCycleDateLabels = {
  opens_on: "Applications open", closes_on: "Apply by", offers_by: "Offers issued by", enrol_by: "Accept offer and complete enrolment by"
} as const;

export function applicationCycleConfirmation(cycle: ApplicationCycle | null, now = new Date()) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const format = (value: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" }).format(new Date(`${value}T12:00:00Z`));
  const phase = !cycle ? "unconfigured" : cycle.closed || (cycle.closes_on && today > cycle.closes_on) ? "closed"
    : cycle.opens_on && today < cycle.opens_on ? "upcoming" : cycle.opens_on ? "open" : "unconfigured";
  const message = phase === "closed" ? `Applications for ${cycle!.name} have closed. The admissions team will contact you about the next available opportunity.`
    : phase === "upcoming" ? `Applications open on ${format(cycle!.opens_on!)}. The admissions team will contact you closer to the opening date with the next steps.`
    : phase === "open" ? `Applications opened on ${format(cycle!.opens_on!)}. The admissions team will review your registration of interest and contact you about receiving an application link.`
    : "The admissions team will contact you with the application dates and next steps.";
  return { phase, message, dates: cycle ? Object.entries(applicationCycleDateLabels).flatMap(([key, label]) => {
    const value = cycle[key as keyof typeof applicationCycleDateLabels];
    return value ? [{ label, value: format(value) }] : [];
  }) : [] };
}
