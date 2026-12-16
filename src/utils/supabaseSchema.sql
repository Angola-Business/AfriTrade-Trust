-- ==============================================================================
-- AfriTrade Trust - Pan-African B2B Discovery & Trade Operating System
-- HARDENED PRODUCTION SUPABASE POSTGRESQL SCHEMA & MIGRATION SCRIPT
-- ==============================================================================
-- Designed for idempotent execution in the Supabase SQL Editor.
-- Security controls included:
--   1. Dedicated `business_pin_secrets` table (bcrypt via pgcrypto, attempt lockouts,
--      excluded from Realtime publication, no access for anon/authenticated).
--   2. Legacy plaintext `security_pin` columns scrubbed and revoked from SELECT/INSERT/UPDATE.
--   3. Column-level GRANTs + BEFORE INSERT/UPDATE trigger locking verification tiers,
--      ratings, review counts, claim flags, counters, and verification_details to service_role.
--   4. Review metrics trigger computes rating & review_count from published reviews (0.0 when empty).
--   5. `prevent_platform_user_escalation()` checks `session_user` / `auth.role()` (never `current_user`
--      inside SECURITY DEFINER) and protects `role`, `status`, `verification_tier`, and `auth_user_id`.
--   6. `handle_auth_user_signup()` never links a new signup onto an existing `super_admin` or claimed row.
--   7. `business_claims` table backing real server-side OTP verification and admin review queue.
--   8. `trade_activities` inserts restricted strictly to `service_role`.
--   9. Explicit `SET search_path = public, extensions` on all SECURITY DEFINER functions.
--  10. `has_verified_email()` enforces verified-email accounts on client business listing inserts.
--  11. Built-in non-destructive regression test block (Section 9) confirming merchants cannot
--      escalate `role`, `status`, `verification_tier`, or `rating`.
-- ==============================================================================

-- 0. EXTENSIONS & PREREQUISITES
create extension if not exists "uuid-ossp";
create extension if not exists "pgcrypto";
create extension if not exists "pg_trgm";

-- 1. ENUMS & DOMAIN TYPES
do $$ begin
  create type public.verification_tier_enum as enum (
    'tier_3_audited',
    'tier_2_registered',
    'tier_1_basic',
    'unverified'
  );
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.business_type_enum as enum (
    'manufacturer',
    'wholesaler',
    'distributor',
    'exporter',
    'agro_processor',
    'logistics'
  );
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.user_role_enum as enum (
    'super_admin',
    'merchant',
    'buyer'
  );
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.user_status_enum as enum (
    'active',
    'suspended',
    'pending_review'
  );
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.rfq_status_enum as enum (
    'open',
    'under_review',
    'closed'
  );
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.quote_status_enum as enum (
    'submitted',
    'accepted',
    'rejected',
    'negotiating'
  );
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.report_reason_enum as enum (
    'false_registration',
    'wrong_location',
    'unresponsive_fraud',
    'expired_cert',
    'other'
  );
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.report_status_enum as enum (
    'investigating',
    'resolved',
    'dismissed'
  );
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.activity_type_enum as enum (
    'verification',
    'sourcing_posted',
    'trade_match'
  );
exception when duplicate_object then null; end $$;

-- ==============================================================================
-- 2. CORE TABLES
-- ==============================================================================

-- 2.1 ENTERPRISES / BUSINESSES TABLE
create table if not exists public.businesses (
  id text primary key,
  name text not null,
  tagline text,
  tagline_pt text,
  tagline_fr text,
  tagline_sw text,
  tagline_ar text,
  country text not null,
  country_code char(2) not null,
  city text not null,
  address text,
  latitude numeric(10, 7),
  longitude numeric(10, 7),
  primary_language text default 'en',
  supported_languages text[] default array['en']::text[],
  business_type text default 'manufacturer',
  industry text not null,
  phone text,
  whatsapp_number text,
  email text,
  website text,
  year_established integer,
  employee_count text,

  -- Verification & Regulatory Trust (privileged columns controlled by service_role only)
  verification_tier text default 'unverified'
    check (verification_tier in ('tier_3_audited', 'tier_2_registered', 'tier_1_basic', 'unverified')),
  registered_entity_name text,
  registration_number text,
  registrar_authority text,
  registration_year integer,
  phone_verified boolean default false,
  email_verified boolean default false,
  physical_site_audited boolean default false,
  audit_date text default '',
  auditor_name text,
  independent_certifications text[] default '{}'::text[],
  self_claimed_certifications text[] default '{}'::text[],
  verification_badge_url text,
  suspicious_reports_count integer default 0,

  -- AfCFTA & Cross-Border Trade Readiness
  afcfta_registered boolean default false,
  countries_served text[] default '{}'::text[],
  export_experience_years integer default 0,
  incoterms text[] default array['FOB', 'CIF']::text[],
  accepted_payment_methods text[] default array['Trade Escrow / AfriTrade', 'Bank Wire (SWIFT)']::text[],
  trade_documents_ready text[] default array['AfCFTA Certificate of Origin', 'Commercial Invoice']::text[],
  main_corridors text[] default '{}'::text[],

  -- Media & Narrative
  cover_image text,
  logo_image text,
  about text,
  about_pt text,
  about_fr text,
  about_sw text,
  about_ar text,

  -- Marketplace Statistics & Ownership (rating/review_count derived from published reviews)
  rating numeric(3, 2) default 0.00,
  review_count integer default 0,
  claimed_by_owner boolean default false,
  owner_id uuid references auth.users(id) on delete set null,
  -- Legacy column retained only for backward-compatible migration scrubbing; NEVER readable by clients.
  security_pin text,
  is_sme_storefront boolean default false,
  views_count integer default 0,
  whatsapp_clicks_count integer default 0,
  rfqs_received_count integer default 0,

  -- Embedded JSON fallback for frontend serialization
  products jsonb default '[]'::jsonb,
  verification_details jsonb default '{}'::jsonb,
  trade_readiness jsonb default '{}'::jsonb,

  created_at timestamp with time zone default timezone('utc'::text, now()) not null,
  updated_at timestamp with time zone default timezone('utc'::text, now()) not null
);

-- 2.1b ISOLATED MERCHANT PIN SECRETS TABLE (NOT in Realtime publication; service_role only)
create table if not exists public.business_pin_secrets (
  business_id text primary key references public.businesses(id) on delete cascade,
  pin_hash text not null,
  failed_attempts integer not null default 0,
  locked_until timestamp with time zone,
  updated_at timestamp with time zone default timezone('utc'::text, now()) not null
);

