create table public.student_risk_state (
  id uuid primary key references public.students(id),
  revision bigint not null default 0,
  level text check (level in ('none','watch','support_needed')),
  reviewed_revision bigint,
  reason text,
  actor_id uuid references public.staff_profiles(id),
  decided_at timestamptz,
  changed_because text,
  last_request uuid,
  last_payload jsonb
);
alter table public.student_risk_state enable row level security;
revoke all on public.student_risk_state from public, anon, authenticated, service_role;
grant select on public.student_risk_state to authenticated;
create policy "staff read risk decisions" on public.student_risk_state for select to authenticated using(public.is_teacher());

create function public.invalidate_student_risk(student_key uuid, explanation text) returns void
language plpgsql security definer set search_path=public as $$
declare previous public.student_risk_state;
begin
  if student_key is null or not exists(select 1 from public.students where id=student_key) then return; end if;
  insert into public.student_risk_state(id) values(student_key) on conflict do nothing;
  select * into previous from public.student_risk_state where id=student_key for update;
  update public.student_risk_state set revision=revision+1, changed_because=explanation where id=student_key;
  if previous.level is not null and previous.reviewed_revision=previous.revision then
    insert into public.audit_events(actor_user_id,action,entity_type,entity_id,metadata)
      values(auth.uid(),'student_risk.needs_review','student',student_key,
        jsonb_build_object('previous_level',previous.level,'previous_reason',previous.reason,'cause',explanation,'revision',previous.revision+1));
  end if;
end;
$$;
revoke all on function public.invalidate_student_risk(uuid,text) from public,anon,authenticated,service_role;

create function public.track_student_risk_evidence() returns trigger
language plpgsql security definer set search_path=public as $$
declare before_row jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) end;
  after_row jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) end;
  fields text[]; candidate jsonb; student_key uuid; enrolment_key uuid; seen uuid[] := '{}';
  explanation text := 'Risk evidence changed—previous override needs review.';
begin
  fields := case tg_table_name
    when 'students' then array['status']
    when 'encounter_logs' then array['student_id','offering_id','concern_level']
    when 'attendance_records' then array['student_id','session_id','status','checked_in_at','checked_out_at']
    when 'expected_attendance' then array['student_id','session_id']
    when 'presentation_scores' then array['student_id','offering_id','event_id','scores','total_score','time_penalty','occurred_on']
    when 'exam_results' then array['student_id','offering_id','score','passed','resit_required','component_type','attempt_number','taken_on']
    when 'enrolments' then array['student_id','offering_id','status','assessment_plan_id','attendance_days_required_override','presentation_required_override','final_mark','grade','credits_awarded']
    when 'enrolment_assessment_history' then array['projection']
    else array(select jsonb_object_keys(coalesce(after_row,before_row)) except select unnest(array['created_at','updated_at','reason','note','comments','summary'])) end;
  if tg_op='UPDATE' and (select jsonb_object_agg(key,value) from jsonb_each(before_row) where key=any(fields))
    is not distinct from (select jsonb_object_agg(key,value) from jsonb_each(after_row) where key=any(fields)) then return new; end if;
  if tg_table_name='students' then
    if tg_op<>'UPDATE' then return coalesce(new,old); end if;
    perform public.invalidate_student_risk((after_row->>'id')::uuid,'Student status changed—previous override needs review.');
    return new;
  end if;
  if tg_table_name='encounter_logs' and coalesce(before_row->>'concern_level','none')='none' and coalesce(after_row->>'concern_level','none')='none' then return coalesce(new,old); end if;
  -- Recalculation history includes administrative revisions: compare only risk facts.
  if tg_table_name='enrolment_assessment_history' then
    select to_jsonb(h) into before_row from public.enrolment_assessment_history h
      where h.enrolment_id=(after_row->>'enrolment_id')::uuid and h.id<>(after_row->>'id')::uuid order by h.revision desc limit 1;
    if (after_row->'projection'->'effective_status',after_row->'projection'->'effective_indicators',after_row->'projection'->'attendance_required',
      after_row->'projection'->'attendance_actual',after_row->'projection'->'presentation_pending',after_row->'projection'->'awarded_credits')
      is not distinct from (before_row->'projection'->'effective_status',before_row->'projection'->'effective_indicators',before_row->'projection'->'attendance_required',
      before_row->'projection'->'attendance_actual',before_row->'projection'->'presentation_pending',before_row->'projection'->'awarded_credits') then return new; end if;
  end if;
  foreach candidate in array array[before_row,after_row] loop
    if candidate is null then continue; end if;
    student_key := (candidate->>'student_id')::uuid;
    enrolment_key := (candidate->>'enrolment_id')::uuid;
    if tg_table_name='enrolments' then enrolment_key:=(candidate->>'id')::uuid; end if;
    if enrolment_key is null and candidate ? 'attempt_id' then
      select enrolment_id into enrolment_key from public.module_assessment_attempts where id=(candidate->>'attempt_id')::uuid;
    end if;
    if student_key is null and enrolment_key is not null then select student_id into student_key from public.enrolments where id=enrolment_key; end if;
    if student_key is not null and not(student_key=any(seen)) then
      perform public.invalidate_student_risk(student_key,explanation); seen:=array_append(seen,student_key);
    end if;
  end loop;
  return coalesce(new,old);
