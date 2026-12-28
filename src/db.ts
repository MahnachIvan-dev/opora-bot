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
  vacation_days_current_month: number;
  vacation_days_next_month: number;
  storage_channel_id: string | null;
  project_channel_id: string | null;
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
    ALTER TABLE admins ADD COLUMN IF NOT EXISTS avatar_data_url TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS awaiting_review BOOLEAN NOT NULL DEFAULT FALSE;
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
      bye_template_text, call_interval_sec, owner_takes_orders
    )
    VALUES (
      1, $1, $2, $3,
      'Общение завершено. С вами был(а) {admin_name}. Будем рады вашей оценке!',
      60, TRUE
    )
    ON CONFLICT (id) DO UPDATE
    SET owner_id = EXCLUDED.owner_id,
        storage_channel_id = COALESCE(EXCLUDED.storage_channel_id, app_settings.storage_channel_id),
        project_channel_id = COALESCE(EXCLUDED.project_channel_id, app_settings.project_channel_id);
    `,
    [config.ownerTelegramId, config.storageChannelId, config.projectChannelId]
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
