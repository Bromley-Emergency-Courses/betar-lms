"use client";

import { useId, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { createPortal } from "react-dom";
import { loadEnrolmentRemoval, previewEnrolmentRemoval, saveEnrolmentRemoval } from "@/app/students/removal-actions";
import { removalRecordHref, type RemovalItem, type RemovalPreview, type RemovalReview } from "@/lib/enrolment-removal";
import { useTaskDialogGuard } from "./use-task-dialog-guard";
import styles from "./student-workspace.module.css";

const detailLabels: Record<string, string> = { component: "Component", component_type: "Component", score: "Score", passed: "Passed", concern_level: "Concern", occurred_on: "Date", taken_on: "Sitting", session_date: "Session", status: "Status", credits: "Credits", grade: "Grade", kind: "Decision", value: "Value", state: "State", expected_amount_pence: "Expected", paid_amount_pence: "Paid", invoice_amount_pence: "Invoiced", payment_status: "Payment", records: "Retained records", reason: "Reason", origin: "Source", sitting_date: "Sitting", ordinal: "Sitting order", active: "Currently accepted", total_score: "Presentation total", actor_name: "Recorded by", created_at: "Recorded", revision: "Revision", summary: "Observation", comments: "Comments", original_score: "Original score", source: "Imported source", source_table: "Earlier evidence category", first_recorded_at: "First recorded" };
function evidenceValue(key: string, value: unknown): string {
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (key.endsWith("_pence") && typeof value === "number") return new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" }).format(value / 100);
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)) return new Date(value.length === 10 ? `${value}T12:00:00Z` : value).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  if (key === "source" && value && typeof value === "object") { const source = value as Record<string, unknown>; return `${source.system} · ${source.key} · ${source.state}`; }
  if (typeof value === "object") return JSON.stringify(value);
  return String(value).replaceAll("_", " ");
}
function EvidenceDetails({ item }: { item: RemovalItem }) {
  const entries = Array.isArray(item.details.entries) ? item.details.entries as Record<string, unknown>[] : [];
  return <><dl className={styles.facts}>{Object.entries(item.details).filter(([key, value]) => key in detailLabels && value !== null).map(([key, value]) => <div key={key}><dt>{detailLabels[key]}</dt><dd>{evidenceValue(key, value)}</dd></div>)}</dl>
    {entries.length ? <details><summary>View retained records ({entries.length})</summary>{entries.map((entry, index) => <div key={index} className={styles.teachingRecord}>
      <dl className={styles.facts}>{Object.entries(entry).filter(([key, value]) => (key in detailLabels || ["evidence_type", "effective_status", "disposition"].includes(key)) && value !== null).map(([key, value]) => <div key={key}><dt>{detailLabels[key] ?? key.replaceAll("_", " ")}</dt><dd>{evidenceValue(key, value)}</dd></div>)}</dl>
      {entry.projection && typeof entry.projection === "object" ? <p>Outcome: {String((entry.projection as Record<string, unknown>).effective_status ?? "Not recorded")} · Credits: {String((entry.projection as Record<string, unknown>).awarded_credits ?? "Not recorded")}</p> : null}
      <details><summary>Record references and available detail</summary><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{JSON.stringify(entry, null, 2)}</pre></details>
      {item.table === "enrolment_evidence_retention" ? <p>The retention register confirms earlier evidence existed. Original detail that is absent from this review cannot be reconstructed; record your reason for confirming the enrolment was erroneous.</p> : null}
    </div>)}</details> : null}</>;
}

