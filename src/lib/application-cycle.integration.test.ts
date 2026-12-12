import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let db: PGlite;
const admin = randomUUID(); const teacher = randomUUID();
const first = { id: randomUUID(), name: "First cycle", opens_on: "2026-11-30", closes_on: null, offers_by: "2026-12-30", enrol_by: "2027-01-08", closed: false, publish: true };
const save = (input = first, revision = 0, request = randomUUID()) => db.query("select save_application_cycle($1::jsonb,$2,$3)", [JSON.stringify(input), revision, request]);
const read = async () => (await db.query<{ value: Record<string, unknown> }>("select read_public_application_cycle() value")).rows[0].value;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`create role anon; create role authenticated; create role service_role; create schema auth; create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.actor',true),'')::uuid $$;`);
  await db.exec(readFileSync("supabase/migrations/0001_betar_lms_schema.sql", "utf8").replace('create extension if not exists "pgcrypto";', ""));
  await db.exec(readFileSync("supabase/migrations/0089_public_application_cycles.sql", "utf8"));
  await db.exec(`insert into auth.users values('${admin}'),('${teacher}'); insert into staff_profiles(id,full_name,role) values('${admin}','Admin','admin'),('${teacher}','Teacher','teacher');`);
  await db.query("select set_config('test.actor',$1,false)", [admin]);
}, 30000);
afterAll(async () => db?.close());
describe("public application-cycle persistence", () => {
  it("publishes safely, recovers a retried save, and rejects stale edits", async () => {
    expect(await read()).toBeNull();
    const request = randomUUID();
    await save(first, 0, request); await save(first, 0, request);
    expect(await read()).toMatchObject({ name: first.name, opens_on: first.opens_on });
    await expect(save({ ...first, name: "Stale" }, 0)).rejects.toThrow("changed");
    await expect(save({ ...first, name: "Changed retry" }, 1, request)).rejects.toThrow("already used");
    expect((await db.query("select * from audit_events where action='save_public_application_cycle'")).rows).toHaveLength(1);
  });
  it("keeps draft/previous cycles private and retains them when publication changes", async () => {
    const next = { ...first, id: randomUUID(), name: "Next cycle", publish: false };
    await save(next, 1);
    expect((await read()).name).toBe(first.name);
    await save({ ...next, publish: true }, 2);
    expect((await read()).name).toBe(next.name);
    expect((await db.query("select * from public_application_cycles")).rows).toHaveLength(2);
  });
  it("enforces admin access and denies direct table access", async () => {
    for (const actor of [teacher, ""]) {
      await db.query("select set_config('test.actor',$1,false)", [actor]);
      await expect(save(first, 3)).rejects.toThrow("administrator");
      await expect(db.query("select read_application_cycle_settings()")).rejects.toThrow("administrator");
      expect(await read()).not.toBeNull();
    }
    await db.query("select set_config('test.actor',$1,false)", [admin]);
    expect((await db.query<{ allowed: boolean }>("select has_table_privilege('anon','public_application_cycles','SELECT') allowed")).rows[0].allowed).toBe(false);
  });
  it("rolls back edits when audit fails", async () => {
    await db.exec("create function fail_cycle_audit() returns trigger language plpgsql as $$ begin raise exception 'Audit unavailable'; end $$; create trigger fail_cycle_audit before insert on audit_events for each row execute function fail_cycle_audit();");
    try { await expect(save({ ...first, name: "Must roll back" }, 3)).rejects.toThrow("Audit unavailable"); }
    finally { await db.exec("drop trigger fail_cycle_audit on audit_events;"); }
    expect((await read()).name).toBe("Next cycle");
  });
});
