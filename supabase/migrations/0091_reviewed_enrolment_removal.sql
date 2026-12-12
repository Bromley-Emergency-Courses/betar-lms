-- A review records the disposition of evidence; source records and audit remain.
create table public.enrolment_review_operations (
  id uuid primary key,
  enrolment_id uuid not null references public.enrolments(id),
  actor_id uuid not null references public.staff_profiles(id),
  command jsonb not null,
  created_at timestamptz not null default now(),
  event_order bigint generated always as identity
);
create table public.enrolment_lifecycle_reviews (
  id uuid primary key references public.enrolment_review_operations(id),
  enrolment_id uuid not null references public.enrolments(id),
  cancelled boolean not null,
  reason text not null,
  actor_id uuid not null references public.staff_profiles(id),
  created_at timestamptz not null default now(),
  event_order bigint generated always as identity
);
create index enrolment_lifecycle_latest on public.enrolment_lifecycle_reviews(enrolment_id,event_order desc);
create table public.enrolment_evidence_corrections (
  source_table text not null,
  source_id uuid not null,
  enrolment_id uuid not null references public.enrolments(id),
  excluded boolean not null,
  operation_id uuid not null references public.enrolment_review_operations(id),
  primary key(source_table,source_id)
);
create index enrolment_corrections_owner on public.enrolment_evidence_corrections(enrolment_id);
do $$ declare relation text; begin
  foreach relation in array array['enrolment_review_operations','enrolment_lifecycle_reviews','enrolment_evidence_corrections'] loop
    execute format('alter table public.%I enable row level security',relation);
    execute format('revoke all on public.%I from public,anon,authenticated,service_role',relation);
    execute format('create trigger assessment_operational_pause before insert or update or delete or truncate on public.%I for each statement execute function public.guard_paused_assessment_writes()',relation);
  end loop;
  foreach relation in array array['enrolment_review_operations','enrolment_lifecycle_reviews'] loop
    execute format('create trigger immutable_review before update or delete on public.%I for each row execute function public.assessment_immutable()',relation);
  end loop;
end $$;

create or replace function public.enrolment_is_cancelled(enrolment_key uuid) returns boolean
language sql stable security definer set search_path=public as $$
  select coalesce((select cancelled from public.enrolment_lifecycle_reviews where enrolment_id=enrolment_key order by event_order desc limit 1),
    exists(select 1 from public.enrolment_cancellations where enrolment_id=enrolment_key));
$$;
create function public.enrolment_evidence_excluded(relation text, record_key uuid) returns boolean
language sql stable security definer set search_path=public as $$
  select coalesce((select excluded from public.enrolment_evidence_corrections where source_table=relation and source_id=record_key),false);
$$;
revoke all on function public.enrolment_evidence_excluded(text,uuid) from public,anon;
grant execute on function public.enrolment_evidence_excluded(text,uuid) to authenticated,service_role;

-- Thin invoker views are the ordinary read surface. Raw rows stay available for audit.
do $$ declare relation text; begin
  foreach relation in array array['encounter_logs','assessment_attempts','presentation_scores','exam_results'] loop
    execute format('create view public.current_%I with (security_invoker=true) as select * from public.%I where not public.enrolment_evidence_excluded(%L,id)',relation,relation,relation);
    execute format('revoke all on public.current_%I from public,anon,authenticated,service_role',relation);
    execute format('grant select on public.current_%I to authenticated,service_role',relation);
  end loop;
end $$;

-- Preserve the established row type while hiding excluded legacy awards on normal reads.
do $$ declare columns text; begin
  select string_agg(case attname
    when 'status' then 'case when public.enrolment_evidence_excluded(''enrolment_baseline'',e.id) then ''planned''::public.enrolment_status else e.status end as status'
    when 'credits_awarded' then 'case when public.enrolment_evidence_excluded(''enrolment_baseline'',e.id) then 0 else e.credits_awarded end as credits_awarded'
    when 'final_mark' then '(case when not public.enrolment_evidence_excluded(''enrolment_baseline'',e.id) then e.final_mark end)::numeric(5,2) as final_mark'
    when 'grade' then 'case when not public.enrolment_evidence_excluded(''enrolment_baseline'',e.id) then e.grade end as grade'
    else format('e.%I',attname) end,',' order by attnum) into columns
  from pg_attribute where attrelid='public.enrolments'::regclass and attnum>0 and not attisdropped;
  execute 'create or replace view public.active_module_enrolments with (security_invoker=true) as select '||columns||' from public.enrolments e where not public.enrolment_is_cancelled(e.id)';
end $$;

