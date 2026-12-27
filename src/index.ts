import { Bot, InlineKeyboard } from "grammy";
import { config } from "./config.js";
import { pool, ensureSettings, emitEvent, logAudit } from "./db.js";
import { detectSelfHarm } from "./safety.js";
import { recordMutualMessage } from "./streak.js";
import {
  createOrderFlow,
  claimOrder,
  closeOrder,
  finalizeTopicWithRating,
} from "./orders.js";
import { startScheduler } from "./scheduler.js";
import { startHttpServer, startPgListener } from "./server.js";

const bot = new Bot(config.botToken);

// Ожидание следующего сообщения для команд /greeting, /bye, /post
const pendingCapture = new Map<
  number,
  { mode: "greeting" | "bye" | "post"; targetAdminId?: number }
>();

// Таймеры автоматического выхода из неподтверждённой группы (5 минут)
const pendingGroupLeaves = new Map<number, NodeJS.Timeout>();

async function upsertUser(from: { id: number; first_name?: string; username?: string }) {
  await pool.query(
    `
    INSERT INTO users (telegram_id, first_name, username)
    VALUES ($1, $2, $3)
    ON CONFLICT (telegram_id) DO UPDATE
    SET first_name = EXCLUDED.first_name,
        username = EXCLUDED.username
    `,
    [from.id, from.first_name ?? null, from.username ?? null]
  );
}

async function buildStartKeyboard(userId: number) {
  const { rows } = await pool.query<{ anonymous_mode: boolean }>(
    "SELECT anonymous_mode FROM users WHERE telegram_id = $1",
    [userId]
  );
  const anon = rows[0]?.anonymous_mode ?? true;

  return new InlineKeyboard()
    .text("Позвать админа", "order:chat")
    .text("Позвать таро", "order:tarot")
    .row()
    .text(anon ? "🙈 Анонимно: ВКЛ" : "👁 Анонимно: ВЫКЛ", "toggle:anon")
    .row()
    .webApp("Открыть Точку опоры", config.webappUrl);
}

// 1. /start
bot.command("start", async (ctx) => {
  if (ctx.chat.type !== "private" || !ctx.from) return;
  await upsertUser(ctx.from);

  // Проверка статуса Telegram Premium владельца при его визите
  const settings = await ensureSettings();
  if (ctx.from.id === Number(settings.owner_id)) {
    const hasPrem = Boolean((ctx.from as any).is_premium);
    await pool.query("UPDATE app_settings SET owner_has_premium = $1 WHERE id = 1", [hasPrem]);
  }

  const kb = await buildStartKeyboard(ctx.from.id);
  await ctx.reply(
    "Добро пожаловать в **Точку опоры** 🧡\n\nЗдесь можно позвать живого собеседника или расклад таро. Ваша личность скрыта по умолчанию.",
    { parse_mode: "Markdown", reply_markup: kb }
  );
});

// 2. Команда /close от клиента
bot.command("close", async (ctx) => {
  if (ctx.chat.type !== "private" || !ctx.from) return;
  const { rows } = await pool.query(
    `SELECT * FROM orders
     WHERE client_id = $1 AND status IN ('active', 'close_requested')
     LIMIT 1`,
    [ctx.from.id]
  );
  const order = rows[0];
  if (!order) {
    await ctx.reply("У вас сейчас нет активного диалога.");
    return;
  }

  await pool.query(
    `UPDATE orders SET status = 'close_requested', close_requested_at = NOW() WHERE id = $1`,
    [order.id]
  );

  const adminId = Number(order.temp_admin_id ?? order.main_admin_id);
  const kb = new InlineKeyboard()
    .text("Закрыть", `admin_close:${order.id}`)
    .text("Оставить", `admin_keep:${order.id}`);

  if (adminId) {
    await bot.api
      .sendMessage(adminId, `Клиент по заказу #${order.id} просит закрыть диалог.`, {
        reply_markup: kb,
      })
      .catch(() => {});
  }

  await ctx.reply("Запрос на завершение отправлен вашему админу. Как только он подтвердит, диалог закроется.");
  await emitEvent("order.close_requested", "admin", { orderId: order.id }, adminId);
});