function RemovalDialog({ review, close, saved }: { review: RemovalReview; close: () => void; saved: (message: string) => void }) {
  const title = useId();
  const { pendingRef, setPending, dirtyRef, dialog, requestClose, pending, exitTarget, markDirty, keepEditing, setExitTarget, discard } = useTaskDialogGuard(close);
  const [requestId] = useState(() => crypto.randomUUID());
  const [choices, setChoices] = useState<Record<string, { action: string; destination?: string }>>({});
  const [restoring, setRestoring] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<RemovalPreview | null>(null);
  const confirming = Boolean(preview);
  const operation = review.cancelled ? "restore" : restoring ? "restore_evidence" : "cancel";
  const ready = review.cancelled || Boolean(restoring) || review.items.every(item => choices[item.key]?.action && (choices[item.key].action !== "move" || choices[item.key].destination));
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!ready || pendingRef.current) return;
    const fields = new FormData(event.currentTarget);
    pendingRef.current = true; setPending(true); setError("");
    try {
      const command = { requestId, enrolmentId: review.enrolmentId, studentId: review.studentId, token: review.token,
        operation, reason: String(fields.get("reason") ?? ""), confirmed: confirming ? fields.get("confirmed") === "on" : true,
        choices: review.cancelled ? [] : restoring ? [{ key: restoring, action: "restore" }] : review.items.map(item => ({ key: item.key, ...choices[item.key] })) };
      if (!preview) {
        const result = await previewEnrolmentRemoval(command);
        if (result.ok) setPreview(result.preview); else setError(result.error);
        return;
      }
      const result = await saveEnrolmentRemoval({ ...command, impactToken: preview.impactToken });
      if (!result.ok) { setError(result.error); return; }
      dirtyRef.current = false;
      saved(operation === "cancel" ? "Erroneous enrolment removed. Evidence and review history have been retained." : operation === "restore" ? "Enrolment restored. Evidence decisions and valid reassignments are unchanged." : "Selected evidence restored and outcomes recalculated.");
    } catch { setError("The save could not be confirmed. Keep this review and reopen the saved record before retrying."); }
    finally { pendingRef.current = false; setPending(false); }
  }
  return <dialog ref={dialog} className={`${styles.dialog} ${styles.enrolmentDialog}`} aria-labelledby={title} onCancel={event => { event.preventDefault(); requestClose(); }}>
    <header className={styles.dialogHeader}><h2 id={title}>{review.cancelled ? "Restore enrolment" : restoring ? "Restore selected evidence" : "Remove mistaken enrolment"}</h2><button type="button" className={styles.button} disabled={pending} onClick={requestClose}>Close</button></header>
    <form className={styles.dialogBody} onSubmit={submit}>
      <p><strong>{review.enrolmentLabel}</strong></p>
      <p>Corrections saved in another tab are already saved. Close and reopen this review after correcting a record; the final save rejects outdated evidence.</p>
      <p>{review.cancelled ? "Restore the original enrolment and recalculate from current facts. Valid moves and excluded evidence will stay as they are." : "Review each record linked to this enrolment. Keep valid shared records, explicitly move eligible evidence, or mark erroneous records Added in error. Original evidence and audit history are retained."}</p>
      <fieldset className={styles.taskFields} disabled={pending || Boolean(exitTarget)}>
        {!review.cancelled && !confirming ? review.items.map(item => <article className={styles.teachingRecord} key={item.key}>
          <strong>{item.label}{item.excluded ? " — Added in error" : ""}</strong>
          <p className={styles.muted}>{item.scope === "shared" ? "Shared across this teaching term. Removing this enrolment will not change this record." : item.scope === "history" ? "Retained history must remain available. Confirm reviewing the available history; expand the retained records below to see the available details." : "This record belongs to the enrolment being reviewed."}</p>
          <EvidenceDetails item={item} />
          {item.scope !== "history" ? <a href={removalRecordHref(review.studentId, review.enrolmentId, item)} target="_blank" rel="noopener noreferrer" className={styles.textButton}>Open this record in a new tab</a> : null}
          {item.excluded && !["module_assessment_arrangements", "enrolment_assessment_overrides"].includes(item.table) ? <button type="button" className={styles.button} onClick={() => { setRestoring(item.key); markDirty(); }}>Restore this evidence separately</button> : null}
          {!restoring ? <label>Review decision<select value={choices[item.key]?.action ?? ""} onChange={event => { setChoices(current => ({ ...current, [item.key]: { action: event.target.value } })); markDirty(); }}>
            <option value="">Choose what should happen</option>{item.scope === "shared" ? <option value="keep">Keep this shared record</option> : item.scope === "history" ? <option value="acknowledge">History reviewed — retain for audit</option> : <><option value="exclude">{item.excluded ? "Keep excluded as added in error" : "Mark Added in error"}</option>{item.canMove && !item.excluded ? <option value="move">Move to the correct enrolment</option> : null}</>}
          </select></label> : null}
          {choices[item.key]?.action === "move" ? <label>Correct enrolment<select required value={choices[item.key]?.destination ?? ""} onChange={event => { setChoices(current => ({ ...current, [item.key]: { action: "move", destination: event.target.value } })); markDirty(); }}><option value="">Choose an existing enrolment</option>{review.destinations.map(destination => <option key={destination.id} value={destination.id}>{destination.label}</option>)}</select></label> : null}
        </article>) : null}
        {!review.items.length && !review.cancelled ? <p>No linked evidence needs a separate decision.</p> : null}
        <label>Administrator reason<textarea name="reason" required maxLength={4000} onChange={markDirty} /></label>
        {preview ? <div className={styles.notice}><strong>Confirm the reviewed changes</strong>
          {operation === "cancel" ? <><p>This enrolment will leave normal module lists and academic calculations. Its current {review.credits} awarded credits will no longer count. Other module requirements will be recalculated.</p><ul>{review.items.map(item => <li key={item.key}>{item.label}: {choices[item.key]?.action === "move" ? `move to ${review.destinations.find(destination => destination.id === choices[item.key].destination)?.label}` : choices[item.key]?.action === "keep" ? "keep unchanged" : choices[item.key]?.action === "acknowledge" ? "retain reviewed history" : "exclude as added in error"}</li>)}</ul></> : <p>{operation === "restore" ? "Restore only the enrolment. Existing evidence exclusions and valid corrections will remain in place." : `Restore only: ${review.items.find(item => item.key === restoring)?.label}. Current outcomes and risk will be recalculated.`}</p>}
          <p>Current calculation after these changes:</p><ul>{preview.impact.map(row => <li key={row.enrolmentId}><strong>{row.label}</strong>: {row.before.status} → {row.after.status}; credits {row.before.credits} → {row.after.credits}{row.after.indicators.length ? ` · ${row.after.indicators.join(", ")}` : ""}</li>)}</ul>
          <label className={styles.confirmation}><input type="checkbox" name="confirmed" required onChange={markDirty} />I have reviewed these consequences and confirm the change.</label>
        </div> : null}
      </fieldset>
      {review.history.length ? <details><summary>Removal and restoration history</summary><ul>{review.history.map((entry, index) => <li key={index}>{entry.cancelled ? "Removed" : "Restored"} · {entry.actor} · {new Date(entry.createdAt).toLocaleString("en-GB")} — {entry.reason}</li>)}</ul></details> : null}
      {error ? <p role="alert" className={styles.notice}>{error}</p> : null}
      {exitTarget ? <div role="alert"><p>Discard this unsaved review?</p><button type="button" className={styles.button} ref={keepEditing} onClick={() => setExitTarget(null)}>Keep reviewing</button><button type="button" className={styles.button} onClick={discard}>Discard review</button></div> : <footer className={styles.toolbar}>
        <button className={styles.primaryButton} disabled={pending || !ready}>{pending ? confirming ? "Saving…" : "Calculating impact…" : confirming ? operation === "cancel" ? "Remove erroneous enrolment" : "Confirm restoration" : "Review changes"}</button>
        {confirming ? <button type="button" className={styles.button} disabled={pending} onClick={() => setPreview(null)}>Back to evidence</button> : null}
        <button type="button" className={styles.button} disabled={pending} onClick={requestClose}>Cancel</button>
      </footer>}
    </form>
  </dialog>;
}

export function EnrolmentRemovalButton({ enrolmentId, cancelled = false, onSaved }: { enrolmentId: string; cancelled?: boolean; onSaved?: (message: string) => void }) {
  const [review, setReview] = useState<RemovalReview | null>(null);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState("");
  const router = useRouter();
  async function open() {
    setLoading(true); setMessage("");
    try { const result = await loadEnrolmentRemoval(enrolmentId); if (result.ok) setReview(result.review); else setMessage(result.error); }
    catch { setMessage("Evidence could not be loaded. Please try again."); }
    finally { setLoading(false); }
  }
  return <><button type="button" className={styles.textButton} disabled={loading} onClick={open}>{loading ? "Loading evidence…" : cancelled ? "Restore enrolment" : "Remove mistaken enrolment"}</button>{message ? <p role="status">{message}</p> : null}{review ? createPortal(<RemovalDialog review={review} close={() => setReview(null)} saved={notice => { setReview(null); setMessage(notice); router.refresh(); onSaved?.(notice); }} />, document.body) : null}</>;
}