-- Retarget only academic/teaching read functions, preserving their established logic.
-- Audits, write commands and source validators deliberately retain the original tables.
do $$ declare routine record; definition text; relation text; begin
  for routine in select p.oid from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public' and (p.proname like 'assessment_evaluate%' or p.proname in
      ('student_teaching_presentation_pending','student_presentation_offering','read_student_teaching_options','student_teaching_plan_options')) loop
    definition:=pg_get_functiondef(routine.oid);
    foreach relation in array array['encounter_logs','assessment_attempts','presentation_scores','exam_results'] loop
      definition:=replace(definition,'from public.'||relation||' ','from public.current_'||relation||' ');
      definition:=replace(definition,'join public.'||relation||' ','join public.current_'||relation||' ');
    end loop;
    execute definition;
  end loop;
end $$;

-- Preserve the existing historical row projection; only exclude explicitly reviewed records.
do $$ declare definition text; begin
  definition:=rtrim(pg_get_viewdef('public.assessment_historical_results'::regclass,true),E';\n ');
  execute 'create or replace view public.assessment_historical_results with (security_invoker=true) as '
    ||definition||' where not public.enrolment_evidence_excluded(''exam_results'',effective.id)';
end $$;

alter function public.assessment_evaluate(uuid,date,uuid) rename to assessment_evaluate_before_removal_review;
revoke all on function public.assessment_evaluate_before_removal_review(uuid,date,uuid) from public,anon,authenticated,service_role;
create function public.assessment_evaluate(enrolment_key uuid,evaluation_date date default current_date,plan_override uuid default null) returns jsonb
language plpgsql stable security definer set search_path=public as $$
declare projection jsonb; baseline_excluded boolean; results jsonb; calculation jsonb; practical boolean; module_credits integer;
  effective_status text; indicators jsonb; credits integer; decision jsonb;
begin
  if public.enrolment_is_cancelled(enrolment_key) then return null; end if;
  baseline_excluded:=public.enrolment_evidence_excluded('enrolment_baseline',enrolment_key);
  projection:=public.assessment_evaluate_before_removal_review(enrolment_key,evaluation_date,plan_override);
  if projection->'historical'->>'protected' is distinct from 'true' then
    if baseline_excluded then return public.assessment_evaluate_current_rules(enrolment_key,evaluation_date,plan_override); end if;
    return projection;
  end if;
  if not baseline_excluded and not exists(select 1 from public.enrolment_evidence_corrections
    where enrolment_id=enrolment_key and source_table='exam_results') then return projection; end if;
  -- Historical amendments cache their original calculation. Reviewed exclusions require
  -- a fresh calculation from the remaining records, without historical teaching requirements.
  select coalesce(jsonb_agg(to_jsonb(r)),'[]') into results from public.assessment_historical_results r where enrolment_id=enrolment_key;
  select m.mode='practical',m.credits into practical,module_credits from public.enrolments e
    join public.module_offerings o on o.id=e.offering_id join public.course_modules m on m.id=o.module_id where e.id=enrolment_key;
  calculation:=public.historical_exam_calculation(results,practical or exists(select 1 from jsonb_array_elements(results) r where r->>'component'='practical'),module_credits);
  if jsonb_array_length(results)=0 then calculation:=calculation||jsonb_build_object('calculated_status','Planned'); end if;
  effective_status:=calculation->>'calculated_status'; indicators:=calculation->'calculated_indicators';
  for decision in select value from jsonb_array_elements(coalesce(projection->'overrides','[]')) loop
    if decision->>'kind'='status' then effective_status:=decision->>'value';
    elsif decision->>'kind'='indicator' then
      select coalesce(jsonb_agg(value),'[]') into indicators from jsonb_array_elements(indicators) where value#>>'{}'<>decision->>'indicator';
      if decision->'value'='true'::jsonb then indicators:=indicators||jsonb_build_array(decision->>'indicator'); end if;
    end if;
  end loop;
  credits:=case when not baseline_excluded and coalesce((projection->'historical'->>'credits')::integer,0)>0 then (projection->'historical'->>'credits')::integer
    when effective_status='Pass' then module_credits else 0 end;
  for decision in select value from jsonb_array_elements(coalesce(projection->'overrides','[]')) where value->>'kind'='credits' loop credits:=(decision->>'value')::integer; end loop;
  return projection||(calculation-'module_credits')||jsonb_build_object('effective_status',effective_status,'effective_indicators',indicators,'awarded_credits',credits,
    'recommended_credits',case when effective_status='Pass' then module_credits else 0 end,
    'historical',projection->'historical'||jsonb_build_object('baseline_excluded',baseline_excluded,'scores_amended',true,'teaching_requirements_ignored',true));
end;
$$;
revoke all on function public.assessment_evaluate(uuid,date,uuid) from public,anon,authenticated,service_role;

