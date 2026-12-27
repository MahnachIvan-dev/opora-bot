import pg from "pg";
import { config } from "./config.js";

const { Pool } = pg;

export const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 12,
  idleTimeoutMillis: 30_000,
  ssl: config.databaseUrl.includes("supabase") || config.databaseUrl.includes("neon")
    ? { rejectUnauthorized: false }
    : undefined,
});

export interface AppSettings {
  owner_id: string;
  call_mode: "all" | "choose";
  call_count: number;
  default_max_clients: number;
  quiet_hours: number;
  fallback_mode: "call" | "offer";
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

export async function ensureSettings(): Promise<AppSettings> {
  await pool.query(
    `
    INSERT INTO app_settings (
      id, owner_id, storage_channel_id, project_channel_id,
      bye_template_text
    )
    VALUES (
      1, $1, $2, $3,
      'Общение завершено. С вами был(а) {admin_name}. Будем рады вашей оценке!'
    )
    ON CONFLICT (id) DO NOTHING;
    `,
    [config.ownerTelegramId, config.storageChannelId, config.projectChannelId]
  );

  // Питомец владельца
  await pool.query(
    `INSERT INTO pets (owner_telegram_id) VALUES ($1) ON CONFLICT (owner_telegram_id) DO NOTHING`,
    [config.ownerTelegramId]
  );

  const { rows } = await pool.query<AppSettings>("SELECT * FROM app_settings WHERE id = 1");
  return rows[0];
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
