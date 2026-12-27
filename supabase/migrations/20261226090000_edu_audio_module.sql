-- Educational audio module (feature/educational-audio). Additive only: no existing table is changed.
-- Not applied to any project. Review before applying.

create table if not exists public.edu_audio_rates (
  model_key text primary key,
  eur_per_million_chars numeric not null check (eur_per_million_chars > 0),
  source text not null,          -- URL of the provider price page
  checked_on date not null,
  checked_by text not null
);

create table if not exists public.edu_audio_rights (
  id uuid primary key default gen_random_uuid(),
  provider text not null check (provider in ('openai','elevenlabs')),
  plan text not null,
  commercial_use_confirmed boolean not null default false,
  terms_url text not null,
  terms_checked_on date not null,
  checked_by text not null,
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index if not exists edu_audio_rights_one_active on public.edu_audio_rights(provider) where active;

create table if not exists public.edu_audio_budgets (
  id uuid primary key default gen_random_uuid(),
  approved_by text not null check (length(trim(approved_by)) > 0),
  limit_eur numeric not null check (limit_eur > 0),
  spent_eur numeric not null default 0 check (spent_eur >= 0),
  purpose text not null,
  created_at timestamptz not null default now(),
  constraint edu_audio_budget_hard_limit check (spent_eur <= limit_eur)
);

create table if not exists public.edu_audio_spend_ledger (
  id bigserial primary key,
  budget_id uuid not null references public.edu_audio_budgets(id),
  amount_eur numeric not null check (amount_eur >= 0),
  note text not null,
  created_at timestamptz not null default now()
);

create table if not exists public.edu_audio_tracks (
  book_id text not null check (book_id ~ '^[A-Za-z0-9-]+$'),
  track_id text not null check (track_id ~ '^C?[0-9]+\.[0-9]{2}[a-z]?$'),
  speed text not null check (speed in ('normal','slow')),
  version int not null check (version >= 1),
  text_sha256 text not null check (text_sha256 ~ '^[0-9a-f]{64}$'),
  audio_sha256 text check (audio_sha256 ~ '^[0-9a-f]{64}$'),
  state text not null check (state in ('draft','generated','in_review','approved','rejected','retired')),
  storage_path text,
  model_key text not null,
  disclosure text not null,
  rights_id uuid references public.edu_audio_rights(id),
  reviewer text,
  reviewed_at timestamptz,
  note text,
  created_by uuid,
  created_at timestamptz not null default now(),
  primary key (book_id, track_id, speed, version),
  constraint edu_audio_approved_needs_reviewer check (state <> 'approved' or (reviewer is not null and audio_sha256 is not null)),
  constraint edu_audio_rejected_needs_reason check (state <> 'rejected' or note is not null)
);

create table if not exists public.edu_audio_reviews (
  id bigserial primary key,
  book_id text not null, track_id text not null, speed text not null, version int not null,
  from_state text not null, to_state text not null, reviewer text not null, note text,
  created_at timestamptz not null default now(),
  foreign key (book_id, track_id, speed, version) references public.edu_audio_tracks(book_id, track_id, speed, version)
);

-- Atomic spend: fails if the hard limit would be exceeded.
create or replace function public.edu_audio_record_spend(_budget_id uuid, _amount_eur numeric, _note text)
returns void language plpgsql security definer set search_path = public as $$
begin
  update public.edu_audio_budgets set spent_eur = spent_eur + _amount_eur
   where id = _budget_id and spent_eur + _amount_eur <= limit_eur;
  if not found then raise exception 'edu_audio: budget % missing or limit exceeded', _budget_id; end if;
  insert into public.edu_audio_spend_ledger(budget_id, amount_eur, note) values (_budget_id, _amount_eur, _note);
end $$;
revoke all on function public.edu_audio_record_spend(uuid, numeric, text) from public, anon, authenticated;

alter table public.edu_audio_rates enable row level security;
alter table public.edu_audio_rights enable row level security;
alter table public.edu_audio_budgets enable row level security;
alter table public.edu_audio_spend_ledger enable row level security;
alter table public.edu_audio_tracks enable row level security;
alter table public.edu_audio_reviews enable row level security;
-- Admin read access; writes only through the service role (edge function).
create policy edu_audio_tracks_admin_read on public.edu_audio_tracks for select to authenticated using (public.has_role(auth.uid(), 'admin'));
create policy edu_audio_reviews_admin_read on public.edu_audio_reviews for select to authenticated using (public.has_role(auth.uid(), 'admin'));
create policy edu_audio_budgets_admin_read on public.edu_audio_budgets for select to authenticated using (public.has_role(auth.uid(), 'admin'));

-- Private bucket for approved and candidate audio; public access only through signed URLs.
insert into storage.buckets (id, name, public) values ('edu-audio', 'edu-audio', false) on conflict (id) do nothing;
