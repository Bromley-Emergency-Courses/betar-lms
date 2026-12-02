-- Expanding a composite-returning function with (function(...)).* repeats the
-- function for each selected column. A lateral FROM call evaluates it once.
-- Use the original typed row as the base so unchanged fields need no JSON
-- serialization round trip. Amendments, appended sittings and audit history
-- retain the same projection, ownership filters and invoker permissions.
create or replace view public.assessment_historical_results
with (security_invoker=true) as
with latest as (
  select distinct on (result_id) * from public.assessment_historical_score_changes order by result_id, revision desc
), effective as (
  select amended.*
  from public.assessment_historical_original_results original
  left join latest change on change.original_result_id=original.id and change.enrolment_id=original.enrolment_id
  cross join lateral jsonb_populate_record(original,
    case when change.id is null then '{}'::jsonb else jsonb_build_object(
      'score',change.score,'passed',change.score>=change.pass_mark,'resit_required',change.score<change.pass_mark) end) amended
  union all
  select added.*
  from latest change join public.active_module_enrolments enrolment on enrolment.id=change.enrolment_id
  join public.students student on student.id=enrolment.student_id
  join public.module_offerings offering on offering.id=enrolment.offering_id
  join public.course_modules module on module.id=offering.module_id join public.terms term on term.id=offering.term_id
  cross join lateral jsonb_populate_record(null::public.assessment_historical_original_results,jsonb_build_object(
    'id',change.result_id,'enrolment_id',enrolment.id,'student_id',student.id,'offering_id',offering.id,
    'student_identifier',coalesce(student.cccu_student_id,student.temporary_id),'student_name',concat_ws(' ',student.first_name,student.last_name),
    'module_code',module.code,'module_title',module.title,'original_cohort',term.name,'original_term_id',term.id,
    'component',change.component,'score',change.score,'pass_mark',change.pass_mark,'passed',change.score>=change.pass_mark,
    'resit_required',change.score<change.pass_mark,'attempt_number',change.attempt_number,'is_resit',change.is_resit,
    'prior_attempt_missing',false,'resit_of_result_id',change.previous_result_id,'taken_on',change.taken_on,
    'source_system','manual','source_attempt_id',change.result_id::text,'reviewed_backfill',false)) added
  where change.original_result_id is null
)
select effective.*, change.revision amendment_revision, original.score original_score,
  coalesce((select jsonb_agg(jsonb_build_object('revision',history.revision,'score',history.score,'reason',history.reason,
    'created_at',history.created_at,'actor_name',staff.full_name,'items',history.items) order by history.revision)
    from public.assessment_historical_score_changes history join public.staff_profiles staff on staff.id=history.actor_id
    where history.result_id=effective.id),'[]'::jsonb) amendment_history,
  change.plan_id amendment_plan_id, change.items amendment_items,
  (select to_jsonb(plan) from public.module_assessment_plans plan where plan.id=change.plan_id) amendment_plan
from effective left join latest change on change.result_id=effective.id and change.enrolment_id=effective.enrolment_id
left join public.exam_results original on original.id=effective.id;
revoke all on public.assessment_historical_results from public,anon;
grant select on public.assessment_historical_results to authenticated;
