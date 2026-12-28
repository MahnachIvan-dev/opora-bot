import cron from "node-cron";
import { Bot } from "grammy";
import { pool, ensureSettings, emitEvent } from "./db.js";
import { sendCallPing, getFreeAdmins, ensureTempPin, sendAdminGreeting } from "./orders.js";
import { runBackup } from "./backup.js";

export function startScheduler(bot: Bot) {
  // 1. Проверка повторных созывов каждые 15 секунд с учётом настраиваемого call_interval_sec
  const callTimer = setInterval(async () => {
    try {
      const settings = await ensureSettings();
      const intervalSec = Math.max(15, Number(settings.call_interval_sec || 60));
      const { rows } = await pool.query(
        `SELECT id FROM orders
         WHERE status = 'calling'
           AND (last_call_at IS NULL OR last_call_at <= NOW() - ($1 || ' seconds')::interval)`,
        [intervalSec]
      );
      for (const row of rows) {
        await sendCallPing(bot, Number(row.id));
      }
    } catch (e) {
      console.error("[scheduler:calls] error:", e);
    }
  }, 15_000);

  // 2. Проверка quiet_hours и «подождать сутки» каждые 15 минут (п. 4 ТЗ)
  const quietTask = cron.schedule("*/15 * * * *", async () => {
    try {
      const settings = await ensureSettings();

      const { rows: silentOrders } = await pool.query(
        `
        SELECT o.*, a.display_name AS main_admin_name
        FROM orders o
        JOIN admins a ON a.telegram_id = o.main_admin_id
        WHERE o.status = 'active'
          AND o.temp_admin_id IS NULL
          AND o.last_client_message_at IS NOT NULL
          AND (o.last_admin_message_at IS NULL OR o.last_admin_message_at < o.last_client_message_at)
          AND o.last_client_message_at < NOW() - ($1 || ' hours')::interval
          AND o.quiet_notified_at IS NULL
          AND (o.wait_until IS NULL OR o.wait_until < NOW())
        `,
        [settings.quiet_hours]
      );

      for (const order of silentOrders) {
        if (settings.fallback_mode === "call") {
          const free = await getFreeAdmins(order.category, [Number(order.main_admin_id)]);
          if (free[0]) {
            const temp = free[0];
            await pool.query(
              `UPDATE orders SET temp_admin_id = $2, quiet_notified_at = NOW() WHERE id = $1`,
              [order.id, temp.telegram_id]
            );
            await ensureTempPin(Number(order.client_id), Number(temp.telegram_id));
            await bot.api
              .sendMessage(
                Number(order.client_id),
                `${order.main_admin_name} не отвечает, с вами ${temp.display_name}. ${order.main_admin_name} остаётся вашим админом.`
              )
              .catch(() => {});
            await sendAdminGreeting(bot, Number(order.client_id), Number(temp.telegram_id));
            if (order.group_chat_id && order.topic_id) {
              await bot.api
                .sendMessage(
                  Number(order.group_chat_id),
                  `🔄 Автоподмена (тишина > ${settings.quiet_hours} ч): подключён ${temp.tag}`,
                  { message_thread_id: Number(order.topic_id) }
                )
                .catch(() => {});
            }
            await emitEvent("fallback.assigned", "all", {
              orderId: order.id,
              clientId: order.client_id,
              tempAdminId: temp.telegram_id,
            });
          } else {
            await pool.query(
              `UPDATE orders SET status = 'calling', calls_sent = 0, quiet_notified_at = NOW() WHERE id = $1`,
              [order.id]
            );
            await sendCallPing(bot, Number(order.id));
          }
        } else {
          await pool.query(`UPDATE orders SET quiet_notified_at = NOW() WHERE id = $1`, [order.id]);
          const hoursSilent = Math.max(
            settings.quiet_hours,
            Math.floor((Date.now() - new Date(order.last_client_message_at).getTime()) / 3_600_000)
          );
          await emitEvent(
            "fallback.offered",
            "client",
            { orderId: order.id, adminName: order.main_admin_name, hoursSilent },
            order.client_id
          );
          await emitEvent("fallback.offered", "owner", {
            orderId: order.id,
            clientId: order.client_id,
            adminName: order.main_admin_name,
            hoursSilent,
          });
        }
      }

      const { rows: waited } = await pool.query(
        `
        SELECT o.id, o.client_id, a.display_name AS main_admin_name
        FROM orders o
        JOIN admins a ON a.telegram_id = o.main_admin_id
        WHERE o.status = 'active'
          AND o.temp_admin_id IS NULL
          AND o.wait_until IS NOT NULL
          AND o.wait_until <= NOW()
          AND o.wait_reminded = FALSE
        `
      );

      for (const w of waited) {
        await pool.query(`UPDATE orders SET wait_reminded = TRUE WHERE id = $1`, [w.id]);
        await bot.api
          .sendMessage(
            Number(w.client_id),
            `Прошли сутки, а ${w.main_admin_name} всё ещё не ответил(а). Если захотите, вы всегда можете взять временного админа в мини-приложении — мы больше не будем напоминать.`
          )
          .catch(() => {});
      }
    } catch (e) {
      console.error("[cron:quiet_hours] error:", e);
    }
  });

  // 3. Очистка просроченных 5-минутных кодов групп
  const groupsTask = cron.schedule("* * * * *", async () => {
    try {
      await pool.query(
        `UPDATE work_groups SET status = 'disconnected'
         WHERE status = 'pending' AND code_expires_at < NOW()`
      );
    } catch (e) {
      console.error("[cron:groups] error:", e);
    }
  });

  // 4. Ежедневный бэкап в 03:00
  const dailyBackup = cron.schedule("0 3 * * *", async () => {
    try {
      await runBackup(bot, "daily");
    } catch (e) {
      console.error("[cron:backup:daily] error:", e);
    }
  });

  // 5. Еженедельный бэкап в воскресенье в 04:00
  const weeklyBackup = cron.schedule("0 4 * * 0", async () => {
    try {
      await runBackup(bot, "weekly");
    } catch (e) {
      console.error("[cron:backup:weekly] error:", e);
    }
  });

  return () => {
    clearInterval(callTimer);
    quietTask.stop();
    groupsTask.stop();
    dailyBackup.stop();
    weeklyBackup.stop();
  };
}
