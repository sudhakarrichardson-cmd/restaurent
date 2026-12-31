# CI/CD + observability — plan

Design refs: §18.9 step 8, §8.9 (Supabase), §13.6 (data policy),
§6.3 (testing). Status: **CI runs; deployment is a plan only**. Nothing is deployed,
nothing is installed on the servers yet, no secrets are stored anywhere.

## Environments / topology

| Env | Purpose | Supabase | Services | Deploy trigger (once enabled) |
|---|---|---|---|---|
| local | Dev machine | Supabase CLI local stack or dev project | node/flutter run | manual |
| dev | Integration, spikes | Self-hosted, Dev VPS | TS services on chosen host | manual from branch |
| stage | Pre-prod, RLS/isolation suite, pilot rehearsal | None yet: Dev VPS is used first | Same images as prod | merge to main |
| prod | Real tenants | Self-hosted, production VPS | Tagged release | manual approval on tag |

Rules: separate server, database and secrets per environment; fictional seed data only
outside prod; Core connects as restricted `restaurent_core` with per-transaction
`SET LOCAL` claims under forced RLS; **no direct table grants** to
`anon`/`authenticated` and no DB credential in app/web/agent/gateway;
`service_role` key only in named background jobs (security ADR §3), never
in request handling. Hosting provider for
TS services is chosen at Phase 0 exit (stateless containers/VM near
ap-south-1); this doc does not sign up for anything.

## CI pipeline (.github/workflows/ci.yml)

On every pull request and push to main:

- `node`: lint, typecheck, `npm test` (unit, contract, web), RLS on PGlite.
- `postgres`: all migrations as a non-superuser owner, then Core as
  `restaurent_core` with concurrent accepts, on a `postgres:16` service.
- `supabase`: our schemas beside another app's on Supabase's Postgres image.
- `android`: analyze, unit tests, the Phase 1 demo through the app's screens
  against a real Core, and a debug APK kept 14 days as an artifact.
- `secrets`: fails on live-looking keys.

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

- Self-hosted: dumps are the owner's job, see `self-hosted-supabase.md`. The
  RPO <= 1h objective (D11) needs hourly dumps; there is no PITR yet.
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
