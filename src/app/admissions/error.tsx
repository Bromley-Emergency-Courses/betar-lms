"use client";

import { WorkspaceReadError } from "@/components/workspace-read-state";

export default function ErrorPage(props: { error: Error & { digest?: string }; retry: () => void }) {
  return <WorkspaceReadError title="Admissions records" {...props} />;
}
