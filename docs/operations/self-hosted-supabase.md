# Self-hosted Supabase: Dev and production

Decided by the owner on 2026-12-30, replacing D16 (hosted Supabase): the
restaurant app uses the self-hosted Supabase that already runs on two VPS
servers, **Dev** and **production**, and shares it with other apps. It keeps
to its own schemas. **Nothing here has been run on either server yet.**

First everything runs on the owner's PC: [Windows guide](../local-setup-windows.md).
Start here only when its checklist passes and the owner says so.

## What the app uses

Only Supabase's Postgres. It does not use Supabase Auth, Storage, Realtime,
the REST API or any API key, so it changes none of their settings.

| | Restaurant | Other apps |
|---|---|---|
| Tables, views | schema `restaurent` | untouched |
| Functions | schema `restaurent_app` | untouched |
| Database logins | `restaurent_core` (Core), `restaurent_definer` (cannot log in) | untouched |
| Logins and codes | made by Core, sent with its own mail settings | their Supabase Auth and its mail sender are untouched |

`tests/self-hosted-supabase.test.mjs` proves this on Supabase's own Postgres
image: with another app's `customer` and `orders` tables beside ours, every
table, function, permission, default permission, extension and role outside our
schemas is the same before and after. `anon`, `authenticated` and
`service_role` are refused by our schemas, and `restaurent_core` is refused by
the other app's tables.

What sharing still means:

- Anyone with the `postgres` or `supabase_admin` password can read every
  app, the restaurant included. Keep it out of all app settings.
- The apps share memory, disk and up to 100 connections (the default).
  Core uses at most 10 and its login is capped at 25.
- A Supabase or Postgres update, restart or crash affects all of them.
- Functions the other apps leave open to everyone (Postgres's default for new
  functions in `public`) can also be called with the `restaurent_core` login.
- **Never add `restaurent` or `restaurent_app` to `PGRST_DB_SCHEMAS`** (the
  exposed schemas).

If this becomes a problem, the schemas can move to a second Supabase or a
plain Postgres with the backup and restore steps below.

## Server size