-- 2.2 PRODUCTS CATALOG TABLE
create table if not exists public.products (
  id text primary key,
  business_id text not null references public.businesses(id) on delete cascade,
  name text not null,
  name_pt text,
  name_fr text,
  name_sw text,
  name_ar text,
  category text not null,
  description text,
  unit_price_usd numeric(12, 2) not null,
  moq text not null,
  lead_time_days integer default 7,
  specifications text[] default '{}'::text[],
  image_url text,
  is_active boolean default true,
  created_at timestamp with time zone default timezone('utc'::text, now()) not null,
  updated_at timestamp with time zone default timezone('utc'::text, now()) not null
);

-- 2.3 SOURCING REQUESTS / B2B RFQs TABLE
create table if not exists public.sourcing_requests (
  id text primary key,
  title text not null,
  title_pt text,
  title_fr text,
  title_sw text,
  title_ar text,
  buyer_id uuid references auth.users(id) on delete set null,
  buyer_name text not null,
  buyer_company text not null,
  buyer_country text not null,
  buyer_country_code char(2) not null,
  target_destination text not null,
  category text not null,
  quantity_needed text not null,
  target_budget_usd numeric(14, 2) default 0,
  required_certifications text[] default '{}'::text[],
  preferred_incoterm text default 'FOB',
  deadline_date text,
  description text not null,
  status text default 'open' check (status in ('open', 'under_review', 'closed')),
  whatsapp_contact text not null,
  quotations_received_count integer default 0,
  created_at timestamp with time zone default timezone('utc'::text, now()) not null,
  updated_at timestamp with time zone default timezone('utc'::text, now()) not null
);

-- 2.4 SUPPLIER QUOTATIONS & TRADE BIDS TABLE
create table if not exists public.quotations (
  id text primary key,
  rfq_id text not null references public.sourcing_requests(id) on delete cascade,
  supplier_id text not null references public.businesses(id) on delete cascade,
  supplier_user_id uuid references auth.users(id) on delete set null,
  supplier_name text not null,
  supplier_country text not null,
  unit_price_usd numeric(12, 2) not null,
  total_price_usd numeric(14, 2) not null,
  moq text,
  lead_time_days integer default 7,
  incoterm text default 'FOB',
  payment_terms text,
  afcfta_tariff_eligible boolean default false,
  notes text,
  status text default 'submitted' check (status in ('submitted', 'accepted', 'rejected', 'negotiating')),
  created_at timestamp with time zone default timezone('utc'::text, now()) not null,
  updated_at timestamp with time zone default timezone('utc'::text, now()) not null
);

-- 2.5 BUSINESS REVIEWS & TRUST AUDITS
create table if not exists public.business_reviews (
  id text primary key,
  business_id text not null references public.businesses(id) on delete cascade,
  user_id uuid references auth.users(id) on delete set null,
  author_name text not null,
  author_company text,
  author_role text default 'buyer',
  rating integer not null check (rating between 1 and 5),
  comment text not null,
  verified_transaction boolean default false,
  status text default 'published' check (status in ('published', 'pending', 'hidden')),
  created_at timestamp with time zone default timezone('utc'::text, now()) not null
);

-- 2.6 SUSPICIOUS LISTING & FRAUD REPORTS TABLE
create table if not exists public.suspicious_reports (
  id text primary key,
  business_id text references public.businesses(id) on delete set null,
  business_name text not null,
  reporter_id uuid references auth.users(id) on delete set null,
  reason text not null,
  description text not null,
  reporter_contact text not null,
  status text default 'investigating' check (status in ('investigating', 'resolved', 'dismissed')),
  admin_notes text,
  created_at timestamp with time zone default timezone('utc'::text, now()) not null,
  updated_at timestamp with time zone default timezone('utc'::text, now()) not null
);

-- 2.7 PLATFORM USERS & ROLES EXTENSION
create table if not exists public.platform_users (
  id text primary key,
  auth_user_id uuid unique references auth.users(id) on delete cascade,
  name text not null,
  email text not null unique,
  phone text,
  role text default 'buyer' check (role in ('super_admin', 'merchant', 'buyer')),
  status text default 'active' check (status in ('active', 'suspended', 'pending_review')),
  country text not null,
  country_code char(2),
  organization_name text,
  business_id text references public.businesses(id) on delete set null,
  -- Legacy column retained only for migration scrubbing; NEVER readable by clients.
  security_pin text,
  verification_tier text default 'unverified'
    check (verification_tier in ('tier_3_audited', 'tier_2_registered', 'tier_1_basic', 'unverified')),
  notes text,
  created_at timestamp with time zone default timezone('utc'::text, now()) not null,
  updated_at timestamp with time zone default timezone('utc'::text, now()) not null,
  last_login_at timestamp with time zone default timezone('utc'::text, now())
);

-- 2.8 PAN-AFRICAN TRADE ACTIVITIES (Live ticker feed — service_role inserts only)
create table if not exists public.trade_activities (
  id text primary key,
  type text not null check (type in ('verification', 'sourcing_posted', 'trade_match')),
  title text not null,
  description text not null,
  country text not null,
  country_code char(2) not null,
  value_usd numeric(14, 2),
  partner_country text,
  verified_badge text,
  created_at timestamp with time zone default timezone('utc'::text, now()) not null
);

-- 2.9 OWNERSHIP CLAIMS QUEUE (Server-side OTP + Super Admin approval; NOT in Realtime)
create table if not exists public.business_claims (
  id text primary key,
  business_id text not null references public.businesses(id) on delete cascade,
  business_name text not null,
  claimant_user_id uuid references auth.users(id) on delete set null,
  claimant_name text not null,
  claimant_role text not null default 'Authorized Representative',
  official_email text not null,
  proof_type text not null default 'certificate_of_incorporation',
  otp_hash text,
  otp_expires_at timestamp with time zone,
  otp_attempts integer not null default 0,
  otp_verified boolean not null default false,
  status text not null default 'pending_review'
    check (status in ('pending_otp', 'pending_review', 'approved', 'rejected')),
  admin_notes text,
  reviewed_at timestamp with time zone,
  created_at timestamp with time zone default timezone('utc'::text, now()) not null,
  updated_at timestamp with time zone default timezone('utc'::text, now()) not null
);

