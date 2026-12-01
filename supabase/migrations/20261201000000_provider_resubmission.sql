-- Allow an explicit new submission after a provider application is returned.
-- Retain prior review events and use the saved timestamp to identify each submission.
begin;

create or replace function public.submit_provider_application_attempt(
  provider_legal_acknowledged boolean,
  accepted_provider_agreement_version text,
  accepted_provider_standards_version text
)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_provider_id uuid := (select auth.uid());
  current_status public.provider_status;
  current_submitted_at timestamptz;
  attempt_submitted_at timestamptz;
  current_provider_agreement_version text;
  current_provider_standards_version text;
begin
  if not exists (
    select 1
    from public.profiles
    where id = current_provider_id
      and role = 'provider'
  ) then
    raise exception 'Only providers can submit an application.';
  end if;

  -- Take the application lock before the profile lock, like administrator review.
  select submitted_at into current_submitted_at
  from public.provider_details
  where provider_id = current_provider_id
  for update;

  if not found then
    raise exception 'Complete your introduction and service area before submitting.';
  end if;

  select provider_status into current_status
  from public.profiles
  where id = current_provider_id and role = 'provider'
  for update;

  if not found then
    raise exception 'Only providers can submit an application.';
  end if;

  if current_status = 'approved' then
    raise exception 'Your provider application is already approved.';
  elsif current_status = 'suspended' then
    raise exception 'Application submission is unavailable while your provider account is suspended.';
  elsif current_status = 'pending' and current_submitted_at is not null then
    raise exception 'Your application is already under review.';
  end if;

  if exists (
    with current_all_documents as (
      select distinct on (version.document_key)
        version.document_key,
        version.document_version
      from public.legal_document_versions as version
      where version.audience = 'all'
        and version.effective_at <= timezone('utc', now())
      order by version.document_key, version.effective_at desc, version.created_at desc
    )
    select 1
    from current_all_documents as document
    where not exists (
      select 1
      from public.legal_acceptances as acceptance
      where acceptance.user_id = current_provider_id
        and acceptance.document_key = document.document_key
        and acceptance.document_version = document.document_version
    )
  ) then
    raise exception 'Review and accept the current Terms of Service and Privacy Policy before submitting.';
  end if;

  if provider_legal_acknowledged is not true then
    raise exception 'Review and accept the current Provider Agreement and Provider Standards before submitting.';
  end if;

  select version.document_version
  into current_provider_agreement_version
  from public.legal_document_versions as version
  where version.document_key = 'provider_agreement'
    and version.audience = 'provider'
    and version.effective_at <= timezone('utc', now())
  order by version.effective_at desc, version.created_at desc
  limit 1;

  select version.document_version
  into current_provider_standards_version
  from public.legal_document_versions as version
  where version.document_key = 'provider_standards'
    and version.audience = 'provider'
    and version.effective_at <= timezone('utc', now())
  order by version.effective_at desc, version.created_at desc
  limit 1;

  if accepted_provider_agreement_version is distinct from current_provider_agreement_version
    or accepted_provider_standards_version is distinct from current_provider_standards_version
  then
    raise exception 'The provider agreements changed. Review the current versions and try again.';
  end if;

  perform public.record_current_legal_acceptances(
    array['provider_agreement', 'provider_standards']::text[],
    'provider_application',
    null
  );

  if not exists (
    select 1
    from public.provider_details
    where provider_id = current_provider_id
      and char_length(trim(headline)) >= 10
      and char_length(trim(bio)) >= 80
      and char_length(trim(service_area)) >= 2
  ) then
    raise exception 'Complete your introduction and service area before submitting.';
  end if;

  if not exists (
    select 1
    from public.provider_services
    where provider_id = current_provider_id
      and is_active
  ) then
    raise exception 'Add at least one active service before submitting.';
  end if;

  if not exists (
    select 1
    from public.provider_photos
    where provider_id = current_provider_id
  ) then
    raise exception 'Add at least one profile photo before submitting.';
  end if;

  if not exists (
    select 1
    from public.provider_availability
    where provider_id = current_provider_id
      and is_available
  ) then
    raise exception 'Add at least one available day before submitting.';
  end if;

  attempt_submitted_at := clock_timestamp();

  update public.provider_details
  set
    submitted_at = attempt_submitted_at,
    reviewed_at = null,
    reviewed_by = null
  where provider_id = current_provider_id;

  update public.profiles
  set provider_status = 'pending'
  where id = current_provider_id;

  return attempt_submitted_at;
end;
$$;

revoke all on function public.submit_provider_application_attempt(boolean, text, text)
  from public, anon;
grant execute on function public.submit_provider_application_attempt(boolean, text, text)
  to authenticated;

-- Keep the original signature available while the new application release deploys.
create or replace function public.submit_provider_application(
  provider_legal_acknowledged boolean,
  accepted_provider_agreement_version text,
  accepted_provider_standards_version text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.submit_provider_application_attempt(
    provider_legal_acknowledged,
    accepted_provider_agreement_version,
    accepted_provider_standards_version
  );
end;
$$;

revoke all on function public.submit_provider_application(boolean, text, text)
  from public, anon;
grant execute on function public.submit_provider_application(boolean, text, text)
  to authenticated;

commit;
