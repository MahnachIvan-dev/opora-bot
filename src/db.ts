import pg from "pg";
import { config } from "./config.js";

const { Pool } = pg;

export const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 12,
  idleTimeoutMillis: 30_000,
  ssl:
    config.databaseUrl.includes("supabase") || config.databaseUrl.includes("neon")
      ? { rejectUnauthorized: false }
      : undefined,
});

export const DEFAULT_BOT_WELCOME =
  "Добро пожаловать в Точку опоры 🧡\n\nЗдесь можно позвать живого собеседника или расклад таро. Профили друг друга скрыты, а мини-приложение всегда доступно по кнопке «Точка опоры» слева от поля ввода.";

export interface WelcomeButton {
  id: string;
  text: string;
  kind: "url" | "text";
  value: string;
  icon_custom_emoji_id?: string;
  style?: "" | "primary" | "success" | "danger";
  row?: number;
}

export interface AppSettings {
  owner_id: string;
  call_mode: "all" | "choose";
  call_count: number;
  call_interval_sec: number;
  default_max_clients: number;
  quiet_hours: number;
  fallback_mode: "call" | "offer";
  owner_takes_orders: boolean;
  snow_enabled: boolean;
  vacation_days_current_month: number;
  vacation_days_next_month: number;
  streak_pauses_default: number;
  storage_channel_id: string | null;
  project_channel_id: string | null;
  operator_name: string;
  operator_custom_emoji_id: string | null;
  operator_emoji_fallback: string;
  bot_welcome_message_id: string | null;
  bot_welcome_text: string | null;
  bot_welcome_entities: any[] | null;
  bot_welcome_media_type: string | null;
  bot_welcome_file_id: string | null;
  welcome_buttons: WelcomeButton[];
  weriti_wait_text: string | null;
  weriti_connected_text: string | null;
  weriti_rated_text: string | null;
  weriti_thanks_text: string | null;
  weriti_off_hours_text: string | null;
  crisis_help_enabled: boolean;
  crisis_help_text: string | null;
  shift_hours_enabled: boolean;
  shift_start_hour: number;
  shift_end_hour: number;
  shift_tz_offset: number;
  cast_default_rate: number;
  cast_default_pin: boolean;
  bye_template_message_id: string | null;
  bye_template_text: string | null;
  bye_template_entities: any[] | null;
  bye_template_media_type: string | null;
  bye_template_file_id: string | null;
  owner_has_premium: boolean;
}

let schemaUpgraded = false;

export async function ensureSchemaUpgrades() {
  if (schemaUpgraded) return;
  await pool.query(`
    DROP INDEX IF EXISTS uq_client_admins_one_active_main;

    ALTER TABLE users ADD COLUMN IF NOT EXISTS active_order_id BIGINT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS awaiting_review BOOLEAN NOT NULL DEFAULT FALSE;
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

    ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS call_interval_sec INT NOT NULL DEFAULT 60;
    ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS owner_takes_orders BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS snow_enabled BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS operator_name TEXT NOT NULL DEFAULT 'Weriti';
    ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS operator_custom_emoji_id TEXT;
    ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS operator_emoji_fallback TEXT NOT NULL DEFAULT '✨';
    ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS bot_welcome_message_id BIGINT;
    ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS bot_welcome_text TEXT;
    ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS bot_welcome_entities JSONB;
    ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS bot_welcome_media_type TEXT;
    ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS bot_welcome_file_id TEXT;
    ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS welcome_buttons JSONB NOT NULL DEFAULT '[]'::jsonb;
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
    ALTER TABLE admins ADD COLUMN IF NOT EXISTS avatar_data_url TEXT;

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
  `);
  schemaUpgraded = true;
}

export async function ensureOwnerAdminRow(from?: { first_name?: string; username?: string }) {
  const settings = await ensureSettings();
  const ownerId = Number(settings.owner_id);
  const name = from?.first_name || config.ownerDisplayName || "Владелец";
  const tag = from?.username ? `@${from.username}` : config.ownerTag || `@owner_${ownerId}`;

  await pool.query(
    `INSERT INTO users (telegram_id, first_name, username) VALUES ($1, $2, $3) ON CONFLICT (telegram_id) DO NOTHING`,
    [ownerId, name, from?.username ?? null]
  );

  await pool.query(
    `
    INSERT INTO admins (telegram_id, display_name, tag, category, max_clients, is_active)
    VALUES ($1, $2, $3, 'chat', $4, $5)
    ON CONFLICT (telegram_id) DO NOTHING
    `,
    [ownerId, name, tag, settings.default_max_clients, settings.owner_takes_orders]
  );

  await pool.query(
    `INSERT INTO pets (owner_telegram_id) VALUES ($1) ON CONFLICT (owner_telegram_id) DO NOTHING`,
    [ownerId]
  );
}