create or replace view public.assessment_outcomes with (security_invoker=true) as
select e.id enrolment_id,s.id student_id,coalesce(s.cccu_student_id,s.temporary_id) student_identifier,
  s.first_name||' '||s.last_name student_name,m.code module_code,m.title module_title,t.name original_cohort,
  public.read_enrolment_assessment(e.id) assessment,
  case when public.enrolment_evidence_excluded('enrolment_baseline',e.id) then 'planned'::public.enrolment_status else e.status end legacy_status,
  (case when not public.enrolment_evidence_excluded('enrolment_baseline',e.id) then e.final_mark end)::numeric(5,2) legacy_final_mark,
  case when not public.enrolment_evidence_excluded('enrolment_baseline',e.id) then e.grade end legacy_grade,
  case when public.enrolment_evidence_excluded('enrolment_baseline',e.id) then 0 else e.credits_awarded end legacy_credits,
  s.temporary_id temporary_identifier,t.id original_term_id,m.credits module_credits
from public.active_module_enrolments e join public.students s on s.id=e.student_id
join public.module_offerings o on o.id=e.offering_id join public.course_modules m on m.id=o.module_id join public.terms t on t.id=o.term_id;

create function public.enrolment_review_items(enrolment_key uuid) returns jsonb
language plpgsql stable security definer set search_path=public as $$
declare e public.enrolments; term_key uuid; relation text; records jsonb; row_data jsonb;
  result jsonb:='[]'; shared boolean; fk record;