// 3. Команда /chats для админа в личке бота
bot.command("chats", async (ctx) => {
  if (ctx.chat.type !== "private" || !ctx.from) return;
  const { rows: isAdm } = await pool.query(
    "SELECT 1 FROM admins WHERE telegram_id = $1 AND is_active = TRUE",
    [ctx.from.id]
  );
  if (!isAdm[0]) return;

  const { rows: orders } = await pool.query(
    `SELECT o.id, o.status, o.is_anonymous, u.first_name
     FROM orders o
     JOIN users u ON u.telegram_id = o.client_id
     WHERE (o.main_admin_id = $1 OR o.temp_admin_id = $1)
       AND o.status IN ('active', 'close_requested')
     ORDER BY CASE WHEN o.status = 'close_requested' THEN 0 ELSE 1 END, o.updated_at DESC`,
    [ctx.from.id]
  );

  if (orders.length === 0) {
    await ctx.reply("Сейчас у вас нет активных чатов.");
    return;
  }

  const kb = new InlineKeyboard();
  const lines = ["Ваши активные чаты:"];
  for (const o of orders) {
    const label = o.is_anonymous ? `Аноним #${o.id}` : `${o.first_name ?? "Клиент"} #${o.id}`;
    lines.push(`• ${label}${o.status === "close_requested" ? " — 🟠 просит закрыть" : ""}`);
    kb.text(`Закрыть #${o.id}`, `admin_close:${o.id}`).row();
  }
  await ctx.reply(lines.join("\n"), { reply_markup: kb });
});

// 4. Команды владельца: /greeting, /bye, /cast, /post
bot.command("greeting", async (ctx) => {
  if (ctx.chat.type !== "private" || !ctx.from) return;
  const settings = await ensureSettings();
  const isOwner = ctx.from.id === Number(settings.owner_id);
  const arg = ctx.match?.trim();

  let targetAdminId: number | undefined;
  if (isOwner && arg) {
    const tag = arg.startsWith("@") ? arg : `@${arg}`;
    const { rows } = await pool.query("SELECT telegram_id FROM admins WHERE tag = $1", [tag]);
    if (!rows[0]) {
      await ctx.reply(`Админ с тегом ${tag} не найден.`);
      return;
    }
    targetAdminId = Number(rows[0].telegram_id);
  } else {
    const { rows } = await pool.query("SELECT telegram_id FROM admins WHERE telegram_id = $1 AND is_active = TRUE", [ctx.from.id]);
    if (!rows[0] && !isOwner) {
      await ctx.reply("Команда доступна только владельцу или админу команды.");
      return;
    }
    targetAdminId = rows[0] ? Number(rows[0].telegram_id) : undefined;
  }

  if (!targetAdminId) {
    await ctx.reply("Укажите тег админа: /greeting @opora_rina");
    return;
  }

  pendingCapture.set(ctx.from.id, { mode: "greeting", targetAdminId });
  await ctx.reply("Отправьте следующим сообщением пост приветствия (текст, премиум-эмодзи, фото или видео) — сохраню один в один.");
});

bot.command("bye", async (ctx) => {
  if (ctx.chat.type !== "private" || !ctx.from) return;
  const settings = await ensureSettings();
  if (ctx.from.id !== Number(settings.owner_id)) {
    await ctx.reply("Команда доступна только владельцу.");
    return;
  }
  pendingCapture.set(ctx.from.id, { mode: "bye" });
  await ctx.reply("Отправьте пост прощания. Используйте {admin_name} для подстановки имени админа.");
});

bot.command("post", async (ctx) => {
  if (ctx.chat.type !== "private" || !ctx.from) return;
  const settings = await ensureSettings();
  if (ctx.from.id !== Number(settings.owner_id)) {
    await ctx.reply("Команда доступна только владельцу.");
    return;
  }
  pendingCapture.set(ctx.from.id, { mode: "post" });
  await ctx.reply("Отправьте сообщение, которое нужно опубликовать и закрепить в канале проекта.");
});

