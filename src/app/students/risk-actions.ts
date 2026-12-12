"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requirePermission } from "@/lib/auth";
import { createSupabaseServerClient } from "@/lib/supabase";
import { readStudentRiskSummaries } from "@/lib/student-risk-store";
import { riskCommandSchema, type StudentRiskReview } from "@/lib/student-risk";

export async function loadStudentRisk(studentId: string): Promise<{ ok: true; review: StudentRiskReview } | { ok: false; error: string }> {
  await requirePermission("manage_admissions");
  try {
    const id = z.uuid().parse(studentId);
    const summary = (await readStudentRiskSummaries([id])).get(id);
    if (!summary) throw new Error("Student not found.");
    const client = await createSupabaseServerClient();
    const { data, error } = await client.from("audit_events").select("action,created_at,metadata,actor_user_id").eq("entity_type", "student").eq("entity_id", id).like("action", "student_risk.%").order("created_at", { ascending: false }).limit(50);
    if (error) throw new Error("Risk decision history could not be loaded.");
    const actorIds = [...new Set([...data.map(event => event.actor_user_id), summary.decision?.actor_id].filter(Boolean))];
    const { data: staff, error: staffError } = actorIds.length ? await client.from("staff_profiles").select("id,full_name").in("id", actorIds) : { data: [], error: null };
    if (staffError) throw new Error("Risk decision authors could not be loaded.");
    const names = new Map(staff?.map(actor => [actor.id, actor.full_name]));
    if (summary.decision) summary.decision.actor_name = names.get(summary.decision.actor_id) ?? "Administrator";
    return { ok: true, review: { summary, revision: summary.decision?.revision ?? 0, history: data.map(event => ({ ...event, actor_name: names.get(event.actor_user_id) ?? "System" })) } };
  } catch (error) { return { ok: false, error: error instanceof Error ? error.message : "Risk review could not be loaded." }; }
}

export async function saveStudentRisk(input: unknown) {
  await requirePermission("manage_admissions");
  const parsed = riskCommandSchema.safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "Choose a risk level and enter an administrator reason." };
  const { studentId, expectedRevision, level, reason, requestId } = parsed.data;
  const client = await createSupabaseServerClient();
  const { error } = await client.rpc("save_student_risk", { student_key: studentId, expected_revision: expectedRevision, selected_level: level, change_reason: reason, request_key: requestId });
  if (error) return { ok: false as const, error: error.message };
  for (const path of ["/", "/students", `/students/${studentId}`, "/staff"]) revalidatePath(path);
  return { ok: true as const };
}
