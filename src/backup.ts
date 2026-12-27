import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Bot, InputFile } from "grammy";
import { config } from "./config.js";
import { pool, ensureSettings, emitEvent, logAudit } from "./db.js";

const execFileAsync = promisify(execFile);

export async function runBackup(
  bot: Bot,
  kind: "daily" | "weekly" | "manual",
  triggeredBy?: number
): Promise<{ backupId: number; messageId: number; sizeBytes: number }> {
  const settings = await ensureSettings();
  const storageChatId = Number(settings.storage_channel_id ?? config.storageChannelId);
  if (!storageChatId) {
    throw new Error("Не задан STORAGE_CHANNEL_ID для отправки бэкапов.");
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const filename = `opora_${kind}_${stamp}.sql`;
  const tmpFile = path.join(os.tmpdir(), filename);

  try {
    await execFileAsync("pg_dump", [config.databaseUrl, "--no-owner", "--no-privileges", "-f", tmpFile], {
      maxBuffer: 50 * 1024 * 1024,
    });

    const stat = await fs.stat(tmpFile);
    const caption = `💾 Бэкап (${kind}) — ${new Date().toLocaleString("ru-RU")}\nРазмер: ${(stat.size / 1024).toFixed(1)} КБ`;

    const msg = await bot.api.sendDocument(storageChatId, new InputFile(tmpFile, filename), {
      caption,
    });

    const { rows } = await pool.query(
      `INSERT INTO backups (kind, storage_chat_id, storage_message_id, file_id, file_size_bytes, triggered_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [kind, storageChatId, msg.message_id, msg.document?.file_id ?? null, stat.size, triggeredBy ?? null]
    );

    // Храним последние 7 бэкапов данного типа, более старые удаляем из канала-склада
    const { rows: oldBackups } = await pool.query(
      `SELECT id, storage_chat_id, storage_message_id FROM backups
       WHERE kind = $1
       ORDER BY created_at DESC
       OFFSET 7`,
      [kind]
    );

    for (const old of oldBackups) {
      await bot.api.deleteMessage(Number(old.storage_chat_id), Number(old.storage_message_id)).catch(() => {});
      await pool.query("DELETE FROM backups WHERE id = $1", [old.id]);
    }

    await logAudit(triggeredBy ?? config.ownerTelegramId, triggeredBy ? "owner" : "system", "backup.created", "backup", rows[0].id, {
      kind,
      sizeBytes: stat.size,
    });
    await emitEvent("backup.created", "owner", { id: rows[0].id, kind, sizeBytes: stat.size });

    return { backupId: Number(rows[0].id), messageId: msg.message_id, sizeBytes: stat.size };
  } finally {
    await fs.unlink(tmpFile).catch(() => {});
  }
}