bot.command("cast", async (ctx) => {
  if (ctx.chat.type !== "private" || !ctx.from) return;
  const settings = await ensureSettings();
  if (ctx.from.id !== Number(settings.owner_id)) {
    await ctx.reply("Команда доступна только владельцу.");
    return;
  }

  const raw = (ctx.match ?? "").trim();
  const [audience, ...rest] = raw.split(/\s+/);
  const text = rest.join(" ").trim();

  if (!["all", "streak", "admins"].includes(audience) || !text) {
    await ctx.reply("Формат: /cast all|streak|admins Текст рассылки\nКартинку можно приложить, ответив этой командой на фото.");
    return;
  }

  const replyPhoto = ctx.message?.reply_to_message?.photo;
  const photoFileId = replyPhoto ? replyPhoto[replyPhoto.length - 1].file_id : null;

  let recipients: number[] = [];
  if (audience === "all") {
    const { rows } = await pool.query("SELECT telegram_id FROM users WHERE is_banned = FALSE");
    recipients = rows.map((r) => Number(r.telegram_id));
  } else if (audience === "streak") {
    const { rows } = await pool.query("SELECT DISTINCT client_id AS telegram_id FROM streaks WHERE current_days > 0");
    recipients = rows.map((r) => Number(r.telegram_id));
  } else if (audience === "admins") {
    const { rows } = await pool.query("SELECT telegram_id FROM admins WHERE is_active = TRUE");
    recipients = rows.map((r) => Number(r.telegram_id));
  }

  await ctx.reply(`Запускаю рассылку (${audience}) на ${recipients.length} получателей...`);

  let sent = 0;
  let failed = 0;
  for (const uid of recipients) {
    try {
      if (photoFileId) {
        await bot.api.sendPhoto(uid, photoFileId, { caption: text });
      } else {
        await bot.api.sendMessage(uid, text);
      }
      sent++;
    } catch {
      failed++;
    }
    // Ограничение 20 сообщений/сек (50 мс)
    await new Promise((r) => setTimeout(r, 50));
  }

  await logAudit(ctx.from.id, "owner", "broadcast.sent", "cast", audience, { sent, failed });
  await ctx.reply(`Рассылка завершена.\nУспешно: ${sent}\nНе удалось: ${failed}`);
});

// 5. /ban и /unban от владельца в теме рабочей группы (работает по ID или номеру заказа для анонимов)
bot.command(["ban", "unban"], async (ctx) => {
  if (!ctx.from) return;
  const settings = await ensureSettings();
  if (ctx.from.id !== Number(settings.owner_id)) return;

  const isBan = ctx.message?.text?.startsWith("/ban");
  const arg = ctx.match?.trim();

  let targetClientId: number | null = null;
  if (arg && /^\d+$/.test(arg)) {
    const num = Number(arg);
    const { rows: byOrder } = await pool.query("SELECT client_id FROM orders WHERE id = $1", [num]);
    targetClientId = byOrder[0] ? Number(byOrder[0].client_id) : num;
  } else if (ctx.message?.message_thread_id) {
    const { rows: byTopic } = await pool.query(
      "SELECT client_id FROM orders WHERE group_chat_id = $1 AND topic_id = $2 ORDER BY id DESC LIMIT 1",
      [ctx.chat.id, ctx.message.message_thread_id]
    );
    if (byTopic[0]) targetClientId = Number(byTopic[0].client_id);
  }

  if (!targetClientId) {
    await ctx.reply("Укажите ID клиента или номер заказа, либо отправьте команду внутри активной темы.");
    return;
  }

  await pool.query(
    `UPDATE users SET is_banned = $2, banned_at = CASE WHEN $2 THEN NOW() ELSE NULL END WHERE telegram_id = $1`,
    [targetClientId, isBan]
  );

  await logAudit(ctx.from.id, "owner", isBan ? "client.ban" : "client.unban", "user", targetClientId);
  await ctx.reply(isBan ? "Клиент заблокирован." : "Клиент разблокирован.");
});

