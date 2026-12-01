import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const migrations = new URL("../supabase/migrations/", import.meta.url);
const migrationName = "20261130010000_booking_message_pagination.sql";
const customer = "7d000000-0000-4000-8000-000000000001";
const provider = "7d000000-0000-4000-8000-000000000002";
const unrelated = "7d000000-0000-4000-8000-000000000003";
const admin = "7d000000-0000-4000-8000-000000000004";

async function as(db, id, action, role = "authenticated") {
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [id ?? ""]);
  await db.exec(`set role ${role}`);
  try { return await action(); } finally { await db.exec("reset role"); }
}

async function seedDatabase(db) {
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create schema storage;
    create table auth.users(id uuid primary key, email text, raw_user_meta_data jsonb default '{}'::jsonb);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    grant usage on schema auth, storage to anon, authenticated, service_role;
    create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects(id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets, name text, metadata jsonb, updated_at timestamptz default now(), unique(bucket_id,name));
    create function storage.foldername(name text) returns text[] language sql immutable as $$select (string_to_array(name,'/'))[1:array_length(string_to_array(name,'/'),1)-1]$$;
    alter table storage.objects enable row level security;
    grant select, insert, update, delete on storage.objects to authenticated, service_role;
    grant select on storage.objects to anon;
  `);
  const filenames = (await readdir(migrations)).filter((name) => name.endsWith(".sql") && name <= migrationName).sort();
  for (const name of filenames) await db.exec(await readFile(new URL(name, migrations), "utf8"));
  for (const [id, role] of [[customer, "customer"], [provider, "provider"], [unrelated, "customer"], [admin, "customer"]]) {
    await db.query("insert into auth.users(id,email,raw_user_meta_data) values($1,$2,$3)", [id, `${id}@example.test`, { full_name: "Test member", requested_role: role }]);
  }
  await db.query("update profiles set role='admin' where id=$1", [admin]);
  const service = randomUUID();
  await db.query("insert into provider_services(id,provider_id,name,pricing_type,price_cents) values($1,$2,'Service','fixed',12500)", [service, provider]);
  await db.query(`insert into provider_service_credential_reviews(service_id,license_required,insurance_required,reviewed_by,reviewed_at)
    values($1,false,false,$2,now())`, [service, admin]);
  await db.query("update profiles set provider_status='approved' where id=$1", [provider]);
  return service;
}

async function createBooking(db, service, day) {
  const id = randomUUID();
  await db.query(`
    insert into booking_requests(id,customer_id,provider_id,service_id,customer_name,provider_name,service_name,pricing_type,price_cents,agreed_price_cents,requested_date,requested_start_time,service_location,status)
    values($1,$2,$3,$4,'Customer','Provider','Service','fixed',12500,12500,current_date+$5::integer,'10:00','Test location','pending')
  `, [id, customer, provider, service, day]);
  return id;
}

test("message history includes new messages and inbox previews stay private and per booking", async () => {
  const db = new PGlite();
  try {
    const service = await seedDatabase(db);
    const busy = await createBooking(db, service, 1);
    const quiet = await createBooking(db, service, 2);
    const empty = await createBooking(db, service, 3);
    // Deliberately give every fixture message the same timestamp to exercise the cursor tie-breaker.
    await db.query(`
      insert into booking_messages (id, booking_id, sender_id, body, created_at)
      select ('7d000000-0000-4000-8100-' || lpad(num::text, 12, '0'))::uuid,
        $1, $2, 'Busy message ' || num, '2026-11-20T12:00:00Z'
      from generate_series(1,500) as num;
    `, [busy, customer]);
    const [{ sent }] = (await as(db, customer, () => db.query(
      "select public.send_booking_message($1, 'New after 500') as sent", [busy],
    ))).rows;
    const quietId = randomUUID();
    await db.query("insert into booking_messages(id,booking_id,sender_id,body,created_at) values($1,$2,$3,'Old quiet conversation','2026-11-19T12:00:00Z')", [quietId, quiet, provider]);
    await db.query("insert into booking_payments(booking_id,customer_id,provider_id,amount_cents,platform_fee_cents,status) values($1,$2,$3,12500,625,'paid')", [empty, customer, provider]);

    const previewsFor = async (id, role) => (await as(db, id, () => db.query(
      "select * from public.get_booking_message_previews($1::uuid[])", [[busy, quiet, empty]],
    ), role)).rows;
    const pageFor = async (id, before = null, role) => (await as(db, id, () => db.query(
      "select * from public.get_booking_message_page($1,$2,51)", [busy, before],
    ), role)).rows;

    const previews = new Map((await previewsFor(customer)).map((entry) => [entry.booking_id, entry]));
    assert.equal(previews.get(busy).last_message.id, sent);
    assert.equal(previews.get(quiet).last_message.id, quietId);
    assert.equal(previews.get(empty).last_message, null);
    assert.equal(previews.get(empty).payment_status, "paid");
    assert.equal((await previewsFor(provider)).length, 3);
    assert.deepEqual(await previewsFor(unrelated), []);
    assert.deepEqual(await pageFor(unrelated), []);
    assert.deepEqual(await previewsFor(admin), []);
    assert.deepEqual(await pageFor(admin), []);
    await assert.rejects(previewsFor(null, "anon"), /permission denied/);
    await assert.rejects(pageFor(null, null, "anon"), /permission denied/);
    assert.deepEqual(await pageFor(customer, quietId), [], "Cursors only apply to the same booking");

    const seen = [];
    let before = null;
    for (;;) {
      const page = await pageFor(provider, before);
      seen.push(...page.slice(0, 50).map((row) => row.id));
      if (page.length <= 50) break;
      before = page[49].id;
    }
    assert.equal(seen[0], sent);
    assert.equal(seen.at(-1), "7d000000-0000-4000-8100-000000000001");
    assert.equal(new Set(seen).size, 501);
    assert.equal(seen.length, 501);
  } finally {
    await db.close();
  }
});