begin
  select * into strict e from public.enrolments where id=enrolment_key;
  select term_id into term_key from public.module_offerings where id=e.offering_id;
  foreach relation in array array['module_assessment_attempts','module_assessment_arrangements','enrolment_assessment_overrides',
    'exam_results','encounter_logs','assessment_attempts','presentation_scores','attendance_records','expected_attendance','finance_records'] loop
    shared:=relation in ('attendance_records','expected_attendance','finance_records');
    if relation in ('module_assessment_attempts','module_assessment_arrangements','enrolment_assessment_overrides') then
      execute format('select coalesce(jsonb_agg(to_jsonb(r) order by r.id),''[]''::jsonb) from public.%I r where enrolment_id=$1',relation) into records using enrolment_key;
    elsif relation in ('attendance_records','expected_attendance') then
      execute format('select coalesce(jsonb_agg(to_jsonb(r)||jsonb_build_object(''session_date'',s.session_date,''term_id'',s.term_id) order by r.session_id),''[]''::jsonb) from public.%I r join public.attendance_sessions s on s.id=r.session_id where r.student_id=$1 and s.term_id=$2',relation) into records using e.student_id,term_key;
    elsif relation='finance_records' then
      select coalesce(jsonb_agg(to_jsonb(r) order by r.id),'[]') into records from public.finance_records r where student_id=e.student_id and term_id=term_key;
    else
      execute format('select coalesce(jsonb_agg(to_jsonb(r) order by r.id),''[]''::jsonb) from public.%I r where student_id=$1 and offering_id=$2',relation) into records using e.student_id,e.offering_id;
    end if;
    if relation='exam_results' then
      select records||coalesce(jsonb_agg(to_jsonb(h)||jsonb_build_object('id',h.result_id,'component_type',h.component)),'[]') into records
      from (select distinct on(result_id) * from public.assessment_historical_score_changes
        where enrolment_id=e.id and original_result_id is null order by result_id,revision desc) h;
    end if;
    for row_data in select value from jsonb_array_elements(records) loop
      if relation='exam_results' then
        row_data:=row_data||coalesce((select to_jsonb(h)-array['id','enrolment_id','result_id','original_result_id']
          ||jsonb_build_object('original_score',row_data->'score','component_type',h.component)
          from public.assessment_historical_score_changes h where h.result_id=(row_data->>'id')::uuid order by h.revision desc limit 1),'{}');
      end if;
      if relation='module_assessment_attempts' then
        row_data:=row_data||coalesce((select to_jsonb(r)-array['id','attempt_id'] from public.assessment_current_revisions r where attempt_id=(row_data->>'id')::uuid),'{}');
        row_data:=row_data||jsonb_build_object('source',case when row_data->>'source_id' is not null then
          (select jsonb_build_object('system',r.source_system,'key',r.source_key,'revision',r.revision,'state',r.state,'conflict',r.conflict,
            'latestVersion',(select id from public.module_assessment_source_versions v where v.source_id=r.id order by revision desc limit 1)) from public.module_assessment_source_results r where id=(row_data->>'source_id')::uuid) else null end);
      end if;
      result:=result||jsonb_build_array(jsonb_build_object('key',relation||':'||coalesce(row_data->>'id',row_data->>'session_id'),
        'table',relation,'id',coalesce(row_data->>'id',row_data->>'session_id'),'scope',case when shared then 'shared' else 'enrolment' end,
        'label',case relation when 'module_assessment_attempts' then 'Assessment attempt' when 'module_assessment_arrangements' then 'Assessment arrangement'
          when 'enrolment_assessment_overrides' then 'Exceptional decision' when 'exam_results' then 'Historical exam result' when 'encounter_logs' then 'Teaching observation'
          when 'assessment_attempts' then 'Formative assessment' when 'presentation_scores' then 'Presentation score' when 'attendance_records' then 'Term attendance'
          when 'expected_attendance' then 'Expected term attendance' else 'Term finance record' end,
        'details',row_data-'raw_payload',
        'fingerprint',md5(row_data::text),'excluded',case when shared then false else public.enrolment_evidence_excluded(relation,(row_data->>'id')::uuid) end,
        'canMove',relation in ('module_assessment_attempts','encounter_logs','assessment_attempts')));
    end loop;
  end loop;
  if e.status::text<>'planned' or e.credits_awarded<>0 or e.final_mark is not null or e.grade is not null
    or exists(select 1 from public.assessment_historical_outcomes where enrolment_id=e.id) then
    result:=result||jsonb_build_array(jsonb_build_object('key','enrolment_baseline:'||e.id,'table','enrolment_baseline','id',e.id,
      'scope','enrolment','label','Preserved academic outcome and credits','details',jsonb_build_object('status',e.status,'credits',e.credits_awarded,'score',e.final_mark,'grade',e.grade),
      'excluded',public.enrolment_evidence_excluded('enrolment_baseline',e.id),'canMove',false));
  end if;
  -- Retained categories cover unknown foreign-key evidence as well as removed originals.
  for fk in select relation_row.relname,attribute.attname from pg_constraint constraint_row
    join pg_class relation_row on relation_row.oid=constraint_row.conrelid join pg_namespace namespace on namespace.oid=relation_row.relnamespace
    join pg_attribute attribute on attribute.attrelid=relation_row.oid and attribute.attnum=constraint_row.conkey[1]
    where constraint_row.contype='f' and constraint_row.confrelid='public.enrolments'::regclass and namespace.nspname='public'
      and relation_row.relname not in ('enrolment_cancellations','enrolment_review_operations','enrolment_lifecycle_reviews','enrolment_evidence_corrections') order by relation_row.relname,attribute.attname loop
    execute format('select coalesce(jsonb_agg(to_jsonb(r)||jsonb_build_object(''actor_name'',(select full_name from public.staff_profiles where id=coalesce(to_jsonb(r)->>''actor_id'',to_jsonb(r)->>''created_by'')::uuid)) order by to_jsonb(r)::text),''[]''::jsonb) from public.%I r where %I=$1',fk.relname,fk.attname) into records using e.id;
    if jsonb_array_length(records)>0 then result:=result||jsonb_build_array(jsonb_build_object('key','history:'||fk.relname||':'||fk.attname,
      'table',fk.relname,'scope','history','label',case fk.relname when 'enrolment_evidence_retention' then 'Evidence retention register' when 'enrolment_assessment_history' then 'Previous calculated outcomes' when 'assessment_historical_outcomes' then 'Original academic record' when 'assessment_historical_score_changes' then 'Historical score corrections' when 'assessment_attempt_events' then 'Result exclusion and restoration history' when 'enrolment_disposition_events' then 'Module participation decisions' when 'presentation_events' then 'Presentation event' when 'presentation_plans' then 'Presentation planning history' else 'Retained assessment history' end,'details',jsonb_build_object('records',jsonb_array_length(records),'entries',records,'detailAvailable',true),
      'fingerprint',md5(records::text),'canMove',false,'excluded',false)); end if;
  end loop;
  return result;
end;
$$;
revoke all on function public.enrolment_review_items(uuid) from public,anon,authenticated,service_role;

