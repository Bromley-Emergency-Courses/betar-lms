import "server-only";
import { requirePermission } from "./auth";
import { createSupabaseServerClient, isSupabaseConfigured } from "./supabase";
import { applicationCycleSchema, type ApplicationCycle, type ApplicationCycleSettings } from "./application-cycle";

export async function getPublishedApplicationCycle(): Promise<ApplicationCycle | null> {
  if (!isSupabaseConfigured()) return null;
  try {
    const client = await createSupabaseServerClient();
    const { data, error } = await client.rpc("read_public_application_cycle");
    if (error || !data) return null;
    const parsed = applicationCycleSchema.safeParse(data);
    return parsed.success ? parsed.data : null;
  } catch { return null; } // Optional timetable failure must not turn a saved enquiry into a failed submission.
}

export async function getApplicationCycleSettings(): Promise<ApplicationCycleSettings> {
  await requirePermission("manage_admissions");
  if (!isSupabaseConfigured()) return { revision: 0, published_id: null, cycles: [] };
  const client = await createSupabaseServerClient();
  const { data, error } = await client.rpc("read_application_cycle_settings");
  if (error) throw new Error("Application-cycle settings could not be loaded. Please try again.");
  return data;
}
