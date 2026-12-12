"use client";

import { useId, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { loadStudentRisk, saveStudentRisk } from "@/app/students/risk-actions";
import { riskLabels, type StudentRiskReview, type StudentRiskSummary } from "@/lib/student-risk";
import { useTaskDialogGuard } from "./use-task-dialog-guard";
import styles from "./student-workspace.module.css";

function RiskEditor({ studentId, review, close, saved }: { studentId: string; review: StudentRiskReview; close: () => void; saved: () => void }) {
  const title = useId();
  const { pendingRef, setPending, dirtyRef, dialog, requestClose, pending, exitTarget, markDirty, keepEditing, setExitTarget, discard } = useTaskDialogGuard(close);
  const [requestId] = useState(() => crypto.randomUUID());
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (pendingRef.current) return;
    const fields = new FormData(event.currentTarget);
    const level = String(fields.get("level"));
    pendingRef.current = true; setPending(true); setError("");
    try {
      const result = await saveStudentRisk({ studentId, expectedRevision: review.revision, requestId, level: level === "automatic" ? null : level, reason: String(fields.get("reason") ?? "") });
      if (!result.ok) { setError(result.error); return; }
      dirtyRef.current = false; saved();
    } catch { setError("The save could not be confirmed. Review the saved decision before retrying; your entries have been kept."); }
    finally { pendingRef.current = false; setPending(false); }
  }
  return <dialog ref={dialog} className={styles.dialog} aria-labelledby={title} onCancel={event => { event.preventDefault(); requestClose(); }}>
    <header className={styles.dialogHeader}><h2 id={title}>Review student risk</h2><button type="button" className={styles.button} disabled={pending} onClick={requestClose}>Close</button></header>
    <form className={styles.dialogBody} onSubmit={submit}>
      <p>Automatically calculated: <strong>{riskLabels[review.summary.calculated]}</strong>. This decision changes student risk only; marks, credits and outstanding assessments stay separate.</p>
      {review.summary.reasons.length ? <ul>{review.summary.reasons.map((reason, index) => <li key={index}>{reason.label}</li>)}</ul> : <p>No current risk indicators.</p>}
      <fieldset className={styles.taskFields} disabled={pending || Boolean(exitTarget)} onChange={markDirty}>
        <label>Risk decision<select name="level" defaultValue={review.summary.needsReview ? "automatic" : review.summary.decision?.level ?? "automatic"}><option value="automatic">Return to automatic</option>{Object.entries(riskLabels).map(([value, label]) => <option key={value} value={value}>{label} — administrator override</option>)}</select></label>
        <label>Reason<textarea name="reason" required maxLength={4000} /></label>
        <p className={styles.muted}>New or changed risk evidence, or a student status change, restores automatic risk and requires a new review.</p>
      </fieldset>
      {review.summary.decision?.reason ? <p>Last decision by {review.summary.decision.actor_name}: {review.summary.decision.reason}</p> : null}
      <details><summary>Recent decision history</summary>{review.history.length ? <ul>{review.history.map((event, index) => <li key={index}>{new Date(event.created_at).toLocaleString("en-GB")} · {event.actor_name} · {event.action.split(".")[1].replaceAll("_", " ")} — {event.metadata.after?.reason ?? event.metadata.cause}</li>)}</ul> : <p>No previous risk decisions.</p>}</details>
      {error ? <p role="alert">{error}</p> : null}
      {exitTarget ? <div role="alert"><p>Discard your unsaved risk decision?</p><button type="button" className={styles.button} ref={keepEditing} onClick={() => setExitTarget(null)}>Keep editing</button><button type="button" className={styles.button} onClick={discard}>Discard changes</button></div> : <footer className={styles.toolbar}><button className={styles.primaryButton} disabled={pending}>{pending ? "Saving…" : "Save risk decision"}</button><button type="button" className={styles.button} disabled={pending} onClick={requestClose}>Cancel</button></footer>}
    </form>
  </dialog>;
}

export function StudentRisk({ studentId, summary, canEdit }: { studentId: string; summary: StudentRiskSummary; canEdit: boolean }) {
  const [review, setReview] = useState<StudentRiskReview | null>(null);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState("");
  const router = useRouter();
  async function open() {
    setLoading(true); setMessage("");
    try { const result = await loadStudentRisk(studentId); if (result.ok) setReview(result.review); else setMessage(result.error); }
    catch { setMessage("Risk review could not be loaded. Please try again."); }
    finally { setLoading(false); }
  }
  return <section className={styles.panel} aria-label="Student risk">
    <div className={styles.sectionHeading}><div><h2>Student risk: {riskLabels[summary.effective]}</h2><p className={styles.muted}>Automatically calculated: {riskLabels[summary.calculated]}{summary.decision?.level && !summary.needsReview ? " · Administrator override applies" : ""}</p></div>{canEdit ? <button type="button" className={styles.button} disabled={loading} onClick={open}>{loading ? "Loading…" : "Review risk"}</button> : null}</div>
    {summary.needsReview ? <p className={styles.notice}>{summary.decision?.changed_because ?? "Risk changed—previous override needs review."} Automatic risk now applies.</p> : null}
    {summary.decision?.reason ? <p>{summary.needsReview ? "Previous decision" : "Administrator decision"}: {summary.decision.reason}{summary.decision.decided_at ? ` · ${new Date(summary.decision.decided_at).toLocaleDateString("en-GB")}` : ""}</p> : null}
    {summary.reasons.length ? <details><summary>Why this risk was calculated</summary><ul>{summary.reasons.map((reason, index) => <li key={index}><Link href={reason.href}>{reason.label}</Link></li>)}</ul></details> : null}
    {message ? <p role="status">{message}</p> : null}
    {review ? <RiskEditor studentId={studentId} review={review} close={() => setReview(null)} saved={() => { setReview(null); setMessage("Risk decision saved."); router.refresh(); }} /> : null}
  </section>;
}
