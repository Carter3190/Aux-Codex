begin;

-- Each inbox entry gets its own latest message, even when another conversation
-- is much more active. Both reads keep the existing participant RLS in force.
create or replace function public.get_booking_message_previews(requested_booking_ids uuid[])
returns table(booking_id uuid, last_message jsonb, payment_status text)
language sql
stable
security invoker
set search_path = ''
as $$
  select booking.id, to_jsonb(latest), payment.status::text
  from public.booking_requests as booking
  left join lateral (
    select message.id, message.booking_id, message.sender_id, message.body, message.created_at
    from public.booking_messages as message
    where message.booking_id = booking.id
    order by message.created_at desc, message.id desc
    limit 1
  ) as latest on true
  left join public.booking_payments as payment on payment.booking_id = booking.id
  where (select auth.uid()) in (booking.customer_id, booking.provider_id)
    and coalesce(cardinality(requested_booking_ids), 0) <= 200
    and booking.id = any(requested_booking_ids);
$$;

create or replace function public.get_booking_message_page(
  requested_booking_id uuid,
  before_message_id uuid,
  page_size integer
)
returns table(id uuid, booking_id uuid, sender_id uuid, body text, created_at timestamptz)
language sql
stable
security invoker
set search_path = ''
as $$
  select message.id, message.booking_id, message.sender_id, message.body, message.created_at
  from public.booking_messages as message
  join public.booking_requests as booking on booking.id = message.booking_id
  where booking.id = requested_booking_id
    and (select auth.uid()) in (booking.customer_id, booking.provider_id)
    and (
      before_message_id is null
      or (message.created_at, message.id) < (
        select cursor_message.created_at, cursor_message.id
        from public.booking_messages as cursor_message
        where cursor_message.id = before_message_id
          and cursor_message.booking_id = booking.id
      )
    )
  order by message.created_at desc, message.id desc
  limit greatest(1, least(coalesce(page_size, 51), 100));
$$;

revoke all on function public.get_booking_message_previews(uuid[]) from public, anon, authenticated;
revoke all on function public.get_booking_message_page(uuid, uuid, integer) from public, anon, authenticated;
grant execute on function public.get_booking_message_previews(uuid[]) to authenticated;
grant execute on function public.get_booking_message_page(uuid, uuid, integer) to authenticated;

commit;
