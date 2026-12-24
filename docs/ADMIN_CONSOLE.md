# Wassalha platform administration

Sign in normally and open [/admin](https://souk-ops.vercel.app/admin). Access requires a live Supabase user with an active administrator workspace or an email in the server-side `ADMIN_EMAILS` list. Demo workspaces are excluded.

## Using the console

1. Search Accounts and combine filters. Dates and estimated spend use Tunisia days. Save a named view to rerun the same criteria later. The default list excludes recycled workspaces.
2. Select a row for details, or use View full profile for usage, diagnostics, business activity, connections and recent history. Conversation contents and raw errors stay out of the console.
3. Select individual rows or a page to review changes. Protected and stale accounts are skipped. Exported CSV includes owner emails. Keep downloads private.
4. Pause routine AI or suspend access. These are independent settings. A clinic can still route emergencies through its existing connected channel.
5. Move one account to the bin after checking orders and appointments. Confirm with the exact email or displayed workspace name. Restore within 720 hours to recover its previous access and AI setting. A previously suspended account needs separate reactivation. The owner reviews missed work in their own workspace. Review shows up to 1,000 records per category. Check linked calendars and courier portals for external changes before taking action.
6. Use AI usage to inspect estimates by provider, task, model and contributing workspace. Demo and unattributed estimates are included. Internal events and replay runs are excluded. A flat estimate may be used for missing usage, and unknown models can use a default rate. The conversion setting is `USD_TO_TND_RATE`.
7. Choose the exact invoice dates, then use Record or sync charges. Enter the provider's total in USD or TND. Re-entering it corrects that period. A matching invoice takes precedence over a provider report. Other periods stay in All recorded periods. A partial set of charges is labeled by provider count. Do not add overlapping periods together.

## Optional billing connections

Use server-only secrets for a billing account dedicated to Wassalha. A shared organization can include charges from other apps. Sync is manual for the selected provider and period, up to 31 days per request. Confirm provider reporting boundaries, currency and late charges against an invoice before relying on differences.

| Source | Configuration |
| --- | --- |
| OpenAI | `OPENAI_ADMIN_KEY`, optional project restriction `OPENAI_BILLING_PROJECT` |
| Anthropic | `ANTHROPIC_ADMIN_KEY` with cost report access |
| Google Gemini | `GOOGLE_BILLING_TOKEN` and `GEMINI_BILLING_VIEW` in project.dataset.view form. Supply a scoped BigQuery view with usage_date (DATE) and cost_usd. Refresh expired credentials. |
| fal | `FAL_BILLING_KEY` with usage access |
| Baseten | `BASETEN_BILLING_KEY` with billing access. Only a numeric total_cost response is supported. |
| Other providers or unavailable reports | Enter a matching invoice manually. |

A regular inference key does not establish billing access. Provider totals are platform-wide. Workspaces display estimates. Password reset emails initiated by an administrator require the server's Resend configuration. Owners can also use [/forgot-password](https://souk-ops.vercel.app/forgot-password).

## Release and recovery

- Apply migrations 0017 and 0018 for server-only tables and the read-only preview. Deploy the app and separately managed courier workers. Verify authentication, then change the single admin_release row to controls for reversible operations. Test with dedicated accounts.
- Review `select * from public.admin_expire(true)` before enabling 0019. This final migration enables recycling and schedules hourly expiry at minute 7. Cleanup rechecks expiry and deletes the login and workspace in a single transaction. Failures roll both steps back and are retried. Check the recycle bin and the audit log for failures. Database deletion does not erase separate storage objects, audit history, backups or external provider data.
- Set `ADMIN_READ_ONLY=1` to stop console changes. To pause scheduled expiry separately, disable the `wassalha-expire-workspaces` job in Supabase Cron. Pausing the schedule leaves the original deadlines in place. Review overdue items before restarting. Permanent deletion cannot be undone by rolling back the app.
- Run `npm test` and `npm run build`. For the isolated recovery test install `@electric-sql/pglite` in a scratch directory and run `node scripts/test-admin-recovery.mjs <path-to-pglite/dist/index.js>`. The script uses a disposable in-memory database.