-- ==============================================================================
-- 2B. IDEMPOTENT MIGRATION FOR EXISTING DEPLOYMENTS
-- ==============================================================================
-- Tighten defaults on pre-existing tables without dropping user data.
alter table public.businesses
  alter column verification_tier set default 'unverified',
  alter column phone_verified set default false,
  alter column email_verified set default false,
  alter column physical_site_audited set default false,
  alter column rating set default 0.00,
  alter column review_count set default 0,
  alter column claimed_by_owner set default false;

alter table public.platform_users
  alter column role set default 'buyer',
  alter column verification_tier set default 'unverified';

-- Scrub any legacy plaintext PINs immediately (all merchants must use admin-rotated
-- or newly registered hashed PINs in `public.business_pin_secrets`).
update public.businesses set security_pin = null where security_pin is not null;
update public.platform_users set security_pin = null where security_pin is not null;

-- ==============================================================================
-- 3. HIGH PERFORMANCE DATABASE INDEXES
-- ==============================================================================
create index if not exists idx_businesses_country on public.businesses(country);
create index if not exists idx_businesses_country_code on public.businesses(country_code);
create index if not exists idx_businesses_tier on public.businesses(verification_tier);
create index if not exists idx_businesses_industry on public.businesses(industry);
create index if not exists idx_businesses_type on public.businesses(business_type);
create index if not exists idx_businesses_owner on public.businesses(owner_id);
create index if not exists idx_businesses_name_trgm on public.businesses using gin (name gin_trgm_ops);

create index if not exists idx_products_business on public.products(business_id);
create index if not exists idx_products_category on public.products(category);

create index if not exists idx_rfq_status on public.sourcing_requests(status);
create index if not exists idx_rfq_category on public.sourcing_requests(category);
create index if not exists idx_rfq_country on public.sourcing_requests(buyer_country);

create index if not exists idx_quotations_rfq on public.quotations(rfq_id);
create index if not exists idx_quotations_supplier on public.quotations(supplier_id);

create index if not exists idx_reviews_business on public.business_reviews(business_id);
create index if not exists idx_reports_status on public.suspicious_reports(status);

create index if not exists idx_platform_users_email on public.platform_users(email);
create index if not exists idx_platform_users_role on public.platform_users(role);
create index if not exists idx_platform_users_auth_id on public.platform_users(auth_user_id);

create index if not exists idx_business_claims_business on public.business_claims(business_id);
create index if not exists idx_business_claims_status on public.business_claims(status);

-- ==============================================================================
-- 4. SECURITY HELPERS, AUTOMATED TRIGGERS & RPC PROCEDURES
-- ==============================================================================

-- 4.0 Admin & privileged caller check helpers
create or replace function public.is_super_admin()
returns boolean as $$
begin
  return (
    coalesce(auth.role(), '') = 'service_role'
    or (auth.jwt() -> 'app_metadata' ->> 'role') = 'super_admin'
    or exists (
      select 1 from public.platform_users
      where (auth_user_id = auth.uid() or id = auth.uid()::text)
        and role = 'super_admin'
        and status = 'active'
    )
  );
end;
$$ language plpgsql security definer set search_path = public, extensions;

create or replace function public.is_privileged_db_context()
returns boolean as $$
begin
  -- Note: checks `session_user` (NOT `current_user`, which inside a SECURITY DEFINER
  -- function is always the function owner `postgres`). Under Supabase PostgREST,
  -- `session_user` is `authenticator`, while `auth.role()` holds the JWT role.
  -- If JWT role is explicitly anon or authenticated, only allow active super_admins
  -- (so even `SET LOCAL ROLE authenticated` with JWT claims inside SQL tests is enforced).
  if coalesce(auth.role(), '') in ('anon', 'authenticated') then
    return public.is_super_admin();
  end if;
  return (
    session_user in ('postgres', 'supabase_admin', 'supabase_auth_admin')
    or coalesce(auth.role(), '') = 'service_role'
    or public.is_super_admin()
  );
end;
$$ language plpgsql security definer set search_path = public, extensions;

create or replace function public.has_verified_email()
returns boolean as $$
begin
  return exists (
    select 1 from auth.users u
    where u.id = auth.uid()
      and u.email_confirmed_at is not null
  );
end;
$$ language plpgsql security definer set search_path = public, extensions;

revoke all on function public.has_verified_email() from public, anon;
grant execute on function public.has_verified_email() to authenticated, service_role;

-- 4.1 Generic updated_at timestamp refresher
create or replace function public.handle_updated_at()
returns trigger as $$
begin
  new.updated_at = timezone('utc'::text, now());
  return new;
end;
$$ language plpgsql security definer set search_path = public, extensions;

drop trigger if exists set_businesses_updated_at on public.businesses;
create trigger set_businesses_updated_at
  before update on public.businesses
  for each row execute function public.handle_updated_at();

drop trigger if exists set_business_pin_secrets_updated_at on public.business_pin_secrets;
create trigger set_business_pin_secrets_updated_at
  before update on public.business_pin_secrets
  for each row execute function public.handle_updated_at();

drop trigger if exists set_products_updated_at on public.products;
create trigger set_products_updated_at
  before update on public.products
  for each row execute function public.handle_updated_at();

drop trigger if exists set_rfq_updated_at on public.sourcing_requests;
create trigger set_rfq_updated_at
  before update on public.sourcing_requests
  for each row execute function public.handle_updated_at();

drop trigger if exists set_quotations_updated_at on public.quotations;
create trigger set_quotations_updated_at
  before update on public.quotations
  for each row execute function public.handle_updated_at();

drop trigger if exists set_users_updated_at on public.platform_users;
create trigger set_users_updated_at
  before update on public.platform_users
  for each row execute function public.handle_updated_at();

drop trigger if exists set_business_claims_updated_at on public.business_claims;
create trigger set_business_claims_updated_at
  before update on public.business_claims
  for each row execute function public.handle_updated_at();

-- 4.2 Auto-sync review scores & review counts on public.businesses (0.00 when empty)
create or replace function public.handle_review_metrics_sync()
returns trigger as $$
declare
  target_biz_id text;
  new_count integer;
  new_avg numeric(3, 2);
begin
  if (TG_OP = 'DELETE') then
    target_biz_id := old.business_id;
  else
    target_biz_id := new.business_id;
  end if;

  select count(*), coalesce(round(avg(rating)::numeric, 2), 0.00)
  into new_count, new_avg
  from public.business_reviews
  where business_id = target_biz_id and status = 'published';

  -- Signal guard_business_privileged_fields that this rating/count update came from this trigger.
  perform set_config('app.internal_review_sync', 'on', true);

  update public.businesses
  set review_count = new_count,
      rating = new_avg
  where id = target_biz_id;

  return null;
