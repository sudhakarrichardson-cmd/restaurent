-- ============================================================================
-- PlotFarms-Restaurent — 0012_employees.sql
-- Phase 3 attendance, shifts and tasks.
--   * A person clocks in and out for themselves, with the server's clock.
--     A correction is made by the owner or the branch's manager, with a
--     reason, and never on their own record (the owner may correct all).
--   * No salary here: hours only.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS restaurent.attendance (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  branch_id     uuid NOT NULL,
  membership_id uuid NOT NULL,
  clock_in_at   timestamptz NOT NULL DEFAULT now(),
  clock_out_at  timestamptz,
  corrected_by  uuid,
  correction    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (clock_out_at IS NULL OR clock_out_at >= clock_in_at),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES restaurent.branch (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, membership_id) REFERENCES restaurent.membership (tenant_id, id) ON DELETE CASCADE
);
-- Nobody is at work twice.
CREATE UNIQUE INDEX IF NOT EXISTS attendance_open_uidx
  ON restaurent.attendance (membership_id) WHERE clock_out_at IS NULL;
CREATE INDEX IF NOT EXISTS attendance_day_idx
  ON restaurent.attendance (tenant_id, branch_id, clock_in_at);

CREATE TABLE IF NOT EXISTS restaurent.staff_shift (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  branch_id     uuid NOT NULL,
  membership_id uuid NOT NULL,
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz NOT NULL,
  note          text,
  cancelled_at  timestamptz,
  created_by    uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at AND ends_at <= starts_at + interval '16 hours'),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES restaurent.branch (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, membership_id) REFERENCES restaurent.membership (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS staff_shift_idx
  ON restaurent.staff_shift (tenant_id, branch_id, starts_at) WHERE cancelled_at IS NULL;

CREATE TABLE IF NOT EXISTS restaurent.staff_task (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  branch_id   uuid NOT NULL,
  title       text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 200),
  assigned_to uuid,          -- NULL = anyone in the branch
  due_at      timestamptz,
  state       text NOT NULL DEFAULT 'open' CHECK (state IN ('open','done','cancelled')),
  created_by  uuid,
  done_by     uuid,
  done_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, branch_id) REFERENCES restaurent.branch (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, assigned_to) REFERENCES restaurent.membership (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS staff_task_idx
  ON restaurent.staff_task (tenant_id, branch_id, state, created_at DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['attendance','staff_shift','staff_task'] LOOP
    EXECUTE format('ALTER TABLE restaurent.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE restaurent.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON restaurent.%I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON restaurent.%I TO restaurent_core', t);
    -- Owner and manager: the whole branch.
    EXECUTE format('DROP POLICY IF EXISTS %I ON restaurent.%I', t || '_run', t);
    EXECUTE format('CREATE POLICY %I ON restaurent.%I FOR ALL TO restaurent_core
      USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
             AND restaurent_app.role() IN (''owner'',''manager''))
      WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
             AND restaurent_app.role() IN (''owner'',''manager''))', t || '_run', t);
  END LOOP;
END $$;

-- Everyone else: their own attendance and shifts, and tasks for them or for
-- anyone.
DROP POLICY IF EXISTS attendance_own ON restaurent.attendance;
CREATE POLICY attendance_own ON restaurent.attendance FOR ALL TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
         AND restaurent_app.role() IN ('cashier','chef','delivery')
         AND membership_id = restaurent_app.actor_id())
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
         AND restaurent_app.role() IN ('cashier','chef','delivery')
         AND membership_id = restaurent_app.actor_id());
DROP POLICY IF EXISTS staff_shift_own ON restaurent.staff_shift;
CREATE POLICY staff_shift_own ON restaurent.staff_shift FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
         AND membership_id = restaurent_app.actor_id());
DROP POLICY IF EXISTS staff_task_own ON restaurent.staff_task;
CREATE POLICY staff_task_own ON restaurent.staff_task FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
         AND restaurent_app.role() IN ('cashier','chef','delivery')
         AND (assigned_to IS NULL OR assigned_to = restaurent_app.actor_id()));
