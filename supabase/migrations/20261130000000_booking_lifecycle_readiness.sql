begin;

-- Bookings store the scheduled date and time as Eastern wall-clock values.
-- Interpret them in Detroit so daylight saving and database session settings
-- do not change the unlock or acceptance deadline.
create or replace function private.booking_scheduled_start(visit_date date, visit_time time)
returns timestamptz
language sql
stable
strict
set search_path = ''
as $$
  select (visit_date + visit_time) at time zone 'America/Detroit'
$$;

create or replace function private.provider_checkout_ready(requested_provider_id uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists(
    select 1 from public.provider_payment_accounts as account
    where account.provider_id = requested_provider_id
      and account.details_submitted
      and account.payouts_enabled
      and account.transfers_active
  )
$$;

revoke all on function private.booking_scheduled_start(date,time) from public, anon, authenticated;
revoke all on function private.provider_checkout_ready(uuid) from public, anon, authenticated;

create or replace function public.respond_to_booking(requested_booking_id uuid,
  response_decision text,
  response_notes text default ''
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_provider_id uuid := (select auth.uid());
  selected_booking record;
begin
  if not exists (
    select 1
    from public.profiles
    where id = current_provider_id
      and role = 'provider'
  ) then
    raise exception 'Only provider accounts can respond to booking requests.';
  end if;

  if response_decision not in ('accepted', 'declined') then
    raise exception 'Choose accepted or declined.';
  end if;

  if char_length(trim(coalesce(response_notes, ''))) > 1000 then
    raise exception 'Use 1,000 characters or fewer for your response.';
  end if;

  select id, requested_date, requested_start_time, status
  into selected_booking
  from public.booking_requests
  where id = requested_booking_id
    and provider_id = current_provider_id
  for update;

  if not found then
    raise exception 'Booking request not found.';
  end if;

  if selected_booking.status <> 'pending' then
    raise exception 'Only pending requests can be accepted or declined.';
  end if;

  if response_decision = 'accepted' and exists (
    select 1
    from public.booking_requests
    where provider_id = current_provider_id
      and requested_date = selected_booking.requested_date
      and requested_start_time = selected_booking.requested_start_time
      and status = 'accepted'
      and id <> requested_booking_id
  ) then
    raise exception 'You already accepted another booking at this time.';
  end if;

  if response_decision = 'accepted' then
    if private.booking_scheduled_start(
      selected_booking.requested_date, selected_booking.requested_start_time
    ) <= now() then
      raise exception 'The scheduled start has passed. Ask the customer to request a new time.';
    end if;

    -- Lock a ready account for the duration of acceptance so an update to its
    -- readiness cannot race this decision.
    perform account.provider_id
    from public.provider_payment_accounts as account
    where account.provider_id = current_provider_id
      and account.details_submitted
      and account.payouts_enabled
      and account.transfers_active
    for share;
    if not found then
      raise exception 'Finish setting up Stripe payments before accepting new bookings.';
    end if;
  end if;

  update public.booking_requests
  set
    status = response_decision,
    provider_response = trim(coalesce(response_notes, '')),
    responded_at = now()
  where id = requested_booking_id
    and provider_id = current_provider_id;
exception
  when unique_violation then
    raise exception 'You already accepted another booking at this time.';
end;
$$;

revoke all on function public.respond_to_booking(uuid, text, text) from public, anon;
grant execute on function public.respond_to_booking(uuid, text, text)
  to authenticated;

create or replace function public.complete_booking(requested_booking_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_provider_id uuid := (select auth.uid());
  selected_booking record;
begin
  if not exists (
    select 1
    from public.profiles
    where id = current_provider_id
      and role = 'provider'
  ) then
    raise exception 'Only provider accounts can mark a booking complete.';
  end if;

  select id, status, requested_date, requested_start_time, agreed_price_cents
  into selected_booking
  from public.booking_requests
  where id = requested_booking_id
    and provider_id = current_provider_id
  for update;

  if not found then
    raise exception 'Booking request not found.';
  end if;

  if selected_booking.status = 'completed' then
    return;
  end if;

  if selected_booking.status <> 'accepted' then
    raise exception 'Only accepted bookings can be marked complete.';
  end if;

  if private.booking_scheduled_start(
    selected_booking.requested_date, selected_booking.requested_start_time
  ) > now() then
    raise exception 'Mark complete is available when the visit is scheduled to start.';
  end if;

  if selected_booking.agreed_price_cents is null then
    raise exception 'Set the agreed final price before marking this booking complete.';
  end if;

  -- A legacy payment attempt might still be settling during rollout. Do not
  -- change the booking's stage while its result is unknown.
  if exists (
    select 1
    from public.booking_payments as payment
    where payment.booking_id = requested_booking_id
      and payment.status in ('checkout_pending', 'processing')
  ) then
    raise exception 'Wait for the existing checkout payment to finish or expire before completing this booking.';
  end if;

  if exists (
    select 1 from public.booking_payments
    where booking_id = requested_booking_id and status = 'refunded'
  ) then
    raise exception 'A fully refunded booking cannot be marked complete.';
  end if;

  update public.booking_requests
  set
    status = 'completed',
    completed_at = now()
  where id = requested_booking_id
    and provider_id = current_provider_id;
end;
$$;

revoke all on function public.complete_booking(uuid) from public, anon;
grant execute on function public.complete_booking(uuid) to authenticated;

create or replace function public.get_provider_booking_action_capabilities(
  requested_booking_ids uuid[]
)
returns table (
  booking_id uuid,
  can_accept boolean,
  accept_unavailable_reason text,
  can_set_price boolean,
  price_unavailable_reason text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  current_provider_id uuid := (select auth.uid());
begin
  if current_provider_id is null or not exists (
    select 1 from public.profiles as profile
    where profile.id = current_provider_id and profile.role = 'provider'
  ) then
    raise exception 'Only provider accounts can view booking actions.';
  end if;
  if coalesce(cardinality(requested_booking_ids), 0) > 500 then
    raise exception 'Request booking actions for no more than 500 bookings at a time.';
  end if;

  return query
  with owned as (
    select booking.*, profile.provider_status,
      exists (
        select 1 from public.provider_services as service
        where service.id = booking.service_id
          and service.provider_id = booking.provider_id
          and service.is_active
      ) and exists (
        select 1 from public.provider_details as details
        where details.provider_id = booking.provider_id
      ) and coalesce(private.service_credential_review_is_eligible(
        booking.service_id, greatest(current_date, booking.requested_date)
      ), false) as service_eligible,
      exists (
        select 1 from public.booking_requests as other_booking
        where other_booking.provider_id = booking.provider_id
          and other_booking.requested_date = booking.requested_date
          and other_booking.requested_start_time = booking.requested_start_time
          and other_booking.status = 'accepted'
          and other_booking.id <> booking.id
      ) as slot_taken,
      exists (
        select 1 from public.booking_payments as payment
        where payment.booking_id = booking.id
          and payment.status not in ('failed', 'expired')
      ) as price_locked
    from public.booking_requests as booking
    join public.profiles as profile on profile.id = booking.provider_id
    where booking.provider_id = current_provider_id
      and booking.id = any(coalesce(requested_booking_ids, '{}'::uuid[]))
  ), reasons as (
    select owned.id,
      case
        when owned.status <> 'pending' then 'request_closed'
        when owned.provider_status <> 'approved' then 'approval_required'
        when not owned.service_eligible then 'service_review_required'
        when owned.slot_taken then 'slot_unavailable'
        when private.booking_scheduled_start(owned.requested_date, owned.requested_start_time) <= now() then 'start_passed'
        when not private.provider_checkout_ready(owned.provider_id) then 'payments_required'
        else null
      end as accept_reason,
      case
        when owned.status not in ('accepted', 'completed') then 'price_unavailable'
        when owned.provider_status <> 'approved' then 'approval_required'
        when owned.price_locked then 'checkout_started'
        else null
      end as price_reason
    from owned
  )
  select reasons.id, reasons.accept_reason is null, reasons.accept_reason,
    reasons.price_reason is null, reasons.price_reason
  from reasons;
end;
$$;

revoke all on function public.get_provider_booking_action_capabilities(uuid[]) from public, anon;
grant execute on function public.get_provider_booking_action_capabilities(uuid[]) to authenticated;

-- Participants receive the scheduled timestamp and a readiness flag only.
-- Stripe identifiers, requirements, and other account details stay private.
create or replace function public.get_booking_visit_status(requested_booking_ids uuid[])
returns table (booking_id uuid, scheduled_start timestamptz, start_reached boolean, checkout_ready boolean)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  member_id uuid := (select auth.uid());
begin
  if member_id is null then
    raise exception 'Sign in to view booking status.';
  end if;
  if coalesce(cardinality(requested_booking_ids), 0) > 500 then
    raise exception 'Request status for no more than 500 bookings at a time.';
  end if;

  return query
  select booking.id,
    private.booking_scheduled_start(booking.requested_date, booking.requested_start_time),
    private.booking_scheduled_start(booking.requested_date, booking.requested_start_time) <= now(),
    private.provider_checkout_ready(booking.provider_id)
  from public.booking_requests as booking
  where booking.id = any(coalesce(requested_booking_ids, '{}'::uuid[]))
    and member_id in (booking.customer_id, booking.provider_id);
end;
$$;

revoke all on function public.get_booking_visit_status(uuid[]) from public, anon, service_role;
grant execute on function public.get_booking_visit_status(uuid[]) to authenticated;

notify pgrst, 'reload schema';
commit;