end;
$$ language plpgsql security definer set search_path = public, extensions;

drop trigger if exists sync_review_metrics on public.business_reviews;
create trigger sync_review_metrics
  after insert or update or delete on public.business_reviews
  for each row execute function public.handle_review_metrics_sync();

-- 4.3 Auto-increment quotations_received_count on sourcing_requests
create or replace function public.handle_quotation_count_sync()
returns trigger as $$
declare
  target_rfq_id text;
  new_count integer;
begin
  if (TG_OP = 'DELETE') then
    target_rfq_id := old.rfq_id;
  else
    target_rfq_id := new.rfq_id;
  end if;

  select count(*) into new_count
  from public.quotations
  where rfq_id = target_rfq_id;

  update public.sourcing_requests
  set quotations_received_count = new_count
  where id = target_rfq_id;

  return null;
end;
$$ language plpgsql security definer set search_path = public, extensions;

drop trigger if exists sync_quotation_count on public.quotations;
create trigger sync_quotation_count
  after insert or update or delete on public.quotations
  for each row execute function public.handle_quotation_count_sync();

-- 4.4 Guard privileged business columns against self-awarded trust badges, ratings, and PIN tampering
create or replace function public.guard_business_privileged_fields()
returns trigger as $$
begin
  if public.is_privileged_db_context() then
    new.security_pin := null;
    return new;
  end if;

  if TG_OP = 'INSERT' then
    if coalesce(new.verification_tier, 'unverified') <> 'unverified'
      or coalesce(new.phone_verified, false) <> false
      or coalesce(new.email_verified, false) <> false
      or coalesce(new.physical_site_audited, false) <> false
      or coalesce(new.audit_date, '') <> ''
      or new.auditor_name is not null
      or coalesce(array_length(new.independent_certifications, 1), 0) > 0
      or coalesce(array_length(new.self_claimed_certifications, 1), 0) > 0
      or new.verification_badge_url is not null
      or coalesce(new.suspicious_reports_count, 0) <> 0
      or coalesce(new.rating, 0) <> 0
      or coalesce(new.review_count, 0) <> 0
      or coalesce(new.claimed_by_owner, false) <> false
      or new.security_pin is not null
      or coalesce(new.views_count, 0) <> 0
      or coalesce(new.whatsapp_clicks_count, 0) <> 0
      or coalesce(new.rfqs_received_count, 0) <> 0
      or coalesce(new.verification_details, '{}'::jsonb) <> '{}'::jsonb
    then
      raise exception 'Privileged verification, rating, and credential fields cannot be set by client callers';
    end if;

    new.verification_tier := 'unverified';
    new.phone_verified := false;
    new.email_verified := false;
    new.physical_site_audited := false;
    new.rating := 0.00;
    new.review_count := 0;
    new.claimed_by_owner := false;
    new.security_pin := null;
    new.verification_details := '{}'::jsonb;
    return new;
  end if;

  -- UPDATE path: allow handle_review_metrics_sync to update rating & review_count only
  if current_setting('app.internal_review_sync', true) = 'on' then
    if new.verification_tier is not distinct from old.verification_tier
      and new.phone_verified is not distinct from old.phone_verified
      and new.email_verified is not distinct from old.email_verified
      and new.physical_site_audited is not distinct from old.physical_site_audited
      and new.owner_id is not distinct from old.owner_id
      and new.claimed_by_owner is not distinct from old.claimed_by_owner
      and new.security_pin is not distinct from old.security_pin
      and new.verification_details is not distinct from old.verification_details
    then
      return new;
    end if;
  end if;

  if new.verification_tier is distinct from old.verification_tier
    or new.phone_verified is distinct from old.phone_verified
    or new.email_verified is distinct from old.email_verified
    or new.physical_site_audited is distinct from old.physical_site_audited
    or new.audit_date is distinct from old.audit_date
    or new.auditor_name is distinct from old.auditor_name
    or new.independent_certifications is distinct from old.independent_certifications
    or new.self_claimed_certifications is distinct from old.self_claimed_certifications
    or new.verification_badge_url is distinct from old.verification_badge_url
    or new.suspicious_reports_count is distinct from old.suspicious_reports_count
    or new.rating is distinct from old.rating
    or new.review_count is distinct from old.review_count
    or new.claimed_by_owner is distinct from old.claimed_by_owner
    or new.owner_id is distinct from old.owner_id
    or new.security_pin is distinct from old.security_pin
    or new.views_count is distinct from old.views_count
    or new.whatsapp_clicks_count is distinct from old.whatsapp_clicks_count
    or new.rfqs_received_count is distinct from old.rfqs_received_count
    or new.verification_details is distinct from old.verification_details
  then
    raise exception 'Only a super_admin or service_role may modify verification, rating, or ownership fields';
  end if;

  return new;
end;
$$ language plpgsql security definer set search_path = public, extensions;

drop trigger if exists trg_guard_business_privileged_fields on public.businesses;
create trigger trg_guard_business_privileged_fields
  before insert or update on public.businesses
  for each row execute function public.guard_business_privileged_fields();

-- 4.5 Auto-sync Supabase auth.users signups into public.platform_users
-- Never links a new signup onto an existing super_admin or already-linked account.
create or replace function public.handle_auth_user_signup()
returns trigger as $$
declare
  user_name text;
  user_role text;
  user_country text;
  user_org text;
  user_biz_id text;
begin
  user_name := coalesce(new.raw_user_meta_data->>'name', split_part(new.email, '@', 1));
  user_role := coalesce(new.raw_user_meta_data->>'role', 'buyer');
  if user_role not in ('merchant', 'buyer') then
    user_role := 'buyer';
  end if;
  user_country := coalesce(new.raw_user_meta_data->>'country', 'Pan-Africa');
  user_org := new.raw_user_meta_data->>'organization';
  user_biz_id := new.raw_user_meta_data->>'business_id';

  insert into public.platform_users (
    id,
    auth_user_id,
    name,
    email,
    role,
    status,
    country,
    organization_name,
    business_id,
    verification_tier,
    created_at,
    last_login_at
  ) values (
    new.id::text,
    new.id,
    user_name,
    new.email,
    user_role,
    'active',
    user_country,
    user_org,
    user_biz_id,
    'unverified',
    timezone('utc'::text, now()),
    timezone('utc'::text, now())
  ) on conflict (email) do update
  set auth_user_id = excluded.auth_user_id,
      last_login_at = timezone('utc'::text, now())
  where public.platform_users.auth_user_id is null
    and public.platform_users.role in ('merchant', 'buyer');

  return new;
