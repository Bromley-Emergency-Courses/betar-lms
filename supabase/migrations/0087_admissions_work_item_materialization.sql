-- The duplicate-email lateral lookup previously re-evaluated the staff projection
-- and its row-level policies for every applicant. Evaluate the caller-visible
-- projection once per statement, then reuse it for both sides of that lookup.
-- This is a statement-local CTE, not a persisted cache. Invoker permissions,
-- duplicate precedence, deadline rules and the view's columns remain unchanged.

create or replace view public.staff_new_student_admissions_operations
with (security_invoker = true)
as
with permitted_work_items as materialized (
  select * from public.staff_new_student_admissions_work_items
)
select
  work_item.*,
  trim(concat_ws(' ', work_item.first_name, work_item.last_name)) as applicant_name,
  lower(concat_ws(' ', work_item.first_name, work_item.last_name, work_item.email, work_item.admission_lead_id::text)) as search_text,
  (
    coalesce(cardinality(work_item.attention_indicators), 0) > 0
    or duplicate_record.admission_lead_id is not null
    or (
      work_item.journey_stage = 'application'
      and work_item.application_status is distinct from 'submitted'
      and target_term.application_deadline_at < now()
    )
  ) as needs_staff_attention,
  (
    duplicate_record.admission_lead_id is null
    and work_item.primary_next_action in (
      'record_decision',
      'review_application',
      'resolve_information_request',
      'reissue_offer',
      'lapse_offer',
      'reopen_registration',
      'convert_registration'
    )
  ) as is_ready_to_progress,
  (
    duplicate_record.admission_lead_id is null
    and work_item.primary_next_action in (
      'await_application_submission',
      'await_offer_response',
      'await_registration'
    )
  ) as is_awaiting_applicant,
  case
    when duplicate_record.admission_lead_id is not null then 'duplicate_email'
    when work_item.journey_stage = 'application'
      and work_item.application_status is distinct from 'submitted'
      and target_term.application_deadline_at < now()
      then 'application_overdue'
    else work_item.attention_indicators[1]
  end as leading_attention_indicator,
  duplicate_record.admission_lead_id as duplicate_open_admission_lead_id,
  duplicate_record.applicant_name as duplicate_open_applicant_name,
  duplicate_record.journey_stage::text as duplicate_open_journey_stage,
  duplicate_record.admission_lead_id is not null as has_open_email_duplicate,
  target_term.id as application_target_term_id,
  target_term.name as application_target_term_name,
  target_term.application_deadline_at,
  case
    when work_item.application_status = 'submitted' then 'submitted'
    when work_item.journey_stage not in ('enquiry', 'application') then 'not_applicable'
    when target_term.application_deadline_at is null then 'not_configured'
    when target_term.application_deadline_at < now() then 'overdue'
    else 'due'
  end as application_deadline_state,
  (
    work_item.journey_stage = 'application'
    and work_item.application_status is distinct from 'submitted'
    and work_item.person_id is not null
    and target_term.application_deadline_at is not null
    and duplicate_record.admission_lead_id is null
    and not work_item.has_data_inconsistency
  ) as application_reminder_eligible
from permitted_work_items work_item
left join lateral (
  select
    earlier.admission_lead_id,
    trim(concat_ws(' ', earlier.first_name, earlier.last_name)) as applicant_name,
    earlier.journey_stage
  from permitted_work_items earlier
  where work_item.journey_stage not in ('closed', 'complete')
    and earlier.journey_stage not in ('closed', 'complete')
    and earlier.admission_lead_id <> work_item.admission_lead_id
    and lower(trim(earlier.email)) = lower(trim(work_item.email))
    and (
      earlier.created_at < work_item.created_at
      or (
        earlier.created_at = work_item.created_at
        and earlier.admission_lead_id < work_item.admission_lead_id
      )
    )
  order by earlier.created_at, earlier.admission_lead_id
  limit 1
) duplicate_record on true
left join lateral (
  select term.id, term.name, term.application_deadline_at
  from public.terms term
  where term.id = work_item.target_term_id
    or (work_item.target_term_id is null and term.status = 'published')
  order by (term.id = work_item.target_term_id) desc, term.starts_on
  limit 1
) target_term on true;

revoke all on table public.staff_new_student_admissions_operations from public;
grant select on table public.staff_new_student_admissions_operations to authenticated;
