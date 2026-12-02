"use client";

import Link from "next/link";
import { useTransition } from "react";
import styles from "./workspace-read-state.module.css";

export function WorkspaceLoading({ title }: { title: string }) {
  return <main className={styles.state} aria-busy="true">
    <nav aria-label="Workspace navigation"><Link prefetch={false} href="/students">Students</Link><Link prefetch={false} href="/finance">Finance</Link><Link prefetch={false} href="/">Dashboard</Link></nav>
    <section className="panel" role="status"><h1>{title}</h1><p>Loading records…</p></section>
  </main>;
}

export function WorkspaceReadError({ title, error, retry }: { title: string; error: Error & { digest?: string }; retry: () => void }) {
  const [pending, startTransition] = useTransition();
  return <main className={styles.state}>
    <nav aria-label="Workspace navigation"><Link prefetch={false} href="/students">Students</Link><Link prefetch={false} href="/finance">Finance</Link><Link prefetch={false} href="/">Dashboard</Link></nav>
    <section className="panel" role="alert">
      <h1>{title} could not be loaded</h1>
      <p>The records are temporarily unavailable. Try loading them again.</p>
      <button className="button primary" disabled={pending} onClick={() => startTransition(retry)}>{pending ? "Loading…" : "Try again"}</button>
      {error.digest ? <p className="muted small">Reference: {error.digest}</p> : null}
    </section>
  </main>;
}
