// Run against an ephemeral Postgres engine. No production connection or credentials.
import { readFile } from "node:fs/promises";
import { strict as assert } from "node:assert";
import { pathToFileURL } from "node:url";
const { PGlite } = await import(process.argv[2] ? pathToFileURL(process.argv[2]).href : "@electric-sql/pglite");
const db = new PGlite();
const migration = await readFile("supabase/migrations/0017_admin_console.sql", "utf8");
const one = async (sql) => (await db.query(sql)).rows[0];
await db.exec(`create role anon;create role authenticated;create role service_role;create schema auth;
create table auth.users(id uuid primary key);
create table merchants(id uuid primary key,name text,owner_user_id uuid references auth.users on delete set null,is_admin bool default false,is_sandbox bool default false,account_status text default 'active',ai_suspended bool default true,suspended_at timestamptz,suspended_reason text);
create table orders(id uuid primary key,merchant_id uuid references merchants on delete cascade);
create table courier_jobs(order_id uuid references orders on delete cascade,status text);
create table conversations(merchant_id uuid references merchants on delete cascade,updated_at timestamptz);
create table admin_audit_logs(admin_user_id uuid,admin_email text,action text check(action<>'invalid'),target_merchant_id uuid,target_user_id uuid,target_name text,reason text,created_at timestamptz default now());`);
await db.exec(migration);
const { m, u, a } = await one("select gen_random_uuid() m,gen_random_uuid() u,gen_random_uuid() a");
await db.exec(
  `insert into auth.users values ('${u}'),('${a}');insert into merchants(id,owner_user_id) values ('${m}','${u}');insert into orders values ('${a}','${m}');insert into courier_jobs values ('${a}','queued')`,
);
const change = (op, v, actor = a) => db.query(`select admin_change($1,$2,'test',$3,$4,null)`, [m, actor, op, v]);
await assert.rejects(change("suspend_account", 0, u));
await db.exec("update merchants set is_admin=true");
await assert.rejects(change("recycle", 0));
await db.exec("update merchants set is_admin=false");
await assert.rejects(db.exec("delete from merchants"));
await change("suspend_account", 0);
await change("reactivate_account", 1);
assert.equal((await one("select * from merchants")).ai_suspended, true);
await change("recycle", 2);
await assert.rejects(change("reactivate_account", 3));
assert.equal((await one("select * from courier_jobs")).status, "held");
await db.exec("update admin_recycle set expires_at=now()+interval '1 day'");
assert.equal(await one("select * from admin_expire(false)"), undefined);
await change("restore", 3);
assert.equal((await one("select * from merchants")).account_status, "active");
assert.equal(await one("select * from admin_expire(false)"), undefined);
await assert.rejects(change("recycle", 3));
await change("recycle", 4);
await db.exec("update admin_recycle set expires_at=now()");
await assert.rejects(change("restore", 5));
assert.equal((await one("select * from admin_expire()")).outcome, "due");
await db.exec(
  "create table fail_login as select id from auth.users;alter table fail_login add foreign key(id) references auth.users;",
);
assert.equal((await one("select * from admin_expire(false)")).outcome, "failed");
await db.exec(
  "drop table fail_login;create table fail_workspace as select id from merchants;alter table fail_workspace add foreign key(id) references merchants",
);
assert.equal((await one("select * from admin_expire(false)")).outcome, "failed");
assert.equal((await one("select count(*) n from auth.users")).n, 2);
await db.exec("drop table fail_workspace");
assert.equal((await one("select * from admin_expire(false)")).outcome, "removed");
assert.equal(await one("select * from admin_expire(false)"), undefined);
assert.equal(await one("select * from merchants"), undefined);
assert.equal((await one("select count(*) n from auth.users")).n, 1);
await db.close();
console.log("Recovery, expiry, stale requests, isolation, rollback and retry passed");
