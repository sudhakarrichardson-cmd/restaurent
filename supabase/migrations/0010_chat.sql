-- ============================================================================
-- PlotFarms-Restaurent — 0010_chat.sql
-- Phase 2 chat (docs/chat-and-agents.md): which restaurant a chat belongs to,
-- conversations and messages (also the send queue), human handover, feedback,
-- and the propose -> confirm record behind every change made from a chat.
--
-- Claim role 'channel' = the chat gateway after Core checked its signature.
-- It reaches chat tables only: no orders, no menu, no customers, no costs.
-- Business tools always run as the person in the chat (customer or staff).
-- ============================================================================
BEGIN;

-- Sticky restaurant choice on a shared number or bot. Crosses restaurants, so
-- restaurent_core has no grant; only the functions below touch it.
CREATE TABLE IF NOT EXISTS restaurent.chat_binding (
  channel     text NOT NULL CHECK (channel IN ('whatsapp','telegram')),
  endpoint    text NOT NULL,
  external_id text NOT NULL,
  tenant_id   uuid REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  -- Only a number the provider vouched for (WhatsApp sender, Telegram
  -- contact share), never one typed into the chat.
  phone_e164  text CHECK (phone_e164 IS NULL OR phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (channel, endpoint, external_id)
);

CREATE TABLE IF NOT EXISTS restaurent.conversation (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  channel         text NOT NULL CHECK (channel IN ('whatsapp','telegram')),
  endpoint        text NOT NULL,
  external_id     text NOT NULL,
  display_name    text,
  role            text NOT NULL DEFAULT 'guest'
                  CHECK (role IN ('guest','customer','owner','manager','cashier','chef','delivery')),
  customer_id     uuid,
  membership_id   uuid,
  mode            text NOT NULL DEFAULT 'agent' CHECK (mode IN ('agent','human')),
  handover_reason text,
  handover_at     timestamptz,
  language        text NOT NULL DEFAULT 'te' CHECK (language IN ('te','en')),
  -- Unfinished cart and question being asked. Never prices or costs.
  state           jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_inbound_at timestamptz,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, channel, endpoint, external_id),
  UNIQUE (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS conversation_recent_idx
  ON restaurent.conversation (tenant_id, mode, updated_at DESC);
CREATE INDEX IF NOT EXISTS conversation_customer_idx
  ON restaurent.conversation (tenant_id, customer_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS restaurent.chat_message (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq             bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id       uuid NOT NULL,
  conversation_id uuid NOT NULL,
  direction       text NOT NULL CHECK (direction IN ('in','out')),
  author          text NOT NULL CHECK (author IN ('person','agent','staff','system')),
  author_id       uuid,
  kind            text NOT NULL DEFAULT 'text' CHECK (kind IN ('text','voice')),
  body            text,
  button_id       text,
  -- System messages are stored as template + params and worded when sent.
  template        text,
  params          jsonb,
  buttons         jsonb,
  provider_id     text,
  delivery        text CHECK (delivery IN ('queued','sending','sent','failed')),
  attempts        integer NOT NULL DEFAULT 0,
  retry_at        timestamptz NOT NULL DEFAULT now(),
  error           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, conversation_id)
    REFERENCES restaurent.conversation (tenant_id, id) ON DELETE CASCADE,
  CHECK ((direction = 'out') = (delivery IS NOT NULL))
);
-- A provider may deliver the same message twice; the second one is refused.
CREATE UNIQUE INDEX IF NOT EXISTS chat_message_inbound_uidx
  ON restaurent.chat_message (conversation_id, provider_id) WHERE direction = 'in';
CREATE INDEX IF NOT EXISTS chat_message_thread_idx
  ON restaurent.chat_message (conversation_id, seq);
CREATE INDEX IF NOT EXISTS chat_message_queue_idx
  ON restaurent.chat_message (retry_at, seq) WHERE delivery IN ('queued','sending');

-- Security ADR section 10. The payload stays here, so what runs is exactly
-- what was shown. Bound to the person, the conversation and a later message.
CREATE TABLE IF NOT EXISTS restaurent.agent_confirmation (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL,
  conversation_id     uuid NOT NULL,
  actor_id            uuid NOT NULL,
  actor_role          text NOT NULL,
  tool                text NOT NULL,
  payload             jsonb NOT NULL,
  summary             jsonb NOT NULL,
  proposed_message_id uuid NOT NULL,
  status              text NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending','confirmed','declined','replaced')),
  decided_message_id  uuid,
  decided_at          timestamptz,
  expires_at          timestamptz NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, conversation_id)
    REFERENCES restaurent.conversation (tenant_id, id) ON DELETE CASCADE,
  CHECK (status NOT IN ('confirmed') OR decided_message_id <> proposed_message_id)
);
CREATE INDEX IF NOT EXISTS agent_confirmation_open_idx
  ON restaurent.agent_confirmation (conversation_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS restaurent.customer_feedback (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES restaurent.tenant(id) ON DELETE CASCADE,
  customer_id     uuid NOT NULL,
  order_id        uuid,
  conversation_id uuid,
  body            text NOT NULL CHECK (length(btrim(body)) BETWEEN 1 AND 2000),
  created_at      timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE restaurent.chat_binding       ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurent.chat_binding       FORCE  ROW LEVEL SECURITY;
ALTER TABLE restaurent.conversation       ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurent.conversation       FORCE  ROW LEVEL SECURITY;
ALTER TABLE restaurent.chat_message       ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurent.chat_message       FORCE  ROW LEVEL SECURITY;
ALTER TABLE restaurent.agent_confirmation ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurent.agent_confirmation FORCE  ROW LEVEL SECURITY;
ALTER TABLE restaurent.customer_feedback  ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurent.customer_feedback  FORCE  ROW LEVEL SECURITY;
REVOKE ALL ON restaurent.chat_binding, restaurent.conversation, restaurent.chat_message,
  restaurent.agent_confirmation, restaurent.customer_feedback FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON restaurent.conversation TO restaurent_core;
GRANT SELECT, INSERT ON restaurent.chat_message TO restaurent_core;
GRANT SELECT, INSERT, UPDATE ON restaurent.agent_confirmation TO restaurent_core;
GRANT SELECT, INSERT ON restaurent.customer_feedback TO restaurent_core;
GRANT SELECT, INSERT, UPDATE ON restaurent.chat_binding TO restaurent_definer;
GRANT SELECT ON restaurent.conversation TO restaurent_definer;
GRANT SELECT, INSERT, UPDATE ON restaurent.chat_message TO restaurent_definer;

-- Front staff read and answer their restaurant's customer chats. Staff's own
-- chats (an owner asking for sales) are hidden from other staff.
DROP POLICY IF EXISTS conversation_select ON restaurent.conversation;
CREATE POLICY conversation_select ON restaurent.conversation FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id()
         AND (restaurent_app.role() = 'channel'
              OR (restaurent_app.role() IN ('owner','manager','cashier')
                  AND role IN ('guest','customer'))
              OR (restaurent_app.role() = 'customer' AND customer_id = restaurent_app.customer_id())
              OR membership_id = restaurent_app.actor_id()));
DROP POLICY IF EXISTS conversation_insert ON restaurent.conversation;
CREATE POLICY conversation_insert ON restaurent.conversation FOR INSERT TO restaurent_core
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() = 'channel');
DROP POLICY IF EXISTS conversation_update ON restaurent.conversation;
CREATE POLICY conversation_update ON restaurent.conversation FOR UPDATE TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id()
         AND (restaurent_app.role() = 'channel'
              OR (restaurent_app.role() IN ('owner','manager','cashier')
                  AND role IN ('guest','customer'))))
  WITH CHECK (tenant_id = restaurent_app.tenant_id());

