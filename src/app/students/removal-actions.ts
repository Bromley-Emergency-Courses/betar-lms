"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { requirePermission } from "@/lib/auth";
import { createSupabaseServerClient } from "@/lib/supabase";
import { assessmentOperationsPaused, studentWorkspaceEnabled } from "@/lib/assessment/feature";
import { removalCommandSchema, type RemovalPreview, type RemovalReview } from "@/lib/enrolment-removal";

export async function loadEnrolmentRemoval(enrolmentId: string): Promise<{ ok: true; review: RemovalReview } | { ok: false; error: string }> {
  await requirePermission("manage_course");
  if (!studentWorkspaceEnabled()) return { ok: false, error: "The student workspace is disabled." };
  try {
    const client = await createSupabaseServerClient();
    const { data, error } = await client.rpc("read_enrolment_removal_review", { enrolment_key: z.uuid().parse(enrolmentId) });
    if (error) throw new Error(error.message);
    return { ok: true, review: data };
  } catch (error) { return { ok: false, error: error instanceof Error ? error.message : "The removal review could not be loaded." }; }
}

export async function previewEnrolmentRemoval(input: unknown): Promise<{ ok: true; preview: RemovalPreview } | { ok: false; error: string }> {
  await requirePermission("manage_course");
  if (!studentWorkspaceEnabled() || assessmentOperationsPaused()) return { ok: false, error: "Enrolment changes are currently unavailable." };
  const parsed = removalCommandSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Review each item and enter an administrator reason." };
  const client = await createSupabaseServerClient();
  const { data, error } = await client.rpc("preview_enrolment_removal_review", { command: parsed.data });
  if (error) return { ok: false, error: error.message };
  return { ok: true, preview: data };
}

export async function saveEnrolmentRemoval(input: unknown) {
  await requirePermission("manage_course");
  if (!studentWorkspaceEnabled() || assessmentOperationsPaused()) return { ok: false as const, error: "Enrolment changes are currently unavailable." };
  const parsed = removalCommandSchema.safeParse(input);
  if (!parsed.success) return { ok: false as const, error: "Review each item, enter a reason and confirm the change." };
  const client = await createSupabaseServerClient();
  const { error } = await client.rpc("save_enrolment_removal_review", { command: parsed.data });
  if (error) return { ok: false as const, error: error.message };
  for (const path of ["/", "/students", `/students/${parsed.data.studentId}`, "/assessments", "/staff", "/course", "/exams", "/exports"]) revalidatePath(path);
  return { ok: true as const };
}