export async function ensureSettings(): Promise<AppSettings> {
  await ensureSchemaUpgrades();

  await pool.query(
    `
    INSERT INTO app_settings (
      id, owner_id, storage_channel_id, project_channel_id,
      operator_name, operator_custom_emoji_id, operator_emoji_fallback,
      bot_welcome_text, weriti_wait_text, weriti_connected_text,
      weriti_rated_text, weriti_thanks_text, weriti_off_hours_text,
      crisis_help_enabled, crisis_help_text,
      bye_template_text, call_interval_sec, owner_takes_orders, snow_enabled
    )
    VALUES (
      1, $1, $2, $3,
      'Weriti', $4, '✨',
      $5,
      'Здравствуйте! Ожидайте, сейчас мы подберём вам админа.',
      'Приятного общения! Если захотите закрыть диалог или поменять админа, отправьте команду /close.',
      'Спасибо за оценку! Напишите короткий отзыв одним сообщением — он поможет нам стать лучше.',
      'Спасибо за ваш отзыв! Будем рады видеть вас снова.',
      'Сейчас смена отдыхает. Мы получили ваше обращение и ответим, как только откроется смена.',
      TRUE, $6,
      'Обращение закрыто. С вами был(а) {admin_name}. Оцените админа в мини-приложении по кнопке ниже.',
      60, TRUE, TRUE
    )
    ON CONFLICT (id) DO UPDATE
    SET owner_id = EXCLUDED.owner_id,
        storage_channel_id = COALESCE(EXCLUDED.storage_channel_id, app_settings.storage_channel_id),
        project_channel_id = COALESCE(EXCLUDED.project_channel_id, app_settings.project_channel_id),
        operator_custom_emoji_id = COALESCE(app_settings.operator_custom_emoji_id, EXCLUDED.operator_custom_emoji_id),
        bot_welcome_text = COALESCE(app_settings.bot_welcome_text, EXCLUDED.bot_welcome_text),
        weriti_wait_text = COALESCE(app_settings.weriti_wait_text, EXCLUDED.weriti_wait_text),
        weriti_connected_text = COALESCE(app_settings.weriti_connected_text, EXCLUDED.weriti_connected_text),
        weriti_rated_text = COALESCE(app_settings.weriti_rated_text, EXCLUDED.weriti_rated_text),
        weriti_thanks_text = COALESCE(app_settings.weriti_thanks_text, EXCLUDED.weriti_thanks_text),
        weriti_off_hours_text = COALESCE(app_settings.weriti_off_hours_text, EXCLUDED.weriti_off_hours_text),
        crisis_help_text = COALESCE(app_settings.crisis_help_text, EXCLUDED.crisis_help_text);
    `,
    [
      config.ownerTelegramId,
      config.storageChannelId,
      config.projectChannelId,
      config.operatorCustomEmojiId || null,
      DEFAULT_BOT_WELCOME,
      config.crisisHelpText,
    ]
  );

  await pool.query(
    `INSERT INTO pets (owner_telegram_id) VALUES ($1) ON CONFLICT (owner_telegram_id) DO NOTHING`,
    [config.ownerTelegramId]
  );

  const { rows } = await pool.query<AppSettings>("SELECT * FROM app_settings WHERE id = 1");
  return rows[0];
}

export function isWithinShiftHours(settings: AppSettings): boolean {
  if (!settings.shift_hours_enabled) return true;
  const now = new Date();
  const offset = Number(settings.shift_tz_offset ?? 3);
  const localHour = (now.getUTCHours() + offset + 24) % 24;
  const start = Number(settings.shift_start_hour ?? 9);
  const end = Number(settings.shift_end_hour ?? 23);
  if (start <= end) {
    return localHour >= start && localHour < end;
  }
  return localHour >= start || localHour < end;
}

export async function isStaff(telegramId: number): Promise<{ isOwner: boolean; isAdmin: boolean }> {
  const settings = await ensureSettings();
  const isOwner = Number(settings.owner_id) === telegramId;
  const { rows } = await pool.query(
    "SELECT 1 FROM admins WHERE telegram_id = $1 AND is_active = TRUE",
    [telegramId]
  );
  return { isOwner, isAdmin: rows.length > 0 };
}

export async function emitEvent(
  eventType: string,
  targetRole: "all" | "client" | "admin" | "owner",
  payload: Record<string, unknown>,
  targetTelegramId?: number | string | null
) {
  await pool.query(
    `INSERT INTO realtime_events (event_type, target_role, target_telegram_id, payload)
     VALUES ($1, $2, $3, $4::jsonb)`,
    [eventType, targetRole, targetTelegramId ? Number(targetTelegramId) : null, JSON.stringify(payload)]
  );
}

export async function logAudit(
  actorId: number,
  actorRole: "admin" | "owner" | "system",
  action: string,
  targetType?: string,
  targetId?: string | number,
  payload: Record<string, unknown> = {}
) {
  await pool.query(
    `INSERT INTO audit_logs (actor_id, actor_role, action, target_type, target_id, payload)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [actorId, actorRole, action, targetType ?? null, targetId != null ? String(targetId) : null, JSON.stringify(payload)]
  );
}