DROP POLICY IF EXISTS chat_message_select ON restaurent.chat_message;
CREATE POLICY chat_message_select ON restaurent.chat_message FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id()
         AND (restaurent_app.role() = 'channel'
              -- Follows the conversation's own visibility above.
              OR EXISTS (SELECT 1 FROM restaurent.conversation c WHERE c.id = conversation_id)));
DROP POLICY IF EXISTS chat_message_insert ON restaurent.chat_message;
CREATE POLICY chat_message_insert ON restaurent.chat_message FOR INSERT TO restaurent_core
  WITH CHECK (tenant_id = restaurent_app.tenant_id()
              AND (restaurent_app.role() = 'channel'
                   OR (restaurent_app.role() IN ('owner','manager','cashier')
                       AND direction = 'out' AND author = 'staff'
                       AND author_id = restaurent_app.actor_id()
                       AND EXISTS (SELECT 1 FROM restaurent.conversation c
                                    WHERE c.id = conversation_id AND c.role IN ('guest','customer')))));

DROP POLICY IF EXISTS agent_confirmation_own ON restaurent.agent_confirmation;
CREATE POLICY agent_confirmation_own ON restaurent.agent_confirmation FOR ALL TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id() AND actor_id = restaurent_app.actor_id()
         AND actor_role = restaurent_app.role())
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND actor_id = restaurent_app.actor_id()
              AND actor_role = restaurent_app.role());

