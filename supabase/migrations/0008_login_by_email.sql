-- 0008: login codes by email.
-- The phone number stays the identity. The email is only where the code goes,
-- so it must be saved on the account: a code is never sent to an address that
-- does not belong to that phone number's account.
BEGIN;

ALTER TABLE restaurent.membership ADD COLUMN IF NOT EXISTS email text
  CHECK (email IS NULL OR (email = lower(email) AND length(email) <= 254
         AND email ~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$'));
ALTER TABLE restaurent.customer ADD COLUMN IF NOT EXISTS email text
  CHECK (email IS NULL OR (email = lower(email) AND length(email) <= 254
         AND email ~ '^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$'));
-- Where this code was sent; null for phone senders and local test codes.
ALTER TABLE restaurent.otp_challenge ADD COLUMN IF NOT EXISTS email text;
CREATE INDEX IF NOT EXISTS otp_challenge_email_idx
  ON restaurent.otp_challenge (email, created_at DESC) WHERE email IS NOT NULL;

-- Is there an account for the claimed phone, and which email does it have?
-- Staff first, as at login. Blocked customers count as an account.
CREATE OR REPLACE FUNCTION restaurent_app.login_account()
RETURNS TABLE (has_account boolean, email text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE
  v_phone text := restaurent_app.claim_text('app.phone_e164');
BEGIN
  IF restaurent_app.role() IS DISTINCT FROM 'preauth' OR restaurent_app.tenant_id() IS NULL OR v_phone IS NULL THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: preauth tenant+phone claims required'
      USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT true, m.email FROM restaurent.membership m
    WHERE m.tenant_id = restaurent_app.tenant_id() AND m.phone_e164 = v_phone AND m.status = 'active';
  IF FOUND THEN RETURN; END IF;
  RETURN QUERY SELECT true, c.email FROM restaurent.customer c
    WHERE c.tenant_id = restaurent_app.tenant_id() AND c.phone_e164 = v_phone
      AND c.status <> 'anonymised';
  IF NOT FOUND THEN RETURN QUERY SELECT false, NULL::text; END IF;
END $$;

-- Codes sent to one address across all phones and restaurants, so nobody can
-- flood a mailbox by changing the phone number.
CREATE OR REPLACE FUNCTION restaurent_app.recent_codes_to_email(p_email text, p_minutes integer)
RETURNS integer
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
BEGIN
  IF restaurent_app.role() IS DISTINCT FROM 'preauth' THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: preauth role required' USING ERRCODE = '42501';
  END IF;
  RETURN (SELECT count(*) FROM restaurent.otp_challenge o
           WHERE o.email = p_email
             AND o.created_at > now() - make_interval(mins => p_minutes));
END $$;

GRANT SELECT ON restaurent.otp_challenge TO restaurent_definer;
DROP POLICY IF EXISTS otp_challenge_definer_select ON restaurent.otp_challenge;
CREATE POLICY otp_challenge_definer_select ON restaurent.otp_challenge
  FOR SELECT TO restaurent_definer USING (true);

ALTER FUNCTION restaurent_app.login_account() OWNER TO restaurent_definer;
ALTER FUNCTION restaurent_app.recent_codes_to_email(text, integer) OWNER TO restaurent_definer;
REVOKE ALL ON FUNCTION restaurent_app.login_account(), restaurent_app.recent_codes_to_email(text, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION restaurent_app.login_account(), restaurent_app.recent_codes_to_email(text, integer)
  TO restaurent_core;

COMMIT;
