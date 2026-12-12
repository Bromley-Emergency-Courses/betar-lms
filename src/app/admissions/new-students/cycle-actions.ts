"use server";

import { revalidatePath } from "next/cache";
import { requirePermission } from "@/lib/auth";
import { applicationCycleCommandSchema } from "@/lib/application-cycle";
import { getApplicationCycleSettings } from "@/lib/application-cycle-data";
import { createSupabaseServerClient, isSupabaseConfigured } from "@/lib/supabase";

export async function loadApplicationCycleSettings() {
  try { return { ok: true as const, settings: await getApplicationCycleSettings() }; }
  catch (error) { return { ok: false as const, error: error instanceof Error ? error.message : "Settings could not be loaded." }; }
}

export async function saveApplicationCycle(input: unknown) {
  await requirePermission("manage_admissions");
  const parsed = applicationCycleCommandSchema.safeParse(input);
  if (!parsed.success) return { ok: false as const, error: parsed.error.issues.map(issue => issue.message).join(" ") };
  if (!isSupabaseConfigured()) return { ok: false as const, error: "Connect a database to save application-cycle dates." };
  const client = await createSupabaseServerClient();
  const { data, error } = await client.rpc("save_application_cycle", {
    input: parsed.data.cycle, expected_revision: parsed.data.expectedRevision, request_key: parsed.data.requestId
  });
  if (error) return { ok: false as const, error: error.message };
  revalidatePath("/apply");
  revalidatePath("/admissions/new-students");
  return { ok: true as const, revision: data as number };
}
