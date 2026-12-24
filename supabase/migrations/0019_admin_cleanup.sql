-- Enable only after verifying the preview and staging tests.
update public.admin_release set phase='recovery' where id;
create extension if not exists pg_cron;
select cron.schedule('wassalha-expire-workspaces','7 * * * *', $$select * from public.admin_expire(false)$$);
