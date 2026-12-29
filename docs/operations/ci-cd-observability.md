# CI/CD + observability — Phase 0 skeleton

Design refs: §18.9 step 8, §8.9 (Supabase), §13.6 (data policy),
§6.3 (testing). Status: **plan + CI skeleton only**. Nothing is deployed,
no hosting/Supabase project exists yet, no secrets are stored anywhere.

## Environments / topology

| Env | Purpose | Supabase | Services | Deploy trigger (once enabled) |
|---|---|---|---|---|
| local | Dev machine | Supabase CLI local stack or dev project | node/flutter run | manual |
| dev | Integration, spikes | Hosted project, ap-south-1 | TS services on chosen host | manual from branch |
| stage | Pre-prod, RLS/isolation suite, pilot rehearsal | Hosted project, ap-south-1 | Same images as prod | merge to main |
| prod | Real tenants | Hosted project, ap-south-1, PITR tier | Tagged release | manual approval on tag |

Rules: separate Supabase project per environment; fictional seed data only
outside prod; Core connects as restricted `core_app` with per-transaction
`SET LOCAL` claims under forced RLS; **no direct table grants** to
`anon`/`authenticated` and no DB credential in app/web/agent/gateway;
`service_role` key only in named background jobs (security ADR §3), never
in request handling. Hosting provider for
TS services is chosen at Phase 0 exit (stateless containers/VM near
ap-south-1); this doc does not sign up for anything.

## CI pipeline (.github/workflows/ci.yml)

Jobs on push-to-main / PR: `lint`, `typecheck`, `unit`, `contract`, `rls`,
`secret-scan`. Phase 0 honesty notes:

- `lint`/`typecheck` currently run zero-dependency stand-ins
  (`scripts/check.mjs`: JS syntax, JSON/YAML sanity, secret tripwire).
  At Phase 0 exit they become ESLint + `tsc --noEmit` (strict) after
  `npm ci` with the pinned lockfile. Job names do not change.
- `unit` runs root `npm test`, which includes the smoke tests **and**
  the contract pack suite. `contract` additionally runs
  `node --test packages/contracts/*.test.mjs` on its own so contract
  failures are unambiguous in the job list.
- `rls` runs the real isolation suite against a disposable
  `postgres:16` **service container** in CI: it applies
  `supabase/migrations/0001_phase0_core.sql` and runs
  `supabase/tests/rls_isolation_test.sql` via
  `supabase/tests/run_rls_tests.sh` with a local-only `DATABASE_URL`
  (cross-tenant denial as anon/customer/staff/owner, margin-scope
  denial, chef/delivery transition functions). **Unrun until the repo
  is pushed to GitHub** — the YAML is written, no CI run has happened.
- `secret-scan` is a real grep-based scan that **fails the job** on
  live-key shapes (private-key blocks, GitHub/AWS/live API key patterns,
  JWT-shaped service keys) anywhere in the tree except the two files
  that define the patterns (`scripts/check.mjs`, the workflow itself);
  the check.mjs tripwire also runs in `lint`. Gitleaks can replace/
  augment it later if licensing allows. A leaked secret = rotate first,
  then purge history — never just delete the line.
- Android: `flutter analyze` + `flutter test` job is added when the
  Flutter project is generated on an SDK machine (SDK absent on build VM).
- Error/boundary cases are part of the test run (§6.3), not an extra:
  slot race (`SLOT_FULL`), duplicate-order idempotency, staff token calling
  cost tools refused, stale-price quote rejection join the suite in the
  slice.

## CD / release

- **Deploy job is disabled**: manual `workflow_dispatch` only, no-op body.
  Enabling requires hosting choice + environments + owner approval.
- Intended flow once enabled: merge to main -> build/test -> deploy stage
  -> smoke `/health` + RLS suite -> tag -> manual approval -> prod ->
  smoke + watch error rate. Rollback = redeploy previous tag; DB rollback
  is forward-fix migration (never edit an applied migration).
- Android release: Play Store internal track first, then staged rollout.
  **Package-id gate (D1):** the application/package id is chosen **once**
  and cannot change after first store submission, so no Play listing,
  signing-key enrolment, or store submission may use a placeholder
  package id — final name/branding (D1) must be approved first, and any
  spike build generated before then is debug/sideload only with a
  throwaway id that must be replaced before release. Signing keys live
  in the store/secret manager, never in repo. Store review lead time sits
  outside dev-weeks (§18.10) — start early.
- Web release: static build to host/CDN with tenant-slug routing; cache
  HTML short, assets hashed/long.

## Migration runner notes

- Migrations are plain SQL files in the repo (`supabase/migrations/`),
  one logical change per file, forward-only.
- Apply order: local -> dev -> stage -> prod, same files, via Supabase CLI
  (`supabase db push`) in CI with environment-scoped credentials from the
  secret store. Destructive SQL (drop/alter/delete) needs human approval
  before it runs anywhere (§8.9 Supabase-MCP rule applies equally here).
- Every tenant table: `tenant_id` (+ `branch_id`), RLS enabled + forced,
  grants before policies; backend is the only writer. New table without
  RLS test = CI failure once the rls job is live.
- Seed/config: fictional restaurant seed for dev/stage; tenant provisioning
  is an admin script/manual step in the slice (no wizard yet).

## Structured logging

- JSON lines to stdout from every service from day 1 (hello servers already
  do): `ts, level, service, msg` + `request_id, tenant_id, branch_id,
  actor_role, tool, result, latency_ms` on MCP calls.
- Never log: secrets/tokens, activation/invite codes, OTPs, full customer
  phone/address in info logs, bought price/margin outside owner-admin
  audit records. Audit log (DB, §10A.0) is separate from app logs:
  actor, role, tenant/branch, Skill + version, tools, result.
- Log shipping/retention provider chosen with hosting; keep 30d hot
  minimum for stage/prod app logs [Assumption — confirm with D11 policy].

## Error tracking / alerting plan

- Error tracker (Sentry-class) DSN via env (`ERROR_TRACKING_DSN`), wired
  at Phase 0 exit when dependencies pin; unhandled exceptions + MCP tool
  error-rate + webhook failure-rate are the first signals.
- Health: `GET /health` per service (exists in scaffold); uptime check on
  stage/prod; alert owner channel on prod health failure, payment/webhook
  error spike (later phases), slot/order error-rate spike.
- Agent quality: tool-call audit + handover rate + "invented fact"
  eval failures tracked per Skill version (Phase 2); guardrails are never
  tier-gated and cannot be switched off.

## Backups / PITR / data policy

- Hosted Supabase PITR tier for prod (D16/D11): objectives RPO <= 1h,
  RTO <= 4h (§18.8 D11 recommendation); confirm tier cost vs subscription
  economics before publishing prices.
- Restore drill before pilot and quarterly: restore to a scratch project,
  run RLS suite + order-history spot checks, record duration. A backup
  never restored is a hope, not a backup.
- Regular `pg_dump`/export keeps hosted<->self-hosted exit real (§8.9).
- Tenant data: 90-day post-termination export window (recommendation,
  D11), hot 12 months, archive/anonymisation jobs per §13.6; bulk export
  owner-only, never agent-executed alone.

## What is NOT done in Phase 0 scaffold

No push, no deploy, no hosting/Supabase signup, no real secrets, no
error-tracker account, no store submission. Each needs its own owner
go-ahead. The contract/RLS/secret-scan CI jobs are real commands in YAML
but **have never run** — first proof is the first GitHub push; until then
nobody should claim CI green.