Supabase asks for at least 4 GB memory, 2 CPU cores and 40 GB SSD, and
recommends 8 GB, 4 cores and 80 GB
([source](https://supabase.com/docs/guides/self-hosting/docker)). Core used
about 60 MB when idle in a test; allow 1 GB free for Core and the web shop.
Check what is free: `free -h`, `df -h`.

## Before you start (each server)

1. Take a full backup of the existing Supabase, and copy it off the server.
2. Postgres 15 and 17 are both tested. See yours:
   `docker exec supabase-db postgres --version`.
3. Find the database container (usually `supabase-db`, reachable as `db`) and
   its network: `docker ps`, `docker network ls`. If the network is not
   `supabase_default`, add `SUPABASE_NETWORK=<name>` before each
   `docker compose` command below.

## Set up: Dev first, then production

Each server has its own database, passwords and files. Never copy `.env`,
`.env.setup` or real customer data from one to the other.

1. Get the code and its packages:

   ```
   git clone https://github.com/sudhakarrichardson-cmd/restaurent
   cd restaurent
   docker run --rm -v "$PWD":/srv -w /srv node:22-slim npm ci --omit=dev
   ```

2. Create `.env.setup`, used only to change the database:

   ```
   MIGRATION_DATABASE_URL=postgres://postgres:<POSTGRES_PASSWORD>@db:5432/postgres
   CORE_APP_DB_PASSWORD=
   ```

   `<POSTGRES_PASSWORD>` is in Supabase's own `.env`. Make
   `CORE_APP_DB_PASSWORD` with `openssl rand -hex 24`. This connects straight
   to the database, not through the Supavisor pooler, and opens no port.

3. Create `.env`, used by Core:

   ```
   NODE_ENV=production
   CORE_APP_DATABASE_URL=postgres://restaurent_core:<CORE_APP_DB_PASSWORD>@db:5432/postgres
   CORE_TOKEN_SECRET=
   ACTIVATION_CODE_PEPPER=
   CORE_CORS_ORIGINS=https://<web shop address>
   CORE_TRUSTED_PROXIES=1
   LOGIN_CODE_SENDER=email
   SMTP_HOST=smtp.zeptomail.com
   SMTP_PORT=465
   SMTP_USER=emailapikey
   SMTP_PASSWORD=
   EMAIL_FROM=
   ```

   Make the two secrets with `openssl rand -hex 32`, different ones on each
   server. Keep a copy of `ACTIVATION_CODE_PEPPER` in your password manager:
   without it, unused activation codes stop working after a restore. Never
   set `ALLOW_DEV_AUTH` on production.

4. `chmod 600 .env .env.setup`

5. Create the schemas, then start:

   ```
   docker compose -f deploy/docker-compose.yml run --rm setup
   docker compose -f deploy/docker-compose.yml up -d core web
   curl http://127.0.0.1:8787/health
   ```

   Setup stops without changing anything if one of our names is already used
   on that server.

6. Point your HTTPS proxy at `127.0.0.1:8080` (web shop) and
   `127.0.0.1:8787` (Core). Both ports are closed to the internet. If the web
   shop and Core pass through more than one proxy, set
   `CORE_TRUSTED_PROXIES` to that number.

7. **Dev only**, demo restaurant with sample menu and staff:

   ```
   docker compose -f deploy/docker-compose.yml run --rm \
     -e ALLOW_DEV_AUTH=1 -e DEMO_LOGIN_EMAIL=<your address> \
     -e "$(grep ^ACTIVATION_CODE_PEPPER= .env)" \
     setup sh -c 'DATABASE_URL="$MIGRATION_DATABASE_URL" node scripts/seed-demo.mjs'
   ```

   Creating a real restaurant on production has no command yet. It is still
   to be built, before the pilot.

## Changes: Dev first, then production

1. Dev: `git pull`, `npm ci` as in step 1, then step 5. Try ordering, accepting,
   printing and login.
2. Production: back up our schemas (below), then the same commands with the
   same version of the code.

New migrations are applied once, in order. There is no automatic way back: fix
forward with a new migration, or restore the backup.

## Backups

They are your job on a self-hosted Supabase. Only our schemas:

```
docker exec supabase-db pg_dump -U postgres -d postgres -Fc \
  -n restaurent -n restaurent_app > restaurent-$(date +%F-%H%M).dump
```

- Production: at least daily, and before every change; hourly once real
  orders come in. A dump loses whatever came after it.
- Copy each dump to another machine or storage, encrypted. It has customer
  names, phones and addresses. Keep 30 days.
- Also keep `.env` and `.env.setup` in your password manager.
- Dumps of our schemas do not cover the other apps. Keep a full backup too.

### Restore

`supabase_admin` is needed; `postgres` may not hand our functions back to
their owner. This **replaces all current restaurant data** and leaves the other
apps alone:

```
docker compose -f deploy/docker-compose.yml stop core
docker exec supabase-db psql -U postgres -d postgres \
  -c 'DROP SCHEMA restaurent, restaurent_app CASCADE'
docker exec -i supabase-db pg_restore -U supabase_admin -d postgres \
  --exit-on-error --single-transaction < <file>.dump
docker compose -f deploy/docker-compose.yml run --rm setup
docker compose -f deploy/docker-compose.yml start core
```

On a new server, run setup first: it creates the two database logins, which
are not in the dump. Practise on Dev, with demo data, before the pilot and
every three months. Tested so far with demo data on test containers: the same
server and a new one.

## Updates

- Supabase publishes about one stable release a month. Read its
  [update guide](https://supabase.com/docs/guides/self-hosting/updating),
  take a full backup, update Dev, test **every** app there, then production.
  Its `update.sh` backs up settings only, not data.
- Postgres 15 to 17 is a separate step with
  [its own guide](https://supabase.com/docs/guides/self-hosting/postgres-upgrade-17).
- Update the server itself too (`apt upgrade` or automatic security updates).

## Security checklist (each server)

- [ ] Only 22, 80 and 443 answer from outside. Docker's published ports
      can bypass `ufw`, so check from another computer, above all 5432, 6543
      and 8000. If they answer, publish them on `127.0.0.1` only or block them
      in the VPS provider's firewall.
- [ ] SSH with keys only, no password login.
- [ ] Every default value in Supabase's `.env` was changed: `POSTGRES_PASSWORD`,
      `JWT_SECRET`, the API keys, `DASHBOARD_PASSWORD`.
- [ ] Studio is reachable only over HTTPS with a strong password, or only
      through an SSH tunnel.
- [ ] Different passwords and secrets on Dev and production; no real customer
      data on Dev.
- [ ] `PGRST_DB_SCHEMAS` does not list our schemas.
- [ ] An alert when `/health` stops answering or the disk is above 80%.
