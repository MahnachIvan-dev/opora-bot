-- 001_init.sql (v2 — полная схема + поля интервалов созыва и участия владельца)

BEGIN;

CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TABLE IF NOT EXISTS app_settings (
  id                          SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  owner_id                    BIGINT NOT NULL,
  call_mode                   TEXT NOT NULL DEFAULT 'all' CHECK (call_mode IN ('all', 'choose')),
  call_count                  INT NOT NULL DEFAULT 5 CHECK (call_count BETWEEN 1 AND 20),
  call_interval_sec           INT NOT NULL DEFAULT 60 CHECK (call_interval_sec BETWEEN 15 AND 1800),
  default_max_clients         INT NOT NULL DEFAULT 2 CHECK (default_max_clients BETWEEN 1 AND 50),
  quiet_hours                 INT NOT NULL DEFAULT 12 CHECK (quiet_hours BETWEEN 1 AND 168),
  fallback_mode               TEXT NOT NULL DEFAULT 'offer' CHECK (fallback_mode IN ('call', 'offer')),
  owner_takes_orders          BOOLEAN NOT NULL DEFAULT TRUE,
  vacation_days_current_month INT NOT NULL DEFAULT 7 CHECK (vacation_days_current_month BETWEEN 0 AND 31),
  vacation_days_next_month    INT NOT NULL DEFAULT 7 CHECK (vacation_days_next_month BETWEEN 0 AND 31),
  storage_channel_id          BIGINT,
  project_channel_id          BIGINT,
  bye_template_message_id     BIGINT,
  bye_template_text           TEXT,
  bye_template_entities       JSONB,
  bye_template_media_type     TEXT CHECK (bye_template_media_type IN ('photo', 'video', 'animation', 'document')),
  bye_template_file_id        TEXT,
  owner_has_premium           BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS call_interval_sec INT NOT NULL DEFAULT 60;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS owner_takes_orders BOOLEAN NOT NULL DEFAULT TRUE;

DROP TRIGGER IF EXISTS trg_app_settings_updated_at ON app_settings;
CREATE TRIGGER trg_app_settings_updated_at
  BEFORE UPDATE ON app_settings
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS users (
  telegram_id     BIGINT PRIMARY KEY,
  first_name      TEXT,
  username        TEXT,
  anonymous_mode  BOOLEAN NOT NULL DEFAULT TRUE,
  is_banned       BOOLEAN NOT NULL DEFAULT FALSE,
  banned_at       TIMESTAMPTZ,
  ban_reason      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_users_updated_at ON users;
CREATE TRIGGER trg_users_updated_at
  BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS admins (
  telegram_id               BIGINT PRIMARY KEY,
  display_name              TEXT NOT NULL,
  tag                       TEXT NOT NULL UNIQUE,
  category                  TEXT NOT NULL CHECK (category IN ('chat', 'tarot')),
  max_clients               INT NOT NULL DEFAULT 2 CHECK (max_clients BETWEEN 1 AND 50),
  avatar_file_id            TEXT,
  avatar_data_url           TEXT,
  avatar_storage_message_id BIGINT,
  greeting_message_id       BIGINT,
  greeting_text             TEXT,
  greeting_entities         JSONB,
  greeting_media_type       TEXT CHECK (greeting_media_type IN ('photo', 'video', 'animation', 'document')),
  greeting_file_id          TEXT,
  is_active                 BOOLEAN NOT NULL DEFAULT TRUE,
  fired_at                  TIMESTAMPTZ,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE admins ADD COLUMN IF NOT EXISTS avatar_data_url TEXT;

CREATE INDEX IF NOT EXISTS idx_admins_active_category
  ON admins (category) WHERE is_active = TRUE;

DROP TRIGGER IF EXISTS trg_admins_updated_at ON admins;
CREATE TRIGGER trg_admins_updated_at
  BEFORE UPDATE ON admins
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS admin_vacations (
  id            BIGSERIAL PRIMARY KEY,
  admin_id      BIGINT NOT NULL REFERENCES admins(telegram_id) ON DELETE CASCADE,
  vacation_date DATE NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  approved_by   BIGINT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (admin_id, vacation_date)
);

CREATE INDEX IF NOT EXISTS idx_admin_vacations_date_status
  ON admin_vacations (vacation_date, status);

CREATE TABLE IF NOT EXISTS work_groups (
  id              BIGSERIAL PRIMARY KEY,
  chat_id         BIGINT UNIQUE,
  title           TEXT,
  category        TEXT NOT NULL DEFAULT 'all' CHECK (category IN ('all', 'chat', 'tarot')),
  connect_code    TEXT UNIQUE,
  code_expires_at TIMESTAMPTZ,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'disconnected')),
  connected_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_work_groups_status
  ON work_groups (status);

CREATE TABLE IF NOT EXISTS client_admins (
  id             BIGSERIAL PRIMARY KEY,
  client_id      BIGINT NOT NULL REFERENCES users(telegram_id) ON DELETE CASCADE,
  admin_id       BIGINT NOT NULL REFERENCES admins(telegram_id) ON DELETE CASCADE,
  role           TEXT NOT NULL CHECK (role IN ('main', 'temp')),
  active         BOOLEAN NOT NULL DEFAULT TRUE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deactivated_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_client_admins_one_active_main
  ON client_admins (client_id)
  WHERE role = 'main' AND active = TRUE;

CREATE UNIQUE INDEX IF NOT EXISTS uq_client_admins_active_pair
  ON client_admins (client_id, admin_id)
  WHERE active = TRUE;

CREATE INDEX IF NOT EXISTS idx_client_admins_admin_active
  ON client_admins (admin_id)
  WHERE active = TRUE;

CREATE TABLE IF NOT EXISTS orders (
  id                      BIGSERIAL PRIMARY KEY,
  client_id               BIGINT NOT NULL REFERENCES users(telegram_id) ON DELETE CASCADE,
  category                TEXT NOT NULL CHECK (category IN ('chat', 'tarot')),
  is_anonymous            BOOLEAN NOT NULL DEFAULT TRUE,
  status                  TEXT NOT NULL DEFAULT 'queued'
                          CHECK (status IN ('queued', 'calling', 'active', 'close_requested', 'closed', 'cancelled')),
  main_admin_id           BIGINT REFERENCES admins(telegram_id),
  temp_admin_id           BIGINT REFERENCES admins(telegram_id),
  requested_admin_id      BIGINT REFERENCES admins(telegram_id),
  is_direct               BOOLEAN NOT NULL DEFAULT FALSE,
  is_priority             BOOLEAN NOT NULL DEFAULT FALSE,
  is_free_tarot           BOOLEAN NOT NULL DEFAULT FALSE,
  is_golden_topic         BOOLEAN NOT NULL DEFAULT FALSE,
  group_chat_id           BIGINT REFERENCES work_groups(chat_id),
  topic_id                BIGINT,
  card_message_id         BIGINT,
  calls_sent              INT NOT NULL DEFAULT 0,
  last_call_at            TIMESTAMPTZ,
  claimed_at              TIMESTAMPTZ,
  last_client_message_at  TIMESTAMPTZ,
  last_admin_message_at   TIMESTAMPTZ,
  last_message_preview    TEXT,
  quiet_notified_at       TIMESTAMPTZ,
  wait_until              TIMESTAMPTZ,
  wait_reminded           BOOLEAN NOT NULL DEFAULT FALSE,
  close_requested_at      TIMESTAMPTZ,
  closed_at               TIMESTAMPTZ,
  closed_by               BIGINT,
  awaiting_review         BOOLEAN NOT NULL DEFAULT FALSE,
  self_harm_flagged       BOOLEAN NOT NULL DEFAULT FALSE,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE orders ADD COLUMN IF NOT EXISTS awaiting_review BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_orders_client_active
  ON orders (client_id)
  WHERE status IN ('queued', 'calling', 'active', 'close_requested');

CREATE INDEX IF NOT EXISTS idx_orders_main_admin_active
  ON orders (main_admin_id)
  WHERE status IN ('active', 'close_requested');

CREATE INDEX IF NOT EXISTS idx_orders_temp_admin_active
  ON orders (temp_admin_id)
  WHERE status IN ('active', 'close_requested');

CREATE INDEX IF NOT EXISTS idx_orders_group_topic
  ON orders (group_chat_id, topic_id)
  WHERE topic_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_created_at
  ON orders (created_at DESC);

DROP TRIGGER IF EXISTS trg_orders_updated_at ON orders;
CREATE TRIGGER trg_orders_updated_at
  BEFORE UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS order_ratings (
  id          BIGSERIAL PRIMARY KEY,
  order_id    BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  client_id   BIGINT NOT NULL REFERENCES users(telegram_id) ON DELETE CASCADE,
  admin_id    BIGINT NOT NULL REFERENCES admins(telegram_id) ON DELETE CASCADE,
  admin_role  TEXT NOT NULL CHECK (admin_role IN ('main', 'temp')),
  stars       SMALLINT NOT NULL CHECK (stars BETWEEN 1 AND 5),
  review_text TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (order_id, admin_id)
);

CREATE INDEX IF NOT EXISTS idx_order_ratings_admin_role
  ON order_ratings (admin_id, admin_role);

CREATE INDEX IF NOT EXISTS idx_order_ratings_created_at
  ON order_ratings (created_at DESC);

CREATE TABLE IF NOT EXISTS streaks (
  id                  BIGSERIAL PRIMARY KEY,
  client_id           BIGINT NOT NULL REFERENCES users(telegram_id) ON DELETE CASCADE,
  admin_id            BIGINT NOT NULL REFERENCES admins(telegram_id) ON DELETE CASCADE,
  current_days        INT NOT NULL DEFAULT 0 CHECK (current_days >= 0),
  longest_days        INT NOT NULL DEFAULT 0 CHECK (longest_days >= 0),
  pauses_left         INT NOT NULL DEFAULT 1 CHECK (pauses_left >= 0),
  last_mutual_date    DATE,
  client_wrote_date   DATE,
  admin_wrote_date    DATE,
  free_tarot_claimed  BOOLEAN NOT NULL DEFAULT FALSE,
  headphones_unlocked BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (client_id, admin_id)
);

DROP TRIGGER IF EXISTS trg_streaks_updated_at ON streaks;
CREATE TRIGGER trg_streaks_updated_at
  BEFORE UPDATE ON streaks
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS streak_days (
  streak_id BIGINT NOT NULL REFERENCES streaks(id) ON DELETE CASCADE,
  day_date  DATE NOT NULL,
  status    TEXT NOT NULL CHECK (status IN ('active', 'paused')),
  PRIMARY KEY (streak_id, day_date)
);

CREATE TABLE IF NOT EXISTS pets (
  id                BIGSERIAL PRIMARY KEY,
  owner_telegram_id BIGINT NOT NULL UNIQUE,
  stage             TEXT NOT NULL DEFAULT 'drop' CHECK (stage IN ('drop', 'blot', 'stroke', 'smile')),
  xp                INT NOT NULL DEFAULT 0 CHECK (xp >= 0),
  paint             SMALLINT NOT NULL DEFAULT 80 CHECK (paint BETWEEN 0 AND 100),
  sleep             SMALLINT NOT NULL DEFAULT 80 CHECK (sleep BETWEEN 0 AND 100),
  mood              SMALLINT NOT NULL DEFAULT 80 CHECK (mood BETWEEN 0 AND 100),
  has_headphones    BOOLEAN NOT NULL DEFAULT FALSE,
  last_decay_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_pets_updated_at ON pets;
CREATE TRIGGER trg_pets_updated_at
  BEFORE UPDATE ON pets
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS pet_invites (
  id         BIGSERIAL PRIMARY KEY,
  pet_id     BIGINT NOT NULL REFERENCES pets(id) ON DELETE CASCADE,
  token      TEXT NOT NULL UNIQUE,
  client_id  BIGINT REFERENCES users(telegram_id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pet_invites_expires_at
  ON pet_invites (expires_at);

CREATE TABLE IF NOT EXISTS backups (
  id                 BIGSERIAL PRIMARY KEY,
  kind               TEXT NOT NULL CHECK (kind IN ('daily', 'weekly', 'manual')),
  storage_chat_id    BIGINT NOT NULL,
  storage_message_id BIGINT NOT NULL,
  file_id            TEXT,
  file_size_bytes    BIGINT,
  triggered_by       BIGINT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_backups_kind_created_at
  ON backups (kind, created_at DESC);

CREATE TABLE IF NOT EXISTS audit_logs (
  id          BIGSERIAL PRIMARY KEY,
  actor_id    BIGINT NOT NULL,
  actor_role  TEXT NOT NULL CHECK (actor_role IN ('admin', 'owner', 'system')),
  action      TEXT NOT NULL,
  target_type TEXT,
  target_id   TEXT,
  payload     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at
  ON audit_logs (created_at DESC);

CREATE TABLE IF NOT EXISTS realtime_events (
  id                 BIGSERIAL PRIMARY KEY,
  event_type         TEXT NOT NULL,
  target_role        TEXT NOT NULL DEFAULT 'all' CHECK (target_role IN ('all', 'client', 'admin', 'owner')),
  target_telegram_id BIGINT,
  payload            JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_realtime_events_created_at
  ON realtime_events (created_at DESC);

CREATE OR REPLACE FUNCTION notify_realtime_event()
RETURNS TRIGGER AS $$
BEGIN
  PERFORM pg_notify(
    'realtime_events',
    json_build_object(
      'id', NEW.id,
      'eventType', NEW.event_type,
      'targetRole', NEW.target_role,
      'targetTelegramId', NEW.target_telegram_id::text,
      'payload', NEW.payload,
      'createdAt', NEW.created_at
    )::text
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_realtime_events_notify ON realtime_events;
CREATE TRIGGER trg_realtime_events_notify
  AFTER INSERT ON realtime_events
  FOR EACH ROW EXECUTE FUNCTION notify_realtime_event();


-- v5 upgrades
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS snow_enabled BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS operator_name TEXT NOT NULL DEFAULT 'Weriti';
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS operator_custom_emoji_id TEXT;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS operator_emoji_fallback TEXT NOT NULL DEFAULT '✨';
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS bot_welcome_message_id BIGINT;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS bot_welcome_text TEXT;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS bot_welcome_entities JSONB;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS bot_welcome_media_type TEXT;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS bot_welcome_file_id TEXT;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS weriti_wait_text TEXT;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS weriti_connected_text TEXT;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS weriti_rated_text TEXT;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS weriti_thanks_text TEXT;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS weriti_off_hours_text TEXT;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS crisis_help_enabled BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS crisis_help_text TEXT;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS shift_hours_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS shift_start_hour SMALLINT NOT NULL DEFAULT 9;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS shift_end_hour SMALLINT NOT NULL DEFAULT 23;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS shift_tz_offset SMALLINT NOT NULL DEFAULT 3;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS cast_default_rate SMALLINT NOT NULL DEFAULT 20;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS cast_default_pin BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS streak_pauses_default INT NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS broadcasts (
  id             BIGSERIAL PRIMARY KEY,
  audience       TEXT NOT NULL CHECK (audience IN ('all', 'streak', 'admins')),
  text           TEXT NOT NULL,
  image_data_url TEXT,
  pin_message    BOOLEAN NOT NULL DEFAULT FALSE,
  rate_per_sec   SMALLINT NOT NULL DEFAULT 20,
  scheduled_at   TIMESTAMPTZ,
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
  sent_count     INT NOT NULL DEFAULT 0,
  failed_count   INT NOT NULL DEFAULT 0,
  created_by     BIGINT NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at    TIMESTAMPTZ
);

ALTER TABLE broadcasts ADD COLUMN IF NOT EXISTS pin_message BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE broadcasts ADD COLUMN IF NOT EXISTS rate_per_sec SMALLINT NOT NULL DEFAULT 20;
ALTER TABLE broadcasts ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ;


-- v6 upgrades: multi-admin, change_requested, Tamagotchi Опорыш co-parenting, welcome_buttons
DROP INDEX IF EXISTS uq_client_admins_one_active_main;

ALTER TABLE users ADD COLUMN IF NOT EXISTS active_order_id BIGINT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS change_requested_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS excluded_admin_id BIGINT;

DO $$
DECLARE
  cname TEXT;
BEGIN
  SELECT conname INTO cname
  FROM pg_constraint
  WHERE conrelid = 'orders'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%close_requested%';
  IF cname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE orders DROP CONSTRAINT %I', cname);
  END IF;
  ALTER TABLE orders ADD CONSTRAINT orders_status_check
    CHECK (status IN ('queued', 'calling', 'active', 'close_requested', 'change_requested', 'closed', 'cancelled'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS welcome_buttons JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE pets ADD COLUMN IF NOT EXISTS name TEXT NOT NULL DEFAULT 'Опорыш';
ALTER TABLE pets ADD COLUMN IF NOT EXISTS level INT NOT NULL DEFAULT 1;
ALTER TABLE pets ADD COLUMN IF NOT EXISTS sparks INT NOT NULL DEFAULT 18;
ALTER TABLE pets ADD COLUMN IF NOT EXISTS food SMALLINT NOT NULL DEFAULT 80;
ALTER TABLE pets ADD COLUMN IF NOT EXISTS clean SMALLINT NOT NULL DEFAULT 80;

ALTER TABLE pet_invites ADD COLUMN IF NOT EXISTS used_by BIGINT;
ALTER TABLE pet_invites ADD COLUMN IF NOT EXISTS used_at TIMESTAMPTZ;
ALTER TABLE pet_invites ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS pet_members (
  id        BIGSERIAL PRIMARY KEY,
  pet_id    BIGINT NOT NULL REFERENCES pets(id) ON DELETE CASCADE,
  user_id   BIGINT NOT NULL REFERENCES users(telegram_id) ON DELETE CASCADE,
  role      TEXT NOT NULL DEFAULT 'co_parent' CHECK (role IN ('owner', 'co_parent')),
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (pet_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_pet_members_user ON pet_members (user_id);

COMMIT;