create function public.read_enrolment_removal_review(enrolment_key uuid) returns jsonb
language plpgsql stable security definer set search_path=public as $$
declare e public.enrolments; items jsonb; destinations jsonb;
begin
  perform public.assessment_require_admin();
  select * into strict e from public.enrolments where id=enrolment_key;
  items:=public.enrolment_review_items(e.id);
  select coalesce(jsonb_agg(jsonb_build_object('id',target.id,'label',m.code||' · '||m.title||' · '||t.name) order by t.starts_on desc,m.code),'[]') into destinations
    from public.active_module_enrolments target join public.module_offerings o on o.id=target.offering_id
    join public.course_modules m on m.id=o.module_id join public.terms t on t.id=o.term_id where target.student_id=e.student_id and target.id<>e.id;
  return jsonb_build_object('enrolmentId',e.id,'studentId',e.student_id,
    'enrolmentLabel',(select m.code||' · '||m.title||' · '||t.name from public.module_offerings o join public.course_modules m on m.id=o.module_id join public.terms t on t.id=o.term_id where o.id=e.offering_id),'cancelled',public.enrolment_is_cancelled(e.id),
    'token',md5(to_jsonb(e)::text||items::text||public.enrolment_is_cancelled(e.id)::text),'items',items,'destinations',destinations,
    'credits',coalesce((public.assessment_evaluate(e.id)->>'awarded_credits')::numeric,e.credits_awarded),
    'history',coalesce((select jsonb_agg(jsonb_build_object('cancelled',r.cancelled,'reason',r.reason,'createdAt',r.created_at,'actor',s.full_name) order by r.event_order desc)
      from public.enrolment_lifecycle_reviews r join public.staff_profiles s on s.id=r.actor_id where r.enrolment_id=e.id),'[]'));
end;
$$;
revoke all on function public.read_enrolment_removal_review(uuid) from public,anon,service_role;
grant execute on function public.read_enrolment_removal_review(uuid) to authenticated;

create function public.enrolment_review_impact(student_key uuid) returns jsonb
language sql stable security definer set search_path=public as $$
  select coalesce(jsonb_agg(jsonb_build_object('enrolmentId',e.id,'label',m.code||' · '||t.name,
    'status',case when public.enrolment_is_cancelled(e.id) then 'Removed' else coalesce(p.value->>'effective_status',e.status::text) end,
    'credits',case when public.enrolment_is_cancelled(e.id) then 0 else coalesce((p.value->>'awarded_credits')::numeric,
      case when public.enrolment_evidence_excluded('enrolment_baseline',e.id) then 0 else e.credits_awarded end) end,
    'indicators',coalesce(p.value->'effective_indicators','[]')) order by e.id),'[]')
  from public.enrolments e join public.module_offerings o on o.id=e.offering_id join public.course_modules m on m.id=o.module_id
    join public.terms t on t.id=o.term_id cross join lateral (select public.assessment_evaluate(e.id) value) p
  where e.student_id=student_key;
$$;
revoke all on function public.enrolment_review_impact(uuid) from public,anon,authenticated,service_role;

create function public.apply_enrolment_removal_review(command jsonb) returns jsonb
language plpgsql security definer set search_path=public as $$
#variable_conflict use_variable
declare actor uuid:=public.assessment_require_admin(); operation_key uuid:=(command->>'requestId')::uuid;
  enrolment_key uuid:=(command->>'enrolmentId')::uuid; reason text:=btrim(command->>'reason'); operation text:=command->>'operation';
  snapshot jsonb; item jsonb; choice jsonb; choices jsonb:=command->'choices'; previous_command jsonb;
  e public.enrolments; destination public.enrolments; target_key uuid; record_key uuid; relation text; next_ordinal integer;
  attempt public.module_assessment_attempts; source_revision integer; exclusion_key uuid; revision_key uuid;
  source_plan jsonb; target_plan jsonb; peer uuid; records jsonb; before_impact jsonb; after_impact jsonb; impact jsonb; impact_token text;