DROP POLICY IF EXISTS staff_task_do ON restaurent.staff_task;
CREATE POLICY staff_task_do ON restaurent.staff_task FOR UPDATE TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
         AND restaurent_app.role() IN ('cashier','chef','delivery')
         AND (assigned_to IS NULL OR assigned_to = restaurent_app.actor_id()))
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.branch_ok(branch_id)
         AND done_by = restaurent_app.actor_id());

-- The times cannot be written freely: a person's own clock is always "now",
-- and everything else is a correction with a name and a reason.
CREATE OR REPLACE FUNCTION restaurent_app.guard_attendance() RETURNS trigger
LANGUAGE plpgsql SET search_path = restaurent, pg_temp AS $$
DECLARE v_correcting boolean;
BEGIN
  IF current_user <> 'restaurent_core' THEN RETURN NEW; END IF;
  IF NEW.membership_id = restaurent_app.actor_id() AND NEW.corrected_by IS NULL
     AND (TG_OP = 'INSERT' OR OLD.corrected_by IS NULL) THEN
    IF TG_OP = 'INSERT' THEN
      NEW.clock_in_at := now(); NEW.clock_out_at := NULL;
    ELSE
      IF OLD.clock_out_at IS NOT NULL THEN
        RAISE EXCEPTION 'STATE_CONFLICT: already clocked out' USING ERRCODE = 'P0001';
      END IF;
      NEW.clock_in_at := OLD.clock_in_at; NEW.clock_out_at := now();
    END IF;
    NEW.correction := NULL;
    RETURN NEW;
  END IF;
  -- Clocking out of a record that was corrected while still open.
  IF TG_OP = 'UPDATE' AND NEW.membership_id = restaurent_app.actor_id()
     AND OLD.clock_out_at IS NULL AND NEW.clock_in_at = OLD.clock_in_at
     AND NEW.corrected_by IS NOT DISTINCT FROM OLD.corrected_by
     AND NEW.correction IS NOT DISTINCT FROM OLD.correction THEN
    NEW.clock_out_at := now();
    RETURN NEW;
  END IF;
  v_correcting := NEW.corrected_by = restaurent_app.actor_id() AND length(btrim(coalesce(NEW.correction, ''))) > 0
    AND (restaurent_app.role() = 'owner'
         OR restaurent_app.role() = 'manager' AND NEW.membership_id <> restaurent_app.actor_id());
  IF v_correcting IS NOT TRUE THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: ask the owner to correct your own attendance' USING ERRCODE = '42501';
  END IF;
  IF NEW.clock_in_at > now() OR NEW.clock_out_at > now() THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: attendance cannot be in the future' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION restaurent_app.guard_attendance() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS attendance_guard ON restaurent.attendance;
CREATE TRIGGER attendance_guard BEFORE INSERT OR UPDATE ON restaurent.attendance
  FOR EACH ROW EXECUTE FUNCTION restaurent_app.guard_attendance();

-- Staff who are not owner or manager may only finish a task, not rewrite it.
CREATE OR REPLACE FUNCTION restaurent_app.guard_staff_task() RETURNS trigger
LANGUAGE plpgsql SET search_path = restaurent, pg_temp AS $$
BEGIN
  IF current_user = 'restaurent_core' AND restaurent_app.role() NOT IN ('owner','manager')
     AND (OLD.state <> 'open' OR NEW.state <> 'done'
          OR (NEW.title, NEW.assigned_to, NEW.due_at, NEW.branch_id, NEW.created_by, NEW.tenant_id)
             IS DISTINCT FROM (OLD.title, OLD.assigned_to, OLD.due_at, OLD.branch_id, OLD.created_by, OLD.tenant_id)) THEN
    RAISE EXCEPTION 'STATE_CONFLICT: this task can no longer be finished' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION restaurent_app.guard_staff_task() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS staff_task_guard ON restaurent.staff_task;
CREATE TRIGGER staff_task_guard BEFORE UPDATE ON restaurent.staff_task
  FOR EACH ROW EXECUTE FUNCTION restaurent_app.guard_staff_task();

COMMIT;
