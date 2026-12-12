-- Public recruitment dates are informational, independent of operational deadlines.
create table public.public_application_cycles (
  id uuid primary key,
  name text not null check (length(trim(name)) between 1 and 120),
  opens_on date,
  closes_on date,
  offers_by date,
  enrol_by date,
  closed boolean not null default false,
  created_at timestamptz not null default now(),
  check (opens_on is null or closes_on is null or opens_on <= closes_on),
  check (opens_on is null or offers_by is null or opens_on <= offers_by),
  check (offers_by is null or enrol_by is null or offers_by <= enrol_by),
  check (closes_on is null or enrol_by is null or closes_on <= enrol_by)
);
create table public.public_application_cycle_state (
  singleton boolean primary key default true check (singleton),
  published_id uuid references public.public_application_cycles(id),
  revision integer not null default 0,
  last_request uuid,
  last_payload jsonb
);
insert into public.public_application_cycle_state(singleton) values(true);
alter table public.public_application_cycles enable row level security;
alter table public.public_application_cycle_state enable row level security;
revoke all on public.public_application_cycles, public.public_application_cycle_state from anon, authenticated, service_role;

create function public.read_public_application_cycle() returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('id',c.id,'name',c.name,'opens_on',c.opens_on,'closes_on',c.closes_on,
    'offers_by',c.offers_by,'enrol_by',c.enrol_by,'closed',c.closed)
  from public.public_application_cycle_state s join public.public_application_cycles c on c.id=s.published_id;
$$;
revoke all on function public.read_public_application_cycle() from public;
grant execute on function public.read_public_application_cycle() to anon, authenticated;

create function public.read_application_cycle_settings() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if auth.uid() is null or public.is_admin() is not true then raise exception 'An active administrator is required'; end if;
  return (select jsonb_build_object('revision',s.revision,'published_id',s.published_id,
    'cycles',coalesce((select jsonb_agg(to_jsonb(c) order by c.created_at desc,c.id) from public.public_application_cycles c),'[]'::jsonb))
    from public.public_application_cycle_state s);
end;
$$;
revoke all on function public.read_application_cycle_settings() from public, anon, service_role;
grant execute on function public.read_application_cycle_settings() to authenticated;

create function public.save_application_cycle(input jsonb, expected_revision integer, request_key uuid) returns integer
language plpgsql security definer set search_path = public as $$
declare
  previous public.public_application_cycle_state;
  previous_cycle jsonb;
  cycle_key uuid;
  publish_cycle boolean;
  field_name text;
begin
  if auth.uid() is null or public.is_admin() is not true then raise exception 'An active administrator is required'; end if;
  if request_key is null or jsonb_typeof(input) is distinct from 'object'
    or not (input ?& array['id','name','opens_on','closes_on','offers_by','enrol_by','closed','publish'])
    or input - array['id','name','opens_on','closes_on','offers_by','enrol_by','closed','publish'] <> '{}'::jsonb
    or jsonb_typeof(input->'name') is distinct from 'string'
    or jsonb_typeof(input->'closed') is distinct from 'boolean'
    or jsonb_typeof(input->'publish') is distinct from 'boolean' then raise exception 'Invalid application-cycle fields'; end if;
  foreach field_name in array array['opens_on','closes_on','offers_by','enrol_by'] loop
    if input->field_name <> 'null'::jsonb and (jsonb_typeof(input->field_name) <> 'string' or input->>field_name !~ '^\d{4}-\d{2}-\d{2}$') then
      raise exception 'Enter valid calendar dates';
    end if;
  end loop;
  cycle_key := (input->>'id')::uuid;
  publish_cycle := (input->>'publish')::boolean;
  select * into previous from public.public_application_cycle_state for update;
  if previous.last_request = request_key then
    if previous.last_payload = input then return previous.revision; end if;
    raise exception 'This request was already used for another change. Reopen the settings.';
  end if;
  if expected_revision is null or previous.revision <> expected_revision then
    raise exception 'Application-cycle settings changed. Reopen the settings and review the latest dates.';
  end if;
  select to_jsonb(c) into previous_cycle from public.public_application_cycles c where id=cycle_key;
  insert into public.public_application_cycles(id,name,opens_on,closes_on,offers_by,enrol_by,closed)
    values(cycle_key,trim(input->>'name'),(input->>'opens_on')::date,(input->>'closes_on')::date,
      (input->>'offers_by')::date,(input->>'enrol_by')::date,(input->>'closed')::boolean)
    on conflict(id) do update set name=excluded.name,opens_on=excluded.opens_on,closes_on=excluded.closes_on,
      offers_by=excluded.offers_by,enrol_by=excluded.enrol_by,closed=excluded.closed;
  update public.public_application_cycle_state set revision=previous.revision+1,last_request=request_key,last_payload=input,
    published_id=case when publish_cycle then cycle_key when previous.published_id=cycle_key then null else previous.published_id end where singleton=true;
  insert into public.audit_events(actor_user_id,action,entity_type,entity_id,metadata)
    values(auth.uid(),'save_public_application_cycle','public_application_cycle',cycle_key,
      jsonb_build_object('before',previous_cycle,'after',input,'previous_published_id',previous.published_id,
        'revision',previous.revision+1,'request_id',request_key));
  return previous.revision+1;
end;
$$;
revoke all on function public.save_application_cycle(jsonb,integer,uuid) from public, anon, service_role;
grant execute on function public.save_application_cycle(jsonb,integer,uuid) to authenticated;