end;
$$;
revoke all on function public.track_student_risk_evidence() from public,anon,authenticated,service_role;
do $$ declare relation text; begin
  foreach relation in array array['students','encounter_logs','exam_results','enrolments','module_assessment_attempts',
    'module_assessment_attempt_revisions','module_assessment_arrangements','enrolment_assessment_overrides',
    'enrolment_disposition_events','enrolment_assessment_history','enrolment_cancellations',
    'assessment_historical_score_changes','attendance_records','expected_attendance','presentation_scores'] loop
    execute format('create trigger track_student_risk after insert or update or delete on public.%I for each row execute function public.track_student_risk_evidence()',relation);
  end loop;
end $$;

create function public.save_student_risk(student_key uuid, expected_revision bigint, selected_level text, change_reason text, request_key uuid) returns bigint
language plpgsql security definer set search_path=public as $$
declare previous public.student_risk_state; payload jsonb:=jsonb_build_object('level',selected_level,'reason',change_reason);
begin
  if auth.uid() is null or public.is_admin() is not true then raise exception 'An active administrator is required'; end if;
  if request_key is null or change_reason is null or length(trim(change_reason)) not between 1 and 4000
    or (selected_level is not null and selected_level not in ('none','watch','support_needed')) then raise exception 'Choose a valid risk level and enter an administrator reason.'; end if;
  -- Serialize with lifecycle edits and evidence writers before accepting the reviewed revision.
  perform 1 from public.students where id=student_key for update;
  if not found then raise exception 'Student not found'; end if;
  insert into public.student_risk_state(id) values(student_key) on conflict do nothing;
  select * into previous from public.student_risk_state where id=student_key for update;
  if previous.last_request=request_key then
    if previous.last_payload=payload then return previous.revision; end if;
    raise exception 'This request was already used. Reopen the risk review.';
  end if;
  if expected_revision is distinct from previous.revision then raise exception 'Risk evidence or the decision changed. Reopen the risk review before saving.'; end if;
  update public.student_risk_state set revision=previous.revision+1,reviewed_revision=previous.revision+1,
    level=selected_level,reason=trim(change_reason),actor_id=auth.uid(),decided_at=now(),changed_because=null,
    last_request=request_key,last_payload=payload where id=student_key;
  insert into public.audit_events(actor_user_id,action,entity_type,entity_id,metadata)
    values(auth.uid(),case when selected_level is null then 'student_risk.reset' else 'student_risk.override' end,'student',student_key,
      jsonb_build_object('before',to_jsonb(previous)-array['last_request','last_payload'],'after',payload,'revision',previous.revision+1));
  return previous.revision+1;
end;
$$;
revoke all on function public.save_student_risk(uuid,bigint,text,text,uuid) from public,anon,service_role;
grant execute on function public.save_student_risk(uuid,bigint,text,text,uuid) to authenticated;