DROP POLICY IF EXISTS customer_feedback_select ON restaurent.customer_feedback;
CREATE POLICY customer_feedback_select ON restaurent.customer_feedback FOR SELECT TO restaurent_core
  USING (tenant_id = restaurent_app.tenant_id()
         AND (restaurent_app.role() IN ('owner','manager')
              OR (restaurent_app.role() = 'customer' AND customer_id = restaurent_app.customer_id())));
DROP POLICY IF EXISTS customer_feedback_insert ON restaurent.customer_feedback;
CREATE POLICY customer_feedback_insert ON restaurent.customer_feedback FOR INSERT TO restaurent_core
  WITH CHECK (tenant_id = restaurent_app.tenant_id() AND restaurent_app.role() = 'customer'
              AND customer_id = restaurent_app.customer_id());

DROP POLICY IF EXISTS chat_binding_definer ON restaurent.chat_binding;
CREATE POLICY chat_binding_definer ON restaurent.chat_binding
  FOR ALL TO restaurent_definer USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS conversation_definer ON restaurent.conversation;
CREATE POLICY conversation_definer ON restaurent.conversation
  FOR SELECT TO restaurent_definer USING (true);
DROP POLICY IF EXISTS chat_message_definer ON restaurent.chat_message;
CREATE POLICY chat_message_definer ON restaurent.chat_message
  FOR ALL TO restaurent_definer USING (true) WITH CHECK (true);