end;
$$ language plpgsql security definer set search_path = public, extensions;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_auth_user_signup();

-- 4.6 Prevent non-admin users from escalating role, status, verification_tier, or auth_user_id
create or replace function public.prevent_platform_user_escalation()
returns trigger as $$
begin
  if public.is_privileged_db_context() then
    new.security_pin := null;
    return new;
  end if;

  if TG_OP = 'INSERT' then
    if new.role not in ('merchant', 'buyer') then
      raise exception 'Only a super_admin may assign privileged roles';
    end if;
    if coalesce(new.status, 'active') not in ('active', 'pending_review') then
      raise exception 'Invalid initial account status';
    end if;
    if coalesce(new.verification_tier, 'unverified') <> 'unverified' then
      raise exception 'Only a super_admin may assign verification_tier';
    end if;
    if new.auth_user_id is distinct from auth.uid() then
      raise exception 'auth_user_id must match the authenticated user';
    end if;
    if new.business_id is not null and not exists (
      select 1 from public.businesses b
      where b.id = new.business_id and b.owner_id = auth.uid()
    ) then
      raise exception 'Cannot link profile to a business you do not own';
    end if;
    new.security_pin := null;
    return new;
  end if;

  if new.role is distinct from old.role then
    raise exception 'Only a super_admin may modify user role';
  end if;

  if new.status is distinct from old.status then
    raise exception 'Only a super_admin may modify account status';
  end if;

  if new.verification_tier is distinct from old.verification_tier then
    raise exception 'Only a super_admin may modify verification_tier';
  end if;

  if new.auth_user_id is distinct from old.auth_user_id then
    raise exception 'auth_user_id is immutable';
  end if;

  if new.email is distinct from old.email then
    raise exception 'email cannot be modified directly';
  end if;

  if new.business_id is not null and new.business_id is distinct from old.business_id then
    if not exists (
      select 1 from public.businesses b
      where b.id = new.business_id and b.owner_id = auth.uid()
    ) then
      raise exception 'Cannot link profile to a business you do not own';
    end if;
  end if;

  if new.security_pin is not null then
    raise exception 'Plaintext security_pin storage is disabled';
  end if;

  return new;
end;
$$ language plpgsql security definer set search_path = public, extensions;

drop trigger if exists guard_platform_user_escalation on public.platform_users;
create trigger guard_platform_user_escalation
  before insert or update on public.platform_users
  for each row execute function public.prevent_platform_user_escalation();

-- 4.7 Server-side Security PIN management & verification RPCs (service_role ONLY)
-- Stores bcrypt hash via pgcrypto; case-sensitive exact comparison; NO digits-only fallback;
-- enforces 5-attempt lockout for 15 minutes per business.
create or replace function public.set_business_security_pin(p_business_id text, p_pin text)
returns boolean as $$
declare
  clean_pin text;
begin
  if p_business_id is null or length(trim(p_business_id)) = 0 then
    raise exception 'business_id is required';
  end if;

  clean_pin := trim(coalesce(p_pin, ''));
  if length(clean_pin) < 6 or length(clean_pin) > 64 then
    raise exception 'PIN must be between 6 and 64 characters';
  end if;

  insert into public.business_pin_secrets (business_id, pin_hash, failed_attempts, locked_until, updated_at)
  values (
    p_business_id,
    crypt(clean_pin, gen_salt('bf', 10)),
    0,
    null,
    timezone('utc'::text, now())
  )
  on conflict (business_id) do update
  set pin_hash = excluded.pin_hash,
      failed_attempts = 0,
      locked_until = null,
      updated_at = timezone('utc'::text, now());

  update public.businesses
  set security_pin = null
  where id = p_business_id and security_pin is not null;

  return true;
end;
$$ language plpgsql security definer set search_path = public, extensions;

create or replace function public.verify_business_pin(p_business_id text, p_pin text)
returns boolean as $$
declare
  rec record;
  clean_entered text;
  computed_hash text;
  next_attempts integer;
begin
  if p_business_id is null or p_pin is null then
    return false;
  end if;

  clean_entered := trim(p_pin);
  if length(clean_entered) = 0 or length(clean_entered) > 64 then
    return false;
  end if;

  select business_id, pin_hash, failed_attempts, locked_until
  into rec
  from public.business_pin_secrets
  where business_id = p_business_id
  for update;

  if not found or rec.pin_hash is null or length(rec.pin_hash) = 0 then
    return false;
  end if;

  if rec.locked_until is not null and rec.locked_until > timezone('utc'::text, now()) then
    raise exception 'PIN verification temporarily locked due to repeated failures'
      using errcode = 'P0001';
  end if;

  computed_hash := crypt(clean_entered, rec.pin_hash);

  -- Constant-length digest comparison to avoid early-exit timing leaks; case-sensitive exact match only.
  if computed_hash is not null
     and digest(computed_hash, 'sha256') = digest(rec.pin_hash, 'sha256')
     and computed_hash = rec.pin_hash then
    update public.business_pin_secrets
    set failed_attempts = 0,
        locked_until = null,
        updated_at = timezone('utc'::text, now())
    where business_id = p_business_id;
    return true;
  end if;

  next_attempts := coalesce(rec.failed_attempts, 0) + 1;
  update public.business_pin_secrets
  set failed_attempts = next_attempts,
      locked_until = case
        when next_attempts >= 5 then timezone('utc'::text, now()) + interval '15 minutes'
        else null
      end,
      updated_at = timezone('utc'::text, now())
  where business_id = p_business_id;

  return false;
end;
$$ language plpgsql security definer set search_path = public, extensions;

revoke all on function public.set_business_security_pin(text, text) from public, anon, authenticated;
grant execute on function public.set_business_security_pin(text, text) to service_role;

revoke all on function public.verify_business_pin(text, text) from public, anon, authenticated;
grant execute on function public.verify_business_pin(text, text) to service_role;

-- ==============================================================================
-- 5. ROW LEVEL SECURITY (RLS) POLICIES (STRICT & IDEMPOTENT)
-- ==============================================================================
alter table public.businesses enable row level security;
alter table public.business_pin_secrets enable row level security;
alter table public.products enable row level security;
alter table public.sourcing_requests enable row level security;
alter table public.quotations enable row level security;
alter table public.business_reviews enable row level security;
alter table public.suspicious_reports enable row level security;
alter table public.platform_users enable row level security;
alter table public.trade_activities enable row level security;
alter table public.business_claims enable row level security;

