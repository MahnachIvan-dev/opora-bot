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
  weriti_wait_text: string | null;
  weriti_connected_text: string | null;
  weriti_rated_text: string | null;
  weriti_thanks_text: string | null;
  crisis_help_text: string | null;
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
    ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS weriti_wait_text TEXT;
    ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS weriti_connected_text TEXT;
    ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS weriti_rated_text TEXT;
    ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS weriti_thanks_text TEXT;
    ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS crisis_help_text TEXT;
    ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS streak_pauses_default INT NOT NULL DEFAULT 1;
    ALTER TABLE admins ADD COLUMN IF NOT EXISTS avatar_data_url TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS awaiting_review BOOLEAN NOT NULL DEFAULT FALSE;

    CREATE TABLE IF NOT EXISTS broadcasts (
      id             BIGSERIAL PRIMARY KEY,
      audience       TEXT NOT NULL CHECK (audience IN ('all', 'streak', 'admins')),
      text           TEXT NOT NULL,
      image_data_url TEXT,
      status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
      sent_count     INT NOT NULL DEFAULT 0,
      failed_count   INT NOT NULL DEFAULT 0,
      created_by     BIGINT NOT NULL,
      created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      finished_at    TIMESTAMPTZ
    );
  `);
  schemaUpgraded = true;
}

export async function ensureOwnerAdminRow(from?: { first_name?: string; username?: string }) {
  const settings = await ensureSettings();
  const ownerId = Number(settings.owner_id);
  const name = from?.first_name || config.ownerDisplayName || "Владелец";
  const tag = from?.username ? `@${from.username}` : config.ownerTag || `@owner_${ownerId}`;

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
      weriti_rated_text, weriti_thanks_text, crisis_help_text,
      bye_template_text, call_interval_sec, owner_takes_orders, snow_enabled
    )
    VALUES (
      1, $1, $2, $3,
      'Weriti', $4, '✨',
      'Добро пожаловать в Точку опоры 🧡

Здесь можно позвать живого собеседника или расклад таро. Ваша личность скрыта по умолчанию.',
      'Здравствуйте! Ожидайте, сейчас мы подберём вам админа.',
      'Приятного общения! Если захотите закрыть обращение, отправьте команду /close.',
      'Спасибо за оценку! Напишите короткий отзыв одним сообщением — он поможет нам стать лучше.',
      'Спасибо за ваш отзыв! Будем рады видеть вас снова.',
      $5,
      'Обращение закрыто. С вами был(а) {admin_name}. Оцените админа в мини-приложении по кнопке ниже.',
      60, TRUE, TRUE
    )
    ON CONFLICT (id) DO UPDATE
    SET owner_id = EXCLUDED.owner_id,
        storage_channel_id = COALESCE(EXCLUDED.storage_channel_id, app_settings.storage_channel_id),
        project_channel_id = COALESCE(EXCLUDED.project_channel_id, app_settings.project_channel_id),
        operator_custom_emoji_id = COALESCE(app_settings.operator_custom_emoji_id, EXCLUDED.operator_custom_emoji_id);
    `,
    [
      config.ownerTelegramId,
      config.storageChannelId,
      config.projectChannelId,
      config.operatorCustomEmojiId || null,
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