-- Chat is off until the owner's config says otherwise.
CREATE OR REPLACE FUNCTION restaurent_app.chat_enabled(p_config jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_temp AS $$
  SELECT coalesce(CASE jsonb_typeof(p_config->'modules'->'chat_ordering')
    WHEN 'object' THEN p_config->'modules'->'chat_ordering'->>'enabled'
    ELSE p_config->'modules'->>'chat_ordering' END, 'false') = 'true'
$$;

-- Which restaurant is this chat for? A restaurant's own number or bot always
-- wins; then the restaurant named in the link; then the earlier choice.
-- owner_config.channels.<channel> = { "endpoint": "<number or bot id>",
-- "token_env": "<NAME of the server variable that holds its token>" }.
CREATE OR REPLACE FUNCTION restaurent_app.chat_resolve(
  p_channel text, p_endpoint text, p_external_id text, p_slug text, p_phone text)
RETURNS TABLE (tenant_id uuid, slug text, phone_e164 text, own_endpoint boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE
  v_tenant uuid;
  v_own boolean := false;
  v_n integer;
BEGIN
  IF restaurent_app.role() IS DISTINCT FROM 'channel' THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: channel role required' USING ERRCODE = '42501';
  END IF;
  -- An endpoint claimed by two restaurants is a setup mistake: match neither.
  SELECT count(*), min(tc.tenant_id::text)::uuid INTO v_n, v_tenant
    FROM restaurent.tenant_config tc JOIN restaurent.tenant t ON t.id = tc.tenant_id
   WHERE tc.owner_config->'channels'->p_channel->>'endpoint' = p_endpoint
     AND t.status IN ('active','grace','demo');
  IF v_n > 1 THEN
    RAISE EXCEPTION 'STATE_CONFLICT: this number is set up for more than one restaurant'
      USING ERRCODE = 'P0001';
  END IF;
  IF v_n = 1 THEN
    v_own := true;
  ELSIF p_slug IS NOT NULL THEN
    SELECT t.id INTO v_tenant FROM restaurent.tenant t
      JOIN restaurent.tenant_config tc ON tc.tenant_id = t.id
     WHERE t.slug = p_slug AND t.status IN ('active','grace','demo')
       AND restaurent_app.chat_enabled(tc.public_config);
  END IF;
  INSERT INTO restaurent.chat_binding AS b (channel, endpoint, external_id, tenant_id, phone_e164)
  VALUES (p_channel, p_endpoint, p_external_id, v_tenant, p_phone)
  ON CONFLICT (channel, endpoint, external_id) DO UPDATE SET
    tenant_id = coalesce(EXCLUDED.tenant_id, b.tenant_id),
    phone_e164 = coalesce(EXCLUDED.phone_e164, b.phone_e164),
    updated_at = now();
  RETURN QUERY
    SELECT t.id, t.slug, b.phone_e164, v_own
      FROM restaurent.chat_binding b
      LEFT JOIN restaurent.tenant t ON t.id = b.tenant_id
       AND t.status IN ('active','grace','demo')
       AND EXISTS (SELECT 1 FROM restaurent.tenant_config tc
                    WHERE tc.tenant_id = t.id AND restaurent_app.chat_enabled(tc.public_config))
     WHERE b.channel = p_channel AND b.endpoint = p_endpoint AND b.external_id = p_external_id;
END $$;

-- "Change restaurant" on a shared number.
CREATE OR REPLACE FUNCTION restaurent_app.chat_unbind(
  p_channel text, p_endpoint text, p_external_id text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
BEGIN
  IF restaurent_app.role() IS DISTINCT FROM 'channel' THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: channel role required' USING ERRCODE = '42501';
  END IF;
  UPDATE restaurent.chat_binding b SET tenant_id = NULL, updated_at = now()
   WHERE b.channel = p_channel AND b.endpoint = p_endpoint AND b.external_id = p_external_id;
END $$;

-- Restaurants to offer to somebody who wrote to the shared number without a
-- link. Those with a number of their own are not listed.
CREATE OR REPLACE FUNCTION restaurent_app.chat_directory(p_channel text)
RETURNS TABLE (slug text, name text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
BEGIN
  IF restaurent_app.role() IS DISTINCT FROM 'channel' THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: channel role required' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT t.slug, t.display_name FROM restaurent.tenant t
      JOIN restaurent.tenant_config tc ON tc.tenant_id = t.id
     WHERE t.status IN ('active','grace','demo') AND restaurent_app.chat_enabled(tc.public_config)
       AND tc.owner_config->'channels'->p_channel->>'endpoint' IS NULL
     ORDER BY t.display_name LIMIT 10;
END $$;

-- Take messages to send. A message taken but never reported back (gateway
-- stopped) is offered again after a minute.
CREATE OR REPLACE FUNCTION restaurent_app.chat_outbox_claim(p_channels text[], p_limit integer)
RETURNS TABLE (id uuid, tenant_id uuid, channel text, endpoint text, external_id text,
               kind text, body text, template text, params jsonb, buttons jsonb,
               language text, window_open boolean, token_env text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
BEGIN
  IF restaurent_app.role() IS DISTINCT FROM 'channel' THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: channel role required' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    WITH due AS (
      SELECT m.id FROM restaurent.chat_message m
        JOIN restaurent.conversation c ON c.id = m.conversation_id
       WHERE m.delivery IN ('queued','sending') AND m.retry_at <= now()
         AND c.channel = ANY(p_channels)
         -- Keep the order inside one chat.
         AND NOT EXISTS (SELECT 1 FROM restaurent.chat_message e
                          WHERE e.conversation_id = m.conversation_id AND e.seq < m.seq
                            AND e.delivery IN ('queued','sending') AND e.retry_at > now())
       ORDER BY m.seq LIMIT least(greatest(p_limit, 1), 100)
       FOR UPDATE OF m SKIP LOCKED
    ), taken AS (
      UPDATE restaurent.chat_message m
         SET delivery = 'sending', attempts = m.attempts + 1, retry_at = now() + interval '1 minute'
        FROM due WHERE m.id = due.id RETURNING m.*
    )
    SELECT m.id, m.tenant_id, c.channel, c.endpoint, c.external_id, m.kind, m.body,
           m.template, m.params, m.buttons, c.language,
           -- WhatsApp allows free text for 24 hours after the person wrote.
           c.channel <> 'whatsapp' OR coalesce(c.last_inbound_at > now() - interval '24 hours', false),
           CASE WHEN tc.owner_config->'channels'->c.channel->>'endpoint' = c.endpoint
                THEN tc.owner_config->'channels'->c.channel->>'token_env' END
      FROM taken m JOIN restaurent.conversation c ON c.id = m.conversation_id
      LEFT JOIN restaurent.tenant_config tc ON tc.tenant_id = m.tenant_id
     ORDER BY m.seq;
END $$;

CREATE OR REPLACE FUNCTION restaurent_app.chat_outbox_done(
  p_id uuid, p_provider_id text, p_error text, p_retry boolean)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
DECLARE v_state text;
BEGIN
  IF restaurent_app.role() IS DISTINCT FROM 'channel' THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: channel role required' USING ERRCODE = '42501';
  END IF;
  UPDATE restaurent.chat_message m SET
      delivery = CASE WHEN p_error IS NULL THEN 'sent'
                      WHEN p_retry AND m.attempts < 5 THEN 'queued' ELSE 'failed' END,
      provider_id = p_provider_id, error = left(p_error, 300),
      retry_at = now() + make_interval(secs => 5 * (2 ^ m.attempts)::integer)
   WHERE m.id = p_id AND m.delivery = 'sending'
  RETURNING m.delivery INTO v_state;
  RETURN v_state;
END $$;

-- Tell the customer when an order they placed in a chat moves on. A trigger,
-- so that it covers every way an order can change state.
CREATE OR REPLACE FUNCTION restaurent_app.chat_order_notice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
BEGIN
  IF NEW.channel NOT IN ('whatsapp','telegram') OR NEW.customer_id IS NULL
     OR NEW.state = OLD.state OR OLD.state = 'scheduled' AND NEW.state = 'accepted'
     OR NEW.state NOT IN ('accepted','scheduled','rejected','cancelled','ready',
                          'out_for_delivery','delivered','picked_up','delivery_failed')
     OR NEW.state = 'ready' AND NEW.order_type <> 'takeaway'
     OR NEW.state = 'cancelled' AND restaurent_app.role() = 'customer' THEN
    RETURN NULL;
  END IF;
  INSERT INTO restaurent.chat_message
         (tenant_id, conversation_id, direction, author, template, params, delivery)
  SELECT NEW.tenant_id, c.id, 'out', 'system', 'order_' || NEW.state,
         jsonb_build_object('orderNumber', NEW.order_number, 'reason', NEW.state_reason,
           'collectPaise', NEW.collect_amount_paise, 'scheduledFor', NEW.scheduled_for), 'queued'
    FROM restaurent.conversation c
   WHERE c.tenant_id = NEW.tenant_id AND c.customer_id = NEW.customer_id
     AND c.channel = NEW.channel
   ORDER BY c.updated_at DESC LIMIT 1;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS orders_chat_notice ON restaurent.orders;
CREATE TRIGGER orders_chat_notice AFTER UPDATE OF state ON restaurent.orders
  FOR EACH ROW EXECUTE FUNCTION restaurent_app.chat_order_notice();

-- Dish names for the kitchen's sold-out question. No prices: the chef has no
-- read access to the menu table itself.
CREATE OR REPLACE FUNCTION restaurent_app.chef_menu()
RETURNS TABLE (id uuid, name text, is_available boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = restaurent, pg_temp AS $$
BEGIN
  IF restaurent_app.role() IS DISTINCT FROM 'chef' THEN
    RAISE EXCEPTION 'FORBIDDEN_SCOPE: chef role required' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT i.id, i.name, i.is_available FROM restaurent.menu_item i
    WHERE i.tenant_id = restaurent_app.tenant_id() AND i.status = 'active'
    ORDER BY i.sort_order, i.name;
END $$;

ALTER FUNCTION restaurent_app.chef_menu() OWNER TO restaurent_definer;
ALTER FUNCTION restaurent_app.chat_resolve(text, text, text, text, text) OWNER TO restaurent_definer;
ALTER FUNCTION restaurent_app.chat_unbind(text, text, text) OWNER TO restaurent_definer;
ALTER FUNCTION restaurent_app.chat_directory(text) OWNER TO restaurent_definer;
ALTER FUNCTION restaurent_app.chat_outbox_claim(text[], integer) OWNER TO restaurent_definer;
ALTER FUNCTION restaurent_app.chat_outbox_done(uuid, text, text, boolean) OWNER TO restaurent_definer;
ALTER FUNCTION restaurent_app.chat_order_notice() OWNER TO restaurent_definer;
REVOKE ALL ON FUNCTION restaurent_app.chat_enabled(jsonb),
  restaurent_app.chat_resolve(text, text, text, text, text),
  restaurent_app.chat_unbind(text, text, text), restaurent_app.chat_directory(text),
  restaurent_app.chat_outbox_claim(text[], integer),
  restaurent_app.chat_outbox_done(uuid, text, text, boolean),
  restaurent_app.chef_menu(), restaurent_app.chat_order_notice() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION restaurent_app.chat_resolve(text, text, text, text, text),
  restaurent_app.chat_unbind(text, text, text), restaurent_app.chat_directory(text),
  restaurent_app.chat_outbox_claim(text[], integer),
  restaurent_app.chat_outbox_done(uuid, text, text, boolean),
  restaurent_app.chef_menu() TO restaurent_core;
GRANT EXECUTE ON FUNCTION restaurent_app.chat_enabled(jsonb) TO restaurent_definer;

COMMIT;