// 6. Callback-кнопки
bot.on("callback_query:data", async (ctx) => {
  const data = ctx.callbackQuery.data;
  const from = ctx.from;

  if (data === "toggle:anon") {
    await upsertUser(from);
    await pool.query("UPDATE users SET anonymous_mode = NOT anonymous_mode WHERE telegram_id = $1", [from.id]);
    const kb = await buildStartKeyboard(from.id);
    await ctx.editMessageReplyMarkup({ reply_markup: kb }).catch(() => {});
    await ctx.answerCallbackQuery("Режим анонимности обновлён");
    return;
  }

  if (data === "order:chat" || data === "order:tarot") {
    await upsertUser(from);
    const category = data === "order:tarot" ? "tarot" : "chat";
    try {
      await createOrderFlow(bot, { clientId: from.id, category });
      await ctx.answerCallbackQuery("Заказ создан");
    } catch (e: any) {
      await ctx.answerCallbackQuery({ text: e?.message ?? "Ошибка создания заказа", show_alert: true });
    }
    return;
  }

  if (data.startsWith("claim_order:")) {
    const orderId = Number(data.split(":")[1]);
    const res = await claimOrder(bot, orderId, from.id);
    await ctx.answerCallbackQuery({ text: res.message, show_alert: !res.ok });
    return;
  }

  if (data.startsWith("admin_close:")) {
    const orderId = Number(data.split(":")[1]);
    await closeOrder(bot, orderId, from.id);
    await ctx.answerCallbackQuery("Диалог закрыт");
    await ctx.editMessageText(`Диалог #${orderId} закрыт.`).catch(() => {});
    return;
  }

  if (data.startsWith("admin_keep:")) {
    const orderId = Number(data.split(":")[1]);
    await pool.query(`UPDATE orders SET status = 'active' WHERE id = $1 AND status = 'close_requested'`, [orderId]);
    await ctx.answerCallbackQuery("Диалог оставлен открытым");
    await ctx.editMessageText(`Диалог #${orderId} продолжен.`).catch(() => {});
    return;
  }

  await ctx.answerCallbackQuery();
});

// 7. Добавление бота в группу — если за 5 минут не пришёл секретный код, бот выходит сам
bot.on("my_chat_member", async (ctx) => {
  const chat = ctx.chat;
  if (chat.type !== "supergroup" && chat.type !== "group") return;
  const newStatus = ctx.myChatMember.new_chat_member.status;

  if (newStatus === "member" || newStatus === "administrator") {
    const { rows } = await pool.query(
      "SELECT id FROM work_groups WHERE chat_id = $1 AND status = 'active'",
      [chat.id]
    );
    if (rows[0]) return;

    await bot.api
      .sendMessage(chat.id, "Отправьте сюда секретный код подключения из панели владельца в течение 5 минут, иначе я автоматически выйду.")
      .catch(() => {});

    const timer = setTimeout(async () => {
      const check = await pool.query(
        "SELECT id FROM work_groups WHERE chat_id = $1 AND status = 'active'",
        [chat.id]
      );
      if (!check.rows[0]) {
        await bot.api.leaveChat(chat.id).catch(() => {});
      }
      pendingGroupLeaves.delete(chat.id);
    }, 5 * 60_000);

    pendingGroupLeaves.set(chat.id, timer);
  }
});