begin
  if operation_key is null or operation is null or enrolment_key is null or operation not in ('cancel','restore','restore_evidence') or reason is null or length(reason) not between 1 and 4000
    or command->'confirmed' is distinct from 'true'::jsonb or jsonb_typeof(choices) is distinct from 'array'
    or command - array['requestId','enrolmentId','studentId','token','reason','operation','choices','confirmed','impactToken'] <> '{}'::jsonb then
    raise exception 'Review the evidence, enter a reason and confirm the change.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(operation_key::text,0));
  select o.command into previous_command from public.enrolment_review_operations o where id=operation_key;
  if found then
    if previous_command=command then return jsonb_build_object('completed',true,'recovered',true); end if;
    raise exception 'This request was used for a different review. Reopen the enrolment.';
  end if;
  if (select writes_paused from public.assessment_operational_controls where singleton) then raise exception 'Assessment changes are temporarily paused.'; end if;
  -- Same short write serialization as the existing cancellation boundary; no read-page locks.
  lock table public.enrolments in share row exclusive mode;
  lock table public.module_assessment_attempts,public.module_assessment_attempt_revisions,public.module_assessment_arrangements,
    public.enrolment_assessment_overrides,public.enrolment_disposition_events,public.exam_results,public.encounter_logs,
    public.assessment_attempts,public.presentation_scores,public.attendance_records,public.expected_attendance,
    public.attendance_sessions,public.finance_records,public.module_offerings,public.assessment_historical_score_changes,
    public.presentation_events,public.presentation_plans,public.enrolment_evidence_corrections,
    public.module_assessment_source_results,public.module_assessment_source_versions in share row exclusive mode;
  select * into e from public.enrolments where id=enrolment_key for update;
  if e.id is null or e.student_id is distinct from (command->>'studentId')::uuid then raise exception 'Enrolment not found for this student.'; end if;
  snapshot:=public.read_enrolment_removal_review(e.id);
  if command->>'token' is distinct from snapshot->>'token' then raise exception 'The enrolment or linked evidence changed. Reload the review before saving.'; end if;
  if (operation='cancel' and public.enrolment_is_cancelled(e.id)) or (operation='restore' and not public.enrolment_is_cancelled(e.id))
    or (operation='restore_evidence' and public.enrolment_is_cancelled(e.id)) then raise exception 'The enrolment state changed. Reload the review.'; end if;
  if (operation='cancel' and jsonb_array_length(choices)<>jsonb_array_length(snapshot->'items'))
    or (operation='restore' and jsonb_array_length(choices)<>0)
    or (operation='restore_evidence' and jsonb_array_length(choices)<>1)
    or (select count(distinct value->>'key') from jsonb_array_elements(choices))<>jsonb_array_length(choices) then
    raise exception 'Record a decision for every review item.';
  end if;
  before_impact:=public.enrolment_review_impact(e.student_id);
  insert into public.enrolment_review_operations(id,enrolment_id,actor_id,command) values(operation_key,e.id,actor,command);
  -- Later resits must be excluded first; moves retain an entire component chain.
  for choice in select c.value from jsonb_array_elements(choices) c
    left join public.module_assessment_attempts a on c.value->>'key'='module_assessment_attempts:'||a.id::text
    order by case when c.value->>'action'='exclude' then -coalesce(a.ordinal,0) else coalesce(a.ordinal,0) end,c.value->>'key' loop
    if jsonb_typeof(choice) is distinct from 'object' or choice->>'action' is null
      or choice-array['key','action','destination']<>'{}'::jsonb then raise exception 'Choose an explicit decision for every evidence item.'; end if;
    select value into item from jsonb_array_elements(snapshot->'items') where value->>'key'=choice->>'key';
    if item is null then raise exception 'An evidence item is no longer available. Reload the review.'; end if;
    relation:=item->>'table'; record_key:=(item->>'id')::uuid;
    if item->>'scope'='shared' then
      if choice->>'action'<>'keep' then raise exception 'Review shared records in their own editor, then confirm keeping them.'; end if;
      continue;
    elsif item->>'scope'='history' then
      if choice->>'action'<>'acknowledge' then raise exception 'Confirm reviewing the retained historical evidence.'; end if;
      continue;
    end if;
    if operation='restore_evidence' then
      if choice->>'action'<>'restore' or item->'excluded' is distinct from 'true'::jsonb then raise exception 'Choose excluded evidence to restore.'; end if;
    elsif choice->>'action' not in ('exclude','move') then raise exception 'Choose Added in error or an explicit permitted move for each enrolment record.'; end if;
    if choice->>'action'='move' then
      if item->'canMove' is distinct from 'true'::jsonb then raise exception 'This record type cannot be moved. Open its record to review the correction.'; end if;
      target_key:=(choice->>'destination')::uuid;
      select * into destination from public.active_module_enrolments where id=target_key and student_id=e.student_id and id<>e.id for update;
      if destination.id is null then raise exception 'Choose another active enrolment for this student.'; end if;
      if relation='module_assessment_attempts' then
        select * into strict attempt from public.module_assessment_attempts where id=record_key;
        if exists(select 1 from public.module_assessment_attempts sibling where sibling.enrolment_id=e.id and sibling.component=attempt.component
          and not exists(select 1 from jsonb_array_elements(choices) c where c->>'key'='module_assessment_attempts:'||sibling.id::text
            and c->>'action'='move' and c->>'destination'=target_key::text)) then
          raise exception 'Move every sitting in this component history to the same enrolment so the resit chain remains intact.';
        end if;
        if exists(select 1 from public.assessment_historical_outcomes where enrolment_id=target_key)
          and not exists(select 1 from public.assessment_current_activations where enrolment_id=target_key) then
          raise exception 'The destination preserves historical outcomes. Open its assessment record and review activation before moving current results.';
        end if;
        if exists(select 1 from public.assessment_historical_score_changes where enrolment_id=target_key) then
          raise exception 'The destination contains audited historical score corrections. Use its historical assessment workflow; current results cannot be merged into it.';
        end if;
        if attempt.source_id is not null then
          if exists(select 1 from public.module_assessment_source_results r join public.module_offerings o on o.id=destination.offering_id
            where r.id=attempt.source_id and (r.module_id is distinct from o.module_id or r.conflict is not null)) then
            raise exception 'The imported source has a different module or unresolved source conflict. Review the imported evidence before choosing a compatible enrolment.';
          end if;
          -- Only accepted ownership changes; imported versions and score revisions stay immutable.
          update public.module_assessment_source_results set administratively_displaced=true,revision=revision+1 where id=attempt.source_id;
        end if;
        select to_jsonb(p)-array['id','module_id','version','reason','created_by','created_at'] into source_plan from public.module_assessment_plans p where id=e.assessment_plan_id;
        select to_jsonb(p)-array['id','module_id','version','reason','created_by','created_at'] into target_plan from public.module_assessment_plans p where id=destination.assessment_plan_id;
        if source_plan is null or target_plan is distinct from source_plan then raise exception 'The destination has different assessment rules. Review its assessment plan before moving this result.'; end if;
        -- Excluded attempts are retained history, not competing accepted results.
        if exists(select 1 from public.module_assessment_attempts where enrolment_id=target_key and component=attempt.component and active
          and not exists(select 1 from jsonb_array_elements(choices) c where c->>'key'='module_assessment_attempts:'||id::text and c->>'action'='move')) then
          raise exception 'The destination already has an active result for this component. Review it in the destination enrolment; exclude it only if it is erroneous, or choose another enrolment.';
        end if;
        select coalesce(max(ordinal),0)+1 into next_ordinal from public.module_assessment_attempts where enrolment_id=target_key and component=attempt.component;
        update public.module_assessment_attempts set enrolment_id=target_key,ordinal=next_ordinal where id=record_key;
      elsif relation in ('encounter_logs','assessment_attempts') then
        if relation='assessment_attempts' and exists(select 1 from public.assessment_attempts a join public.assessment_definitions d on d.id=a.definition_id
          join public.module_offerings o on o.id=destination.offering_id where a.id=record_key and d.module_id<>o.module_id) then
          raise exception 'This formative assessment definition belongs to a different module.';
        end if;
        execute format('update public.%I set offering_id=$1 where id=$2',relation) using destination.offering_id,record_key;
      else raise exception 'This record cannot be moved through enrolment review.';
      end if;
    elsif relation='module_assessment_attempts' then
      select * into strict attempt from public.module_assessment_attempts where id=record_key;
      if choice->>'action'='restore' then
        select revision into source_revision from public.module_assessment_source_results where id=attempt.source_id;
        select id into exclusion_key from public.assessment_attempt_events where attempt_id=record_key order by event_order desc limit 1;
        perform public.execute_assessment_command(jsonb_build_object('type','RestoreAttempt','enrolment_id',e.id,'attempt_id',record_key,'exclusion_id',exclusion_key,'reason',reason)
          ||case when source_revision is not null then jsonb_build_object('expected_source_revision',source_revision,'reviewed_source_version_id',item->'details'->'source'->>'latestVersion') else '{}'::jsonb end,
          (select assessment_revision from public.enrolments where id=e.id));
      elsif attempt.active then
        select revision into source_revision from public.module_assessment_source_results where id=attempt.source_id;
        perform public.execute_assessment_command(jsonb_build_object('type','ExcludeAttempt','enrolment_id',e.id,'attempt_id',record_key,'category','invalid','reason',reason)
          ||case when source_revision is not null then jsonb_build_object('expected_source_revision',source_revision) else '{}'::jsonb end,
          (select assessment_revision from public.enrolments where id=e.id));
      end if;
    elsif relation='module_assessment_arrangements' then
      if choice->>'action'='restore' then raise exception 'Arrange a new sitting through the assessment editor; old arrangements remain history.'; end if;
      insert into public.module_assessment_arrangements(enrolment_id,component,kind,state,note,reason,actor_id)
        select e.id,component,kind,'cancelled',note,reason,actor from public.module_assessment_arrangements where id=record_key;
    elsif relation='enrolment_assessment_overrides' then
      if choice->>'action'='restore' then raise exception 'Record a new exceptional decision through the assessment editor.'; end if;
      insert into public.enrolment_assessment_overrides(enrolment_id,kind,indicator,value,reason,actor_id)
        select e.id,kind,indicator,null,reason,actor from public.enrolment_assessment_overrides where id=record_key;
    end if;
    insert into public.enrolment_evidence_corrections(source_table,source_id,enrolment_id,excluded,operation_id)
      values(relation,record_key,e.id,choice->>'action'='exclude',operation_key)
      on conflict(source_table,source_id) do update set excluded=excluded.excluded,operation_id=excluded.operation_id;
  end loop;
  if operation='cancel' then
    insert into public.enrolment_cancellations(enrolment_id,actor_id,reason,before_record) values(e.id,actor,reason,to_jsonb(e)) on conflict do nothing;
  end if;
  if operation in ('cancel','restore') then
    insert into public.enrolment_lifecycle_reviews(id,enrolment_id,cancelled,reason,actor_id) values(operation_key,e.id,operation='cancel',reason,actor);
  end if;
  perform public.invalidate_student_risk(e.student_id,'Enrolment evidence changed—previous override needs review.');
  insert into public.audit_events(actor_user_id,action,entity_type,entity_id,reason,metadata)
    values(actor,'enrolment.'||operation||'_reviewed','enrolment',e.id,reason,
      jsonb_build_object('before',to_jsonb(e),'review',snapshot,'choices',choices,'request_id',operation_key));
  for peer in select id from public.active_module_enrolments where student_id=e.student_id and assessment_plan_id is not null order by id loop
    perform public.assessment_recalculate(peer,'Enrolment evidence review: '||reason);
  end loop;
  after_impact:=public.enrolment_review_impact(e.student_id);
  select coalesce(jsonb_agg(jsonb_build_object('enrolmentId',a->>'enrolmentId','label',a->>'label','before',b,'after',a) order by a->>'enrolmentId'),'[]') into impact
    from jsonb_array_elements(after_impact) a join jsonb_array_elements(before_impact) b on a->>'enrolmentId'=b->>'enrolmentId';
  impact_token:=md5(impact::text);
  if command ? 'impactToken' and command->>'impactToken' is distinct from impact_token then
    raise exception 'The expected outcomes changed. Reload and review the current impact before confirming.';
  end if;
  return jsonb_build_object('completed',true,'cancelled',public.enrolment_is_cancelled(e.id),'impact',impact,'impactToken',impact_token);
