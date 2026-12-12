"use client";

import { useId, useState, type FormEvent } from "react";
import { loadApplicationCycleSettings, saveApplicationCycle } from "@/app/admissions/new-students/cycle-actions";
import { applicationCycleDateLabels, type ApplicationCycleSettings as Settings } from "@/lib/application-cycle";
import { useTaskDialogGuard } from "./use-task-dialog-guard";
import styles from "./admissions-record.module.css";
import dialogStyles from "./student-workspace.module.css";

function CycleEditor({ settings, close, saved }: { settings: Settings; close: () => void; saved: () => void }) {
  const title = useId();
  const [selected, setSelected] = useState(settings.published_id ?? "new");
  const [newId] = useState(() => crypto.randomUUID());
  const [requestId] = useState(() => crypto.randomUUID());
  const [error, setError] = useState("");
  const { pendingRef, setPending, dirtyRef, dialog, requestClose, pending, dirty, exitTarget, markDirty, keepEditing, setExitTarget, discard } = useTaskDialogGuard(close);
  const current = settings.cycles.find(cycle => cycle.id === selected);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pendingRef.current) return;
    const fields = new FormData(event.currentTarget);
    const dates = Object.fromEntries(Object.keys(applicationCycleDateLabels).map(key => [key, String(fields.get(key) ?? "") || null]));
    pendingRef.current = true; setPending(true); setError("");
    try {
      const result = await saveApplicationCycle({ expectedRevision: settings.revision, requestId, cycle: {
        id: current?.id ?? newId, name: String(fields.get("name") ?? ""), ...dates,
        closed: fields.get("closed") === "on", publish: fields.get("publish") === "on"
      } });
      if (!result.ok) { setError(result.error); return; }
      dirtyRef.current = false; saved();
    } catch { setError("The save could not be confirmed. Keep these dates and review the saved settings before retrying."); }
    finally { pendingRef.current = false; setPending(false); }
  }
  return <dialog ref={dialog} className={dialogStyles.dialog} aria-labelledby={title} onCancel={event => { event.preventDefault(); requestClose(); }}>
    <header className={dialogStyles.dialogHeader}><h2 id={title}>Public application-cycle dates</h2><button type="button" className={dialogStyles.button} disabled={pending} onClick={requestClose}>Close</button></header>
    <form onSubmit={submit} className={dialogStyles.dialogBody}>
      <p>One published timetable for PGCert and microcredential registrations of interest. Individual deadlines and staff invitations stay separate.</p>
      <label className={dialogStyles.taskFields}>Cycle<select value={selected} disabled={dirty || pending} onChange={event => setSelected(event.target.value)}>
        <option value="new">Create a new cycle</option>{settings.cycles.map(cycle => <option key={cycle.id} value={cycle.id}>{cycle.name}{settings.published_id === cycle.id ? " — Published" : ""}</option>)}
      </select></label>
      <fieldset key={selected} className={dialogStyles.taskFields} disabled={pending || Boolean(exitTarget)} onChange={markDirty}>
        <label>Cycle name<input name="name" required maxLength={120} defaultValue={current?.name ?? ""} /></label>
        <div className={styles.twoColumns}>{Object.entries(applicationCycleDateLabels).map(([key, label]) => <label key={key}><span>{label} (optional)</span><input type="date" name={key} defaultValue={current?.[key as keyof typeof applicationCycleDateLabels] ?? ""} /></label>)}</div>
        <label className={dialogStyles.confirmation}><input type="checkbox" name="publish" defaultChecked={settings.published_id === selected} />Publish this timetable for new registrations of interest</label>
        <p className={styles.helpText}>Publishing replaces the current public timetable. Previous cycles are kept.</p>
        <label className={dialogStyles.confirmation}><input type="checkbox" name="closed" defaultChecked={current?.closed ?? false} />Show applications as closed on the public confirmation</label>
        <p className={styles.helpText}>The public message also shows closed after the Apply by date. Registrations of interest remain available.</p>
      </fieldset>
      {error ? <p role="alert" className={styles.warningBanner}>{error}</p> : null}
      {exitTarget ? <div role="alert"><p>Discard your unsaved dates?</p><button type="button" ref={keepEditing} onClick={() => setExitTarget(null)}>Keep editing</button><button type="button" onClick={discard}>Discard changes</button></div> : null}
      <footer className={styles.buttonRow}><button type="submit" className={styles.primaryButton} disabled={pending || Boolean(exitTarget)}>{pending ? "Saving…" : "Save public timetable"}</button><button type="button" className={styles.secondaryButton} disabled={pending} onClick={requestClose}>Cancel</button></footer>
    </form>
  </dialog>;
}

export function ApplicationCycleSettings() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  async function open() {
    setPending(true); setMessage("");
    try {
      const result = await loadApplicationCycleSettings();
      if (result.ok) setSettings(result.settings); else setMessage(result.error);
    } catch { setMessage("Settings could not be loaded. Please try again."); }
    finally { setPending(false); }
  }
  return <div className={styles.record}>
    <div><h4>Registration-of-interest message</h4><p className={styles.helpText}>Manage the public application timetable shown after someone registers interest.</p></div>
    <div><button type="button" className={styles.secondaryButton} disabled={pending} onClick={open}>{pending ? "Loading dates…" : "Manage public timetable"}</button></div>
    {message ? <p role="status">{message}</p> : null}
    {settings ? <CycleEditor settings={settings} close={() => setSettings(null)} saved={() => { setSettings(null); setMessage("Public timetable saved. New confirmations will use these settings."); }} /> : null}
  </div>;
}