// 8. Сообщения (захват /greeting|/bye|/post, коды групп, отзывы и двусторонняя пересылка)
bot.on("message", async (ctx) => {
  if (!ctx.from) return;

  // А) Личные сообщения бота
  if (ctx.chat.type === "private") {
    const capture = pendingCapture.get(ctx.from.id);
    if (capture) {
      pendingCapture.delete(ctx.from.id);
      const settings = await ensureSettings();
      const storageId = Number(settings.storage_channel_id ?? config.storageChannelId);

      const text = ctx.message.text ?? ctx.message.caption ?? null;
      const entities = ctx.message.entities ?? ctx.message.caption_entities ?? null;
      let mediaType: string | null = null;
      let fileId: string | null = null;

      if (ctx.message.photo) {
        mediaType = "photo";
        fileId = ctx.message.photo[ctx.message.photo.length - 1].file_id;
      } else if (ctx.message.video) {
        mediaType = "video";
        fileId = ctx.message.video.file_id;
      } else if (ctx.message.animation) {
        mediaType = "animation";
        fileId = ctx.message.animation.file_id;
      } else if (ctx.message.document) {
        mediaType = "document";
        fileId = ctx.message.document.file_id;
      }

      if (capture.mode === "post") {
        const projId = Number(settings.project_channel_id ?? config.projectChannelId);
        if (!projId) {
          await ctx.reply("Не задан PROJECT_CHANNEL_ID.");
          return;
        }
        const copied = await bot.api.copyMessage(projId, ctx.chat.id, ctx.message.message_id);
        await bot.api.pinChatMessage(projId, copied.message_id).catch(() => {});
        await logAudit(ctx.from.id, "owner", "channel.post", "channel", projId);
        await ctx.reply("Объявление опубликовано и закреплено в канале проекта.");
        return;
      }

      let storedMsgId: number | null = null;
      if (storageId) {
        const copied = await bot.api.copyMessage(storageId, ctx.chat.id, ctx.message.message_id);
        storedMsgId = copied.message_id;
      }

      if (capture.mode === "greeting" && capture.targetAdminId) {
        await pool.query(
          `UPDATE admins
           SET greeting_message_id = $2,
               greeting_text = $3,
               greeting_entities = $4::jsonb,
               greeting_media_type = $5,
               greeting_file_id = $6
           WHERE telegram_id = $1`,
          [capture.targetAdminId, storedMsgId, text, entities ? JSON.stringify(entities) : null, mediaType, fileId]
        );
        await logAudit(ctx.from.id, "owner", "greeting.updated", "admin", capture.targetAdminId);
        await ctx.reply("Пост приветствия сохранён один в один.");
        return;
      }

      if (capture.mode === "bye") {
        await pool.query(
          `UPDATE app_settings
           SET bye_template_message_id = $1,
               bye_template_text = $2,
               bye_template_entities = $3::jsonb,
               bye_template_media_type = $4,
               bye_template_file_id = $5
           WHERE id = 1`,
          [storedMsgId, text, entities ? JSON.stringify(entities) : null, mediaType, fileId]
        );
        await logAudit(ctx.from.id, "owner", "bye.updated", "settings", 1);
        await ctx.reply("Пост прощания сохранён.");
        return;
      }
      return;
    }

    // Проверяем, ждём ли текстовый отзыв после оценки
    const { rows: reviewOrders } = await pool.query(
      `SELECT id FROM orders
       WHERE client_id = $1 AND status = 'closed' AND awaiting_review = TRUE
       ORDER BY closed_at DESC LIMIT 1`,
      [ctx.from.id]
    );
    if (reviewOrders[0] && ctx.message.text && !ctx.message.text.startsWith("/")) {
      const orderId = Number(reviewOrders[0].id);
      const { rows: hasRating } = await pool.query(
        "SELECT id FROM order_ratings WHERE order_id = $1 LIMIT 1",
        [orderId]
      );
      if (hasRating[0]) {
        await pool.query(
          `UPDATE order_ratings SET review_text = $2 WHERE order_id = $1`,
          [orderId, ctx.message.text.slice(0, 1000)]
        );
        await pool.query(`UPDATE orders SET awaiting_review = FALSE WHERE id = $1`, [orderId]);
        await ctx.reply("Спасибо за ваш отзыв! Он помогает нам становиться лучше 🧡");
        await finalizeTopicWithRating(bot, orderId);
        await emitEvent("order.rated", "owner", { orderId });
        return;
      }
    }

    // Активный диалог клиента -> пересылаем в тему группы (без раскрытия профиля)
    const { rows: activeOrders } = await pool.query(
      `SELECT * FROM orders
       WHERE client_id = $1 AND status IN ('active', 'close_requested', 'calling', 'queued')
       ORDER BY id DESC LIMIT 1`,
      [ctx.from.id]
    );
    const order = activeOrders[0];
    if (!order || !order.group_chat_id || !order.topic_id) return;

    const preview = (ctx.message.text ?? ctx.message.caption ?? "[Медиа]").slice(0, 120);

    // Проверка на самоповреждение (п. 12 ТЗ)
    if (detectSelfHarm(ctx.message.text ?? ctx.message.caption)) {
      await ctx.reply(config.crisisHelpText);
      await pool.query(`UPDATE orders SET self_harm_flagged = TRUE WHERE id = $1`, [order.id]);

      const { rows: allAdmins } = await pool.query(
        "SELECT tag FROM admins WHERE is_active = TRUE"
      );
      const allTags = allAdmins.map((a) => a.tag).join(" ");
      await bot.api
        .sendMessage(
          Number(order.group_chat_id),
          `🚨 СРОЧНО! Клиент по заказу #${order.id} написал о возможном самоповреждении. Вся смена: ${allTags}`,
          { message_thread_id: Number(order.topic_id) }
        )
        .catch(() => {});
    }

    await bot.api.copyMessage(Number(order.group_chat_id), ctx.chat.id, ctx.message.message_id, {
      message_thread_id: Number(order.topic_id),
    });

    await pool.query(
      `UPDATE orders
       SET last_client_message_at = NOW(),
           last_message_preview = $2,
           quiet_notified_at = NULL
       WHERE id = $1`,
      [order.id, preview]
    );

    const activeAdminId = Number(order.temp_admin_id ?? order.main_admin_id);
    if (activeAdminId) {
      await recordMutualMessage(ctx.from.id, activeAdminId, "client");
    }
    return;
  }

  // Б) Сообщения в рабочей супергруппе
  if (ctx.chat.type === "supergroup" || ctx.chat.type === "group") {
    // 1. Проверка кода подключения группы (OPORA-XXXXXX)
    const msgText = ctx.message.text?.trim() ?? "";
    if (/^OPORA-[A-Z0-9]{6}$/i.test(msgText)) {
      const code = msgText.toUpperCase();
      const { rows } = await pool.query(
        `SELECT * FROM work_groups
         WHERE connect_code = $1 AND status = 'pending' AND code_expires_at > NOW()`,
        [code]
      );
      if (rows[0]) {
        await pool.query(
          `UPDATE work_groups
           SET chat_id = $2, title = $3, status = 'active', connected_at = NOW(), connect_code = NULL
           WHERE id = $1`,
          [rows[0].id, ctx.chat.id, ctx.chat.title ?? "Рабочая группа"]
        );
        const timer = pendingGroupLeaves.get(ctx.chat.id);
        if (timer) {
          clearTimeout(timer);
          pendingGroupLeaves.delete(ctx.chat.id);
        }
        await ctx.reply("✅ Группа успешно подключена к Точке опоры!");
        await emitEvent("group.updated", "owner", { groupId: rows[0].id, chatId: ctx.chat.id, status: "active" });
      }
      return;
    }

    // 2. Пересылка ответа админа из темы форума клиенту
    const topicId = ctx.message.message_thread_id;
    if (!topicId || ctx.from.is_bot) return;
    if (msgText.startsWith("/")) return;

    const { rows: adm } = await pool.query(
      "SELECT telegram_id FROM admins WHERE telegram_id = $1 AND is_active = TRUE",
      [ctx.from.id]
    );
    if (!adm[0]) return;

    const { rows: orders } = await pool.query(
      `SELECT * FROM orders
       WHERE group_chat_id = $1 AND topic_id = $2 AND status IN ('active', 'close_requested')
       ORDER BY id DESC LIMIT 1`,
      [ctx.chat.id, topicId]
    );
    const order = orders[0];
    if (!order) return;

    await bot.api.copyMessage(Number(order.client_id), ctx.chat.id, ctx.message.message_id);

    await pool.query(
      `UPDATE orders
       SET last_admin_message_at = NOW(),
           quiet_notified_at = NULL,
           wait_until = NULL,
           wait_reminded = FALSE
       WHERE id = $1`,
      [order.id]
    );

    await recordMutualMessage(Number(order.client_id), ctx.from.id, "admin");
  }
});

bot.catch((err) => {
  console.error("[bot] Ошибка обработки апдейта:", err);
});

async function bootstrap() {
  await ensureSettings();
  await startPgListener();
  startHttpServer(bot);
  startScheduler(bot);

  if (config.botMode === "webhook" && config.webhookUrl) {
    await bot.api.setWebhook(config.webhookUrl, {
      secret_token: config.webhookSecret || undefined,
    });
    console.log(`[bot] Webhook установлен: ${config.webhookUrl}`);
  } else {
    await bot.api.deleteWebhook().catch(() => {});
    console.log("[bot] Запуск в режиме long polling...");
    await bot.start();
  }
}

bootstrap().catch((err) => {
  console.error("[bootstrap] Критическая ошибка:", err);
  process.exit(1);
});