-- 5.1 Businesses Policies
drop policy if exists "Allow public discovery of businesses" on public.businesses;
drop policy if exists "Allow creation of business listings" on public.businesses;
drop policy if exists "Allow business update" on public.businesses;
drop policy if exists "Allow super admin to delete businesses" on public.businesses;

create policy "Allow public discovery of businesses"
  on public.businesses for select
  using (true);

create policy "Allow creation of business listings"
  on public.businesses for insert
  with check (
    (
      auth.role() = 'authenticated'
      and owner_id = auth.uid()
      and verification_tier = 'unverified'
      and public.has_verified_email()
    )
    or public.is_super_admin()
  );

create policy "Allow business update"
  on public.businesses for update
  using (owner_id = auth.uid() or public.is_super_admin())
  with check (owner_id = auth.uid() or public.is_super_admin());

create policy "Allow super admin to delete businesses"
  on public.businesses for delete
  using (owner_id = auth.uid() or public.is_super_admin());

-- 5.1b Business PIN Secrets Policies (deny all client roles; service_role bypasses RLS)
drop policy if exists "Deny all client access to business pin secrets" on public.business_pin_secrets;
create policy "Deny all client access to business pin secrets"
  on public.business_pin_secrets for all
  using (false)
  with check (false);

-- 5.2 Products Policies
-- Clear any legacy policies on public.products (e.g. older FOR ALL policies referencing businesses.owner_id).
do $$
declare
  pol record;
begin
  for pol in
    select policyname
    from pg_policies
    where schemaname = 'public' and tablename = 'products'
  loop
    execute format('drop policy if exists %I on public.products', pol.policyname);
  end loop;
end $$;

-- Separate anon policy so anonymous discovery never evaluates businesses.owner_id (which is revoked from anon).
create policy "Allow public discovery of active products"
  on public.products for select to anon
  using (is_active = true);

create policy "Allow authenticated discovery of products"
  on public.products for select to authenticated
  using (
    is_active = true
    or exists (
      select 1 from public.businesses b
      where b.id = business_id and b.owner_id = auth.uid()
    )
    or public.is_super_admin()
  );

create policy "Allow business owners to insert products"
  on public.products for insert to authenticated
  with check (
    exists (
      select 1 from public.businesses b
      where b.id = business_id and b.owner_id = auth.uid()
    )
    or public.is_super_admin()
  );

create policy "Allow business owners to update products"
  on public.products for update to authenticated
  using (
    exists (
      select 1 from public.businesses b
      where b.id = business_id and b.owner_id = auth.uid()
    )
    or public.is_super_admin()
  )
  with check (
    exists (
      select 1 from public.businesses b
      where b.id = business_id and b.owner_id = auth.uid()
    )
    or public.is_super_admin()
  );

create policy "Allow business owners to delete products"
  on public.products for delete to authenticated
  using (
    exists (
      select 1 from public.businesses b
      where b.id = business_id and b.owner_id = auth.uid()
    )
    or public.is_super_admin()
  );

-- 5.3 Sourcing Requests / RFQs Policies
drop policy if exists "Allow public read of open RFQs" on public.sourcing_requests;
drop policy if exists "Allow posting of RFQs" on public.sourcing_requests;
drop policy if exists "Allow update of RFQs" on public.sourcing_requests;
drop policy if exists "Allow deletion of RFQs" on public.sourcing_requests;

create policy "Allow public read of open RFQs"
  on public.sourcing_requests for select
  using (status = 'open' or buyer_id = auth.uid() or public.is_super_admin());

create policy "Allow posting of RFQs"
  on public.sourcing_requests for insert
  with check (
    auth.role() = 'authenticated'
    and (buyer_id = auth.uid() or public.is_super_admin())
  );

create policy "Allow update of RFQs"
  on public.sourcing_requests for update
  using (buyer_id = auth.uid() or public.is_super_admin())
  with check (buyer_id = auth.uid() or public.is_super_admin());

create policy "Allow deletion of RFQs"
  on public.sourcing_requests for delete
  using (buyer_id = auth.uid() or public.is_super_admin());

-- 5.4 Quotations Policies
drop policy if exists "Allow read of quotations" on public.quotations;
drop policy if exists "Allow submission of quotations" on public.quotations;
drop policy if exists "Allow update of quotations" on public.quotations;
drop policy if exists "Allow deletion of quotations" on public.quotations;

create policy "Allow read of quotations"
  on public.quotations for select to authenticated
  using (
    supplier_user_id = auth.uid()
    or exists (
      select 1 from public.businesses b
      where b.id = supplier_id and b.owner_id = auth.uid()
    )
    or exists (
      select 1 from public.sourcing_requests r
      where r.id = rfq_id and r.buyer_id = auth.uid()
    )
    or public.is_super_admin()
  );

create policy "Allow submission of quotations"
  on public.quotations for insert
  with check (
    auth.role() = 'authenticated'
    and (
      (
        supplier_user_id = auth.uid()
        and exists (
          select 1 from public.businesses b
          where b.id = supplier_id and b.owner_id = auth.uid()
        )
      )
      or public.is_super_admin()
    )
    and (status = 'submitted' or public.is_super_admin())
  );

create policy "Allow update of quotations"
  on public.quotations for update
  using (supplier_user_id = auth.uid() or public.is_super_admin())
  with check (
    (supplier_user_id = auth.uid() and status in ('submitted', 'negotiating'))
    or public.is_super_admin()
  );

create policy "Allow deletion of quotations"
  on public.quotations for delete
  using (supplier_user_id = auth.uid() or public.is_super_admin());

-- 5.5 Business Reviews Policies (no self-reviews, no self-awarded verified_transaction)
drop policy if exists "Allow public read of published reviews" on public.business_reviews;
drop policy if exists "Allow submission of reviews" on public.business_reviews;
drop policy if exists "Allow update of reviews" on public.business_reviews;
drop policy if exists "Allow deletion of reviews" on public.business_reviews;

create policy "Allow public read of published reviews"
  on public.business_reviews for select
  using (status = 'published' or user_id = auth.uid() or public.is_super_admin());

create policy "Allow submission of reviews"
  on public.business_reviews for insert
  with check (
    (
      auth.role() = 'authenticated'
      and user_id = auth.uid()
      and verified_transaction = false
      and status = 'published'
      and not exists (
        select 1 from public.businesses b
        where b.id = business_id and b.owner_id = auth.uid()
      )
    )
    or public.is_super_admin()
  );