exception when deadlock_detected or serialization_failure then
  raise exception 'Related records changed during review. Reopen the latest evidence before saving.';
end;
$$;
revoke all on function public.apply_enrolment_removal_review(jsonb) from public,anon,authenticated,service_role;

-- Exercise the exact command inside a rollback-only subtransaction. No preview writes survive.
create function public.preview_enrolment_removal_review(command jsonb) returns jsonb
language plpgsql security definer set search_path=public as $$
declare result jsonb;
begin
  begin
    result:=public.apply_enrolment_removal_review(command-'impactToken');
    raise exception using errcode='P5001',message='rollback review preview';
  exception when sqlstate 'P5001' then null;
  end;
  return result;
end;
$$;
revoke all on function public.preview_enrolment_removal_review(jsonb) from public,anon,service_role;
grant execute on function public.preview_enrolment_removal_review(jsonb) to authenticated;

create function public.save_enrolment_removal_review(command jsonb) returns jsonb
language plpgsql security definer set search_path=public as $$
begin
  if coalesce(command->>'impactToken','') !~ '^[a-f0-9]{32}$' then raise exception 'Preview the current impact before confirming.'; end if;
  return public.apply_enrolment_removal_review(command);
end;
$$;
revoke all on function public.save_enrolment_removal_review(jsonb) from public,anon,service_role;
grant execute on function public.save_enrolment_removal_review(jsonb) to authenticated;

