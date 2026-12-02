import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

const deadlineMigration = readFileSync("supabase/migrations/0047_new_student_application_deadline.sql", "utf8");
const originalView = deadlineMigration.slice(
  deadlineMigration.indexOf("create or replace view public.staff_new_student_admissions_operations"),
  deadlineMigration.indexOf("create or replace function public.retry_failed_reviewed_admissions_operational_batch")
);
const optimizedView = () => readFileSync("supabase/migrations/0087_admissions_work_item_materialization.sql", "utf8");
const view = "public.staff_new_student_admissions_operations";

async function database() {
  const db = new PGlite();
  await db.exec(`
    create role authenticated;
    create role anonymous;
    create table public.admission_evidence (
      admission_lead_id uuid primary key, person_id uuid, first_name text, last_name text,
      email text, journey_stage text, application_status text, attention_indicators text[],
      primary_next_action text, has_data_inconsistency boolean, target_term_id uuid,
      created_at timestamptz, last_activity_at timestamptz, viewer text
    );
    alter table public.admission_evidence enable row level security;
    create policy visible_evidence on public.admission_evidence for select to authenticated
      using (current_setting('test.visible_owner', true) = 'all' or viewer = current_setting('test.visible_owner', true));
    create view public.staff_new_student_admissions_work_items with (security_invoker = true) as
      select admission_lead_id, person_id, first_name, last_name, email, journey_stage,
        application_status, attention_indicators, primary_next_action, has_data_inconsistency,
        target_term_id, created_at, last_activity_at from public.admission_evidence;
    create table public.terms (id uuid primary key, name text, starts_on date, status text, application_deadline_at timestamptz);
    grant select on public.admission_evidence, public.staff_new_student_admissions_work_items, public.terms to authenticated;
    insert into public.terms values
      ('00000000-0000-4000-8000-000000000001','Published','2027-01-01','published',now()+interval '2 days'),
      ('00000000-0000-4000-8000-000000000002','Past deadline','2025-01-01','closed',now()-interval '2 days'),
      ('00000000-0000-4000-8000-000000000003','Unconfigured','2025-06-01','closed',null);
    insert into public.admission_evidence
    select ('00000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,
      '00000000-0000-4000-8000-000000000099'::uuid, 'Applicant', n::text,
      case when n in (1,2,3,4) then ' SAME@example.test ' else 'applicant-'||n||'@example.test' end,
      case n when 1 then 'closed' when 4 then 'complete' when 8 then 'offer' else 'application' end,
      case when n=7 then 'submitted' else 'draft' end,
      case when n=6 then array['inconsistent'] else '{}'::text[] end,
      case when n in (2,3) then 'record_decision' else 'await_application_submission' end,
      n=6,
      case when n in (5,6,7) then '00000000-0000-4000-8000-000000000002'::uuid
        when n=8 then '00000000-0000-4000-8000-000000000003'::uuid else null end,
      '2025-01-01'::timestamptz + (case when n=3 then 2 else n end)*interval '1 day',
      '2025-01-01'::timestamptz + n*interval '1 day',
      case when n=3 then 'limited' else 'other' end
    from generate_series(1,60) n;
  `);
  await db.exec(originalView);
  return db;
}

async function readAs(db: PGlite, owner: string, statement: string) {
  await db.exec(`set role authenticated; set test.visible_owner = '${owner}';`);
  try { return (await db.query(statement)).rows; }
  finally { await db.exec("reset role;"); }
}

it("preserves duplicate precedence, deadlines, filters, counts and pagination without changing records", async () => {
  const db = await database();
  try {
    const statements = [
      `select * from ${view} order by admission_lead_id`,
      `select * from ${view} where needs_staff_attention order by last_activity_at desc, admission_lead_id limit 25 offset 25`,
      `select count(*) from ${view} where is_ready_to_progress`,
      `select * from ${view} where search_text ilike '%same@example.test%' order by admission_lead_id`,
      `select * from ${view} order by last_activity_at desc, admission_lead_id limit 25 offset 25`
    ];
    const original = [];
    for (const statement of statements) original.push(await readAs(db, "all", statement));
    const before = (await db.query("select * from public.admission_evidence order by admission_lead_id")).rows;
    await db.exec(optimizedView());
    for (const [index, statement] of statements.entries()) expect(await readAs(db, "all", statement)).toEqual(original[index]);
    expect((await db.query("select * from public.admission_evidence order by admission_lead_id")).rows).toEqual(before);
    const rows = original[0];
    expect(rows[2]).toMatchObject({ has_open_email_duplicate: true, duplicate_open_admission_lead_id: "00000000-0000-4000-8000-000000000002", leading_attention_indicator: "duplicate_email", is_ready_to_progress: false });
    expect(rows[3]).toMatchObject({ has_open_email_duplicate: false });
    expect(rows[4]).toMatchObject({ application_deadline_state: "overdue", application_reminder_eligible: true });
    expect(rows[5]).toMatchObject({ application_reminder_eligible: false });
    expect(rows[6]).toMatchObject({ application_deadline_state: "submitted" });
    expect(rows[7]).toMatchObject({ application_deadline_state: "not_applicable" });
    await db.exec(originalView);
    expect(await readAs(db, "all", statements[0])).toEqual(original[0]);
  } finally { await db.close(); }
});

it("materializes only caller-visible records and preserves anonymous denial", async () => {
  const db = await database();
  try {
    const before = await readAs(db, "limited", `select * from ${view}`);
    await db.exec(optimizedView());
    const after = await readAs(db, "limited", `select * from ${view}`);
    expect(after).toEqual(before);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ has_open_email_duplicate: false, is_ready_to_progress: true });
    expect(await readAs(db, "nobody", `select * from ${view}`)).toEqual([]);
    const options = await db.query<{ reloptions: string[] }>("select reloptions from pg_class where oid='public.staff_new_student_admissions_operations'::regclass");
    expect(options.rows[0].reloptions).toContain("security_invoker=true");
    await db.exec("set role anonymous;");
    await expect(db.query(`select * from ${view}`)).rejects.toThrow(/permission denied/);
  } finally { await db.close(); }
});