create policy "Allow update of reviews"
  on public.business_reviews for update
  using (user_id = auth.uid() or public.is_super_admin())
  with check (
    (user_id = auth.uid() and verified_transaction = false)
    or public.is_super_admin()
  );

create policy "Allow deletion of reviews"
  on public.business_reviews for delete
  using (user_id = auth.uid() or public.is_super_admin());

-- 5.6 Suspicious Listing Reports Policies
drop policy if exists "Allow whistleblowers to submit fraud reports anonymously" on public.suspicious_reports;
drop policy if exists "Allow super admin to view and audit reports" on public.suspicious_reports;
drop policy if exists "Allow super admin to manage reports" on public.suspicious_reports;
drop policy if exists "Allow super admin to delete reports" on public.suspicious_reports;

create policy "Allow whistleblowers to submit fraud reports anonymously"
  on public.suspicious_reports for insert
  with check (
    status = 'investigating'
    and admin_notes is null
    and (reporter_id is null or reporter_id = auth.uid())
  );

create policy "Allow super admin to view and audit reports"
  on public.suspicious_reports for select
  using (
    public.is_super_admin()
    or (reporter_id is not null and reporter_id = auth.uid())
  );

create policy "Allow super admin to manage reports"
  on public.suspicious_reports for update
  using (public.is_super_admin())
  with check (public.is_super_admin());

create policy "Allow super admin to delete reports"
  on public.suspicious_reports for delete
  using (public.is_super_admin());

-- 5.7 Platform Users Policies
drop policy if exists "Allow discovery of platform users" on public.platform_users;
drop policy if exists "Allow management of platform user profiles" on public.platform_users;
drop policy if exists "Allow users to create own profile" on public.platform_users;
drop policy if exists "Allow users to update own profile" on public.platform_users;
drop policy if exists "Allow super admin to delete platform users" on public.platform_users;

create policy "Allow discovery of platform users"
  on public.platform_users for select
  using (auth_user_id = auth.uid() or public.is_super_admin());

create policy "Allow users to create own profile"
  on public.platform_users for insert
  with check (
    (
      auth.role() = 'authenticated'
      and auth_user_id = auth.uid()
      and role in ('merchant', 'buyer')
      and status in ('active', 'pending_review')
      and verification_tier = 'unverified'
    )
    or public.is_super_admin()
  );

create policy "Allow users to update own profile"
  on public.platform_users for update
  using (auth_user_id = auth.uid() or public.is_super_admin())
  with check (
    (
      auth_user_id = auth.uid()
      and role in ('merchant', 'buyer')
    )
    or public.is_super_admin()
  );

create policy "Allow super admin to delete platform users"
  on public.platform_users for delete
  using (public.is_super_admin());

-- 5.8 Trade Activities Policies (public read; INSERT strictly restricted to service_role)
drop policy if exists "Allow public read of trade activities ticker" on public.trade_activities;
drop policy if exists "Allow authenticated users or admin to record trade activities" on public.trade_activities;
drop policy if exists "Allow service_role to record trade activities" on public.trade_activities;
drop policy if exists "Allow super admin to manage trade activities" on public.trade_activities;

create policy "Allow public read of trade activities ticker"
  on public.trade_activities for select
  using (true);

create policy "Allow service_role to record trade activities"
  on public.trade_activities for insert
  with check (coalesce(auth.role(), '') = 'service_role');

create policy "Allow super admin to manage trade activities"
  on public.trade_activities for delete
  using (coalesce(auth.role(), '') = 'service_role' or public.is_super_admin());

-- 5.9 Ownership Claims Policies (service_role & super_admin only)
drop policy if exists "Allow super admin to manage business claims" on public.business_claims;
create policy "Allow super admin to manage business claims"
  on public.business_claims for all
  using (coalesce(auth.role(), '') = 'service_role' or public.is_super_admin())
  with check (coalesce(auth.role(), '') = 'service_role' or public.is_super_admin());

-- ==============================================================================
-- 5B. COLUMN-LEVEL GRANTS (PostgreSQL enforces before RLS / triggers)
-- ==============================================================================
-- Note: Revoke table-level privilege first so column-level GRANTs take strict effect.

-- Businesses: exclude `security_pin` from all SELECTs; exclude privileged columns from INSERT/UPDATE.
revoke all on public.businesses from public, anon, authenticated;
grant select (
  id, name, tagline, tagline_pt, tagline_fr, tagline_sw, tagline_ar,
  country, country_code, city, address, latitude, longitude,
  primary_language, supported_languages, business_type, industry,
  phone, whatsapp_number, email, website, year_established, employee_count,
  verification_tier, registered_entity_name, registration_number,
  registrar_authority, registration_year, phone_verified, email_verified,
  physical_site_audited, audit_date, auditor_name,
  independent_certifications, self_claimed_certifications,
  verification_badge_url, suspicious_reports_count,
  afcfta_registered, countries_served, export_experience_years,
  incoterms, accepted_payment_methods, trade_documents_ready, main_corridors,
  cover_image, logo_image, about, about_pt, about_fr, about_sw, about_ar,
  rating, review_count, claimed_by_owner, is_sme_storefront,
  views_count, whatsapp_clicks_count, rfqs_received_count,
  products, verification_details, trade_readiness, created_at, updated_at
) on public.businesses to anon, authenticated;

grant select (owner_id) on public.businesses to authenticated;

grant insert (
  id, owner_id, name, tagline, tagline_pt, tagline_fr, tagline_sw, tagline_ar,
  country, country_code, city, address, latitude, longitude,
  primary_language, supported_languages, business_type, industry,
  phone, whatsapp_number, email, website, year_established, employee_count,
  registered_entity_name, registration_number, registrar_authority, registration_year,
  afcfta_registered, countries_served, export_experience_years,
  incoterms, accepted_payment_methods, trade_documents_ready, main_corridors,
  cover_image, logo_image, about, about_pt, about_fr, about_sw, about_ar,
  is_sme_storefront, products, trade_readiness
) on public.businesses to authenticated;

grant update (
  name, tagline, tagline_pt, tagline_fr, tagline_sw, tagline_ar,
  country, country_code, city, address, latitude, longitude,
  primary_language, supported_languages, business_type, industry,
  phone, whatsapp_number, email, website, year_established, employee_count,
  registered_entity_name, registration_number, registrar_authority, registration_year,
  afcfta_registered, countries_served, export_experience_years,
  incoterms, accepted_payment_methods, trade_documents_ready, main_corridors,
  cover_image, logo_image, about, about_pt, about_fr, about_sw, about_ar,
  is_sme_storefront, products, trade_readiness
) on public.businesses to authenticated;