-- Keep the existing management snapshot contract, with current cancellation state.
alter function public.read_student_enrolments(uuid) rename to read_student_enrolments_before_review;
revoke all on function public.read_student_enrolments_before_review(uuid) from public,anon,authenticated,service_role;
create function public.read_student_enrolments(student_key uuid) returns jsonb
language plpgsql stable security definer set search_path=public as $$
declare workspace jsonb; item jsonb; reviewed jsonb; rows jsonb:='[]'; key uuid;
begin
  workspace:=public.read_student_enrolments_before_review(student_key);
  for item in select value from jsonb_array_elements(workspace->'enrolments') loop
    key:=(item->>'id')::uuid;
    select jsonb_build_object('reason',r.reason,'createdAt',r.created_at,'actorName',s.full_name) into reviewed
      from public.enrolment_lifecycle_reviews r join public.staff_profiles s on s.id=r.actor_id where r.enrolment_id=key order by r.event_order desc limit 1;
    if reviewed is not null then
      if public.enrolment_is_cancelled(key) then item:=item||jsonb_build_object('cancellation',reviewed,'assessment',null);
      else item:=item||jsonb_build_object('cancellation',null,'assessment',public.assessment_evaluate(key)); end if;
    end if;
    rows:=rows||jsonb_build_array(item);
  end loop;
  return workspace||jsonb_build_object('enrolments',rows);
end;
$$;
revoke all on function public.read_student_enrolments(uuid) from public,anon,service_role;
grant execute on function public.read_student_enrolments(uuid) to authenticated;
