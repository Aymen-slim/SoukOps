-- A missing or inaccessible row keeps all changes disabled.
create table public.admin_release (
 id boolean primary key check(id),
 phase text not null check (phase in ('preview','controls','recovery'))
);
alter table public.admin_release enable row level security;
revoke all on public.admin_release from anon,authenticated;
grant select on public.admin_release to service_role;
insert into public.admin_release values(true,'preview');
notify pgrst,'reload schema';