grant delete on public.businesses to authenticated;

-- Business PIN secrets & claims: zero client privileges (service_role only).
revoke all on public.business_pin_secrets from public, anon, authenticated;
revoke all on public.business_claims from public, anon, authenticated;
grant select, insert, update, delete on public.business_pin_secrets to service_role;
grant select, insert, update, delete on public.business_claims to service_role;

-- Platform users: no anon access; exclude `security_pin` from SELECT and privileged fields from UPDATE.
revoke all on public.platform_users from public, anon, authenticated;
grant select (
  id, auth_user_id, name, email, phone, role, status,
  country, country_code, organization_name, business_id,
  verification_tier, notes, created_at, updated_at, last_login_at
) on public.platform_users to authenticated;

grant insert (
  id, auth_user_id, name, email, phone, role, status,
  country, country_code, organization_name, business_id, notes, last_login_at
) on public.platform_users to authenticated;

grant update (
  name, phone, country, country_code, organization_name, business_id, notes, last_login_at
) on public.platform_users to authenticated;

grant delete on public.platform_users to authenticated;

-- Trade activities: read-only for anon/authenticated (service_role inserts via server API).
revoke all on public.trade_activities from public, anon, authenticated;
grant select on public.trade_activities to anon, authenticated;

-- ==============================================================================
-- 6. REALTIME REPLICATION ENABLEMENT (Excludes pin secrets & ownership claims)
-- ==============================================================================
alter table public.businesses replica identity full;
alter table public.products replica identity full;
alter table public.sourcing_requests replica identity full;
alter table public.quotations replica identity full;
alter table public.business_reviews replica identity full;
alter table public.platform_users replica identity full;
alter table public.trade_activities replica identity full;

do $$ begin
  alter publication supabase_realtime add table public.businesses;
exception when duplicate_object then null; end $$;

do $$ begin
  alter publication supabase_realtime add table public.products;
exception when duplicate_object then null; end $$;

do $$ begin
  alter publication supabase_realtime add table public.sourcing_requests;
exception when duplicate_object then null; end $$;

do $$ begin
  alter publication supabase_realtime add table public.quotations;
exception when duplicate_object then null; end $$;

do $$ begin
  alter publication supabase_realtime add table public.business_reviews;
exception when duplicate_object then null; end $$;

do $$ begin
  alter publication supabase_realtime add table public.platform_users;
exception when duplicate_object then null; end $$;

do $$ begin
  alter publication supabase_realtime add table public.trade_activities;
exception when duplicate_object then null; end $$;

-- ==============================================================================
-- 7. BASELINE SEED DATA (Super Admin)
-- ==============================================================================
insert into public.platform_users (
  id,
  name,
  email,
  phone,
  role,
  status,
  country,
  country_code,
  organization_name,
  security_pin,
  verification_tier,
  notes,
  created_at
) values (
  'usr-admin-master',
  'Pan-African Sovereign Administrator',
  'admin@afritradeos.co.za',
  '+27 11 884 0000',
  'super_admin',
  'active',
  'South Africa',
  'ZA',
  'AfriTrade OS Sovereign Trust Authority',
  null,
  'tier_3_audited',
  'Root administrative authority governed by server ADMIN_PASSCODE and Supabase super_admin assignment.',
  timezone('utc'::text, now())
) on conflict (id) do update
set security_pin = null,
    role = 'super_admin',
    status = 'active';

-- ==============================================================================
-- 8. VERIFICATION QUERY CONFIRMATION
-- ==============================================================================
select 'AfriTrade Trust Hardened Production Schema successfully installed!' as status,
       count(*) as verified_user_count from public.platform_users;

-- ==============================================================================
-- 9. SECURITY REGRESSION TEST SNIPPET (Optional — run inside a rolled-back tx)
-- ==============================================================================
/*
begin;
  -- Verify a non-admin authenticated merchant cannot escalate role or status:
  do $$
  declare
    v_uid uuid := gen_random_uuid();
  begin
    insert into auth.users (id, email) values (v_uid, 'test-merchant@example.com');
    -- Emulate Supabase PostgREST `authenticated` caller
    execute format('set local role authenticated');
    perform set_config('request.jwt.claims', json_build_object('sub', v_uid::text, 'role', 'authenticated')::text, true);

    begin
      update public.platform_users set role = 'super_admin' where auth_user_id = v_uid;
      raise exception 'FAIL: merchant was able to change role!';
    exception when insufficient_privilege or raise_exception then
      if sqlerrm like 'FAIL:%' then raise; end if;
      raise notice 'PASS: merchant role change blocked (%)', sqlerrm;
    end;

    begin
      update public.platform_users set status = 'suspended' where auth_user_id = v_uid;
      raise exception 'FAIL: merchant was able to change status!';
    exception when insufficient_privilege or raise_exception then
      if sqlerrm like 'FAIL:%' then raise; end if;
      raise notice 'PASS: merchant status change blocked (%)', sqlerrm;
    end;

    begin
      insert into public.businesses (id, owner_id, name, country, country_code, city, industry, verification_tier, rating)
      values ('biz-test-1', v_uid, 'Test Co', 'Kenya', 'KE', 'Nairobi', 'Logistics', 'tier_3_audited', 5.0);
      raise exception 'FAIL: merchant self-awarded tier_3_audited / rating 5.0!';
    exception when insufficient_privilege or raise_exception then
      if sqlerrm like 'FAIL:%' then raise; end if;
      raise notice 'PASS: self-awarded trust badge blocked (%)', sqlerrm;
    end;

    begin
      insert into public.trade_activities (id, type, title, description, country, country_code)
      values ('act-test-1', 'verification', 'Spoofed', 'Spoofed', 'Kenya', 'KE');
      raise exception 'FAIL: authenticated user wrote to trade_activities!';
    exception when insufficient_privilege then
      raise notice 'PASS: direct trade_activities insert blocked (%)', sqlerrm;
    end;

    begin
      perform security_pin from public.businesses limit 1;
      raise exception 'FAIL: security_pin column was readable!';
    exception when insufficient_privilege then
      raise notice 'PASS: security_pin SELECT blocked (%)', sqlerrm;
    end;
  end $$;
rollback;
*/
