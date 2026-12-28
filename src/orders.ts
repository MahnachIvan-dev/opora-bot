import { Bot, InlineKeyboard } from "grammy";
import { config } from "./config.js";
import { pool, ensureSettings, ensureOwnerAdminRow, emitEvent, logAudit } from "./db.js";
import { getClientBestStreak } from "./streak.js";

export function buildOperatorMessage(text: string) {
  const prefix = "Оператор ";
  const emoji = "✨";
  const suffix = ` Weriti\n\n${text}`;
  const full = `${prefix}${emoji}${suffix}`;

  const entities: any[] = [
    { type: "bold", offset: 0, length: prefix.length + emoji.length + " Weriti".length },
  ];

  if (config.operatorCustomEmojiId) {
    entities.push({
      type: "custom_emoji",
      offset: prefix.length,
      length: emoji.length,
      custom_emoji_id: config.operatorCustomEmojiId,
    });
  }

  return { text: full, entities };
}

export async function sendAdminGreeting(bot: Bot, clientId: number, adminId: number) {
  const { rows } = await pool.query("SELECT * FROM admins WHERE telegram_id = $1", [adminId]);
  const admin = rows[0];
  if (!admin) return;

  const settings = await ensureSettings();

  if (admin.greeting_message_id && settings.storage_channel_id) {
    try {
      await bot.api.copyMessage(clientId, Number(settings.storage_channel_id), Number(admin.greeting_message_id));
      return;
    } catch (e) {
      console.error("[greeting] copyMessage fallback:", e);
    }
  }

  if (admin.greeting_file_id && admin.greeting_media_type === "photo") {
    await bot.api.sendPhoto(clientId, admin.greeting_file_id, {
      caption: admin.greeting_text ?? `Привет, я ${admin.display_name}.`,
      caption_entities: admin.greeting_entities ?? undefined,
    });
    return;
  }
  if (admin.greeting_file_id && admin.greeting_media_type === "video") {
    await bot.api.sendVideo(clientId, admin.greeting_file_id, {
      caption: admin.greeting_text ?? `Привет, я ${admin.display_name}.`,
      caption_entities: admin.greeting_entities ?? undefined,
    });
    return;
  }

  await bot.api.sendMessage(
    clientId,
    admin.greeting_text ?? `Привет, я ${admin.display_name}. Расскажи, что у тебя на душе?`,
    { entities: admin.greeting_entities ?? undefined }
  );
}

export async function sendFarewellAndRateButton(bot: Bot, orderId: number, clientId: number, adminId: number) {
  const settings = await ensureSettings();
  const { rows } = await pool.query("SELECT display_name FROM admins WHERE telegram_id = $1", [adminId]);
  const adminName = rows[0]?.display_name ?? "Админ";

  const rawText =
    settings.bye_template_text ??
    "Спасибо за разговор! С вами был(а) {admin_name}. Оцените общение по кнопке ниже.";
  const text = rawText.replaceAll("{admin_name}", adminName);

  const kb = config.webappUrl.startsWith("https://")
    ? new InlineKeyboard().webApp("⭐ Поставить оценку", `${config.webappUrl}/?tab=rate&orderId=${orderId}`)
    : undefined;

  if (settings.bye_template_file_id && settings.bye_template_media_type === "photo") {
    await bot.api.sendPhoto(clientId, settings.bye_template_file_id, { caption: text, reply_markup: kb });
    return;
  }
  if (settings.bye_template_file_id && settings.bye_template_media_type === "video") {
    await bot.api.sendVideo(clientId, settings.bye_template_file_id, { caption: text, reply_markup: kb });
    return;
  }

  await bot.api.sendMessage(clientId, text, { reply_markup: kb });
}

export async function pickWorkGroup(category: "chat" | "tarot"): Promise<number | null> {
  const { rows } = await pool.query<{ chat_id: string }>(
    `
    SELECT chat_id FROM work_groups
    WHERE status = 'active' AND chat_id IS NOT NULL
      AND (category = $1 OR category = 'all')
    ORDER BY CASE WHEN category = $1 THEN 0 ELSE 1 END, connected_at ASC
    LIMIT 1
    `,
    [category]
  );
  return rows[0] ? Number(rows[0].chat_id) : null;
}

export async function getFreeAdmins(category: "chat" | "tarot", excludeAdminIds: number[] = []) {
  const { rows } = await pool.query(
    `
    SELECT a.telegram_id, a.display_name, a.tag, a.max_clients,
           (
             SELECT COUNT(*)::int FROM orders o
             WHERE o.status IN ('active', 'close_requested')
               AND (o.main_admin_id = a.telegram_id OR o.temp_admin_id = a.telegram_id)
           ) AS current_load
    FROM admins a
    WHERE a.is_active = TRUE
      AND a.category = $1
      AND NOT EXISTS (
        SELECT 1 FROM admin_vacations v
        WHERE v.admin_id = a.telegram_id
          AND v.vacation_date = CURRENT_DATE
          AND v.status = 'approved'
      )
      AND NOT (a.telegram_id = ANY($2::bigint[]))
    ORDER BY current_load ASC, a.created_at ASC
    `,
    [category, excludeAdminIds]
  );

  return rows.filter((r) => Number(r.current_load) < Number(r.max_clients));
}

export async function isAdminBusy(adminId: number): Promise<boolean> {
  const { rows } = await pool.query(
    `
    SELECT a.max_clients,
      (
        SELECT COUNT(*)::int FROM orders o
        WHERE o.status IN ('active', 'close_requested')
          AND (o.main_admin_id = a.telegram_id OR o.temp_admin_id = a.telegram_id)
      ) AS current_load,
      EXISTS (
        SELECT 1 FROM admin_vacations v
        WHERE v.admin_id = a.telegram_id
          AND v.vacation_date = CURRENT_DATE
          AND v.status = 'approved'
      ) AS on_vacation
    FROM admins a WHERE a.telegram_id = $1 AND a.is_active = TRUE
    `,
    [adminId]
  );
  if (!rows[0]) return true;
  return Boolean(rows[0].on_vacation) || Number(rows[0].current_load) >= Number(rows[0].max_clients);
}

export function buildActiveTopicKeyboard(orderId: number) {
  return new InlineKeyboard()
    .text("✅ Закрыть заказ", `admin_close:${orderId}`)
    .text("🔄 Вернуть в созыв", `return_order:${orderId}`);
}

export async function createOrderFlow(
  bot: Bot,
  params: {
    clientId: number;
    category: "chat" | "tarot";
    requestedAdminId?: number | null;
    isDirect?: boolean;
    notifyClient?: boolean;
  }
) {
  const { clientId, category, requestedAdminId = null, isDirect = false, notifyClient = true } = params;

  const { rows: userRows } = await pool.query("SELECT * FROM users WHERE telegram_id = $1", [clientId]);
  const user = userRows[0];
  if (!user) throw new Error("Пользователь не найден");
  if (user.is_banned) throw new Error("Вы заблокированы и не можете создавать заказы.");

  const { rows: existing } = await pool.query(
    `SELECT * FROM orders WHERE client_id = $1 AND status IN ('queued', 'calling', 'active', 'close_requested') LIMIT 1`,
    [clientId]
  );
  if (existing[0]) {
    if (notifyClient) {
      await bot.api
        .sendMessage(clientId, "У вас уже есть активный диалог — просто пишите сюда, сообщения сразу уходят собеседнику.")
        .catch(() => {});
    }
    return existing[0];
  }

  const settings = await ensureSettings();
  const bestStreak = await getClientBestStreak(clientId);
  const isPriority = bestStreak >= 3;
  const isGolden = bestStreak >= 30;
  const isAnonymous = Boolean(user.anonymous_mode);

  const { rows: mainRows } = await pool.query(
    `SELECT ca.admin_id, a.display_name, a.tag, a.category
     FROM client_admins ca
     JOIN admins a ON a.telegram_id = ca.admin_id AND a.is_active = TRUE
     WHERE ca.client_id = $1 AND ca.role = 'main' AND ca.active = TRUE
     LIMIT 1`,
    [clientId]
  );
  const pinnedMain = mainRows[0] ?? null;

  const groupChatId = await pickWorkGroup(category);
  if (!groupChatId) {
    throw new Error("Нет подключённой рабочей группы админов. Владельцу нужно подключить группу во вкладке «Группы».");
  }

  let assignedMainId: number | null = null;
  let assignedTempId: number | null = null;
  let initialStatus: "calling" | "active" = "calling";
  let topicTitle = `Заказ • ${category === "tarot" ? "Таро" : "Общение"}`;

  if (isDirect && requestedAdminId) {
    const { rows: targetRows } = await pool.query(
      "SELECT telegram_id, display_name, tag FROM admins WHERE telegram_id = $1 AND is_active = TRUE",
      [requestedAdminId]
    );
    if (targetRows[0]) {
      assignedMainId = Number(targetRows[0].telegram_id);
      initialStatus = "active";
      topicTitle = isGolden ? `⭐ ${targetRows[0].tag}` : targetRows[0].tag;
    }
  } else if (pinnedMain && pinnedMain.category === category && !requestedAdminId) {
    const busy = await isAdminBusy(Number(pinnedMain.admin_id));
    if (!busy) {
      assignedMainId = Number(pinnedMain.admin_id);
      initialStatus = "active";
      topicTitle = isGolden ? `⭐ ${pinnedMain.tag}` : pinnedMain.tag;
    } else {
      assignedMainId = Number(pinnedMain.admin_id);
      const freeTemps = await getFreeAdmins(category, [assignedMainId]);
      if (freeTemps[0]) {
        assignedTempId = Number(freeTemps[0].telegram_id);
        initialStatus = "active";
        topicTitle = isGolden ? `⭐ ${freeTemps[0].tag} (подмена)` : `${freeTemps[0].tag} (подмена)`;
        await ensureTempPin(clientId, assignedTempId);
      }
    }
  } else if (settings.call_mode === "choose" && requestedAdminId) {
    const { rows: reqAdm } = await pool.query(
      "SELECT tag FROM admins WHERE telegram_id = $1 AND is_active = TRUE",
      [requestedAdminId]
    );
    if (reqAdm[0]) {
      topicTitle = isGolden ? `⭐ ${reqAdm[0].tag}` : reqAdm[0].tag;
    }
  }

  const { rows: inserted } = await pool.query(
    `
    INSERT INTO orders (
      client_id, category, is_anonymous, status,
      main_admin_id, temp_admin_id, requested_admin_id,
      is_direct, is_priority, is_golden_topic, group_chat_id,
      claimed_at
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
    RETURNING *;
    `,
    [
      clientId,
      category,
      isAnonymous,
      initialStatus,
      assignedMainId,
      assignedTempId,
      requestedAdminId,
      isDirect,
      isPriority,
      isGolden,
      groupChatId,
      initialStatus === "active" ? new Date() : null,
    ]
  );
  const order = inserted[0];

  const topic = await bot.api.createForumTopic(groupChatId, `#${order.id} ${topicTitle}`.slice(0, 120));
  const topicId = topic.message_thread_id;

  const clientInfo = isAnonymous
    ? `Аноним #${order.id}`
    : `${user.first_name ?? "Клиент"} (ID: ${user.telegram_id}${user.username ? `, @${user.username}` : ""})`;

  const cardText = [
    `📌 Заказ #${order.id}${isPriority ? " 🔥 (Ранний созыв)" : ""}${isGolden ? " ⭐ (Золотая тема)" : ""}`,
    `Категория: ${category === "tarot" ? "Таро" : "Общение"}`,
    `Клиент: ${clientInfo}`,
    assignedTempId ? `Режим: Подмена (основной занят)` : isDirect ? `Режим: Прямое обращение к своему админу` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const cardKb =
    initialStatus === "active"
      ? buildActiveTopicKeyboard(Number(order.id))
      : new InlineKeyboard().text("✋ Взять заказ", `claim_order:${order.id}`);

  const cardMsg = await bot.api.sendMessage(groupChatId, cardText, {
    message_thread_id: topicId,
    reply_markup: cardKb,
  });

  await bot.api.pinChatMessage(groupChatId, cardMsg.message_id).catch(() => {});

  await pool.query(
    `UPDATE orders SET topic_id = $2, card_message_id = $3 WHERE id = $1`,
    [order.id, topicId, cardMsg.message_id]
  );

  if (notifyClient) {
    const opMsg = buildOperatorMessage("Здравствуйте! Ожидайте, сейчас мы подберём вам админа.");
    await bot.api.sendMessage(clientId, opMsg.text, { entities: opMsg.entities }).catch(() => {});
  }

  if (initialStatus === "active") {
    const activeAdminId = assignedTempId ?? assignedMainId!;
    if (assignedTempId && pinnedMain) {
      const { rows: tempRow } = await pool.query("SELECT display_name FROM admins WHERE telegram_id = $1", [assignedTempId]);
      await bot.api
        .sendMessage(
          clientId,
          `${pinnedMain.display_name} сейчас занят(а), с вами на подмене ${tempRow[0]?.display_name ?? "временный админ"}. ${pinnedMain.display_name} остаётся вашим основным админом.`
        )
        .catch(() => {});
    }
    await sendAdminGreeting(bot, clientId, activeAdminId);
    await bot.api.sendMessage(groupChatId, "Заказ закреплён автоматически, можно общаться.", {
      message_thread_id: topicId,
    });
  } else {
    await sendCallPing(bot, order.id);
  }

  await emitEvent("order.created", "all", { orderId: order.id, category, status: initialStatus });
  return { ...order, topic_id: topicId };
}

export async function ensureTempPin(clientId: number, tempAdminId: number) {
  const { rows: activeTemps } = await pool.query(
    `SELECT id, admin_id FROM client_admins
     WHERE client_id = $1 AND role = 'temp' AND active = TRUE
     ORDER BY created_at ASC`,
    [clientId]
  );

  if (activeTemps.some((t) => Number(t.admin_id) === tempAdminId)) return;

  if (activeTemps.length >= 2) {
    await pool.query(
      `UPDATE client_admins SET active = FALSE, deactivated_at = NOW() WHERE id = $1`,
      [activeTemps[0].id]
    );
  }

  await pool.query(
    `INSERT INTO client_admins (client_id, admin_id, role, active)
     VALUES ($1, $2, 'temp', TRUE)
     ON CONFLICT DO NOTHING`,
    [clientId, tempAdminId]
  );
}

export async function sendCallPing(bot: Bot, orderId: number) {
  const settings = await ensureSettings();
  const { rows } = await pool.query("SELECT * FROM orders WHERE id = $1", [orderId]);
  const order = rows[0];
  if (!order || order.status !== "calling" || !order.group_chat_id) return;

  const nextCall = Number(order.calls_sent) + 1;
  if (nextCall > settings.call_count) {
    await pool.query(`UPDATE orders SET status = 'queued' WHERE id = $1`, [orderId]);
    await bot.api
      .sendMessage(
        Number(order.client_id),
        "Сейчас все админы заняты. Ваш заказ остался в очереди — как только кто-то освободится, мы сразу подключим его."
      )
      .catch(() => {});
    await emitEvent("order.updated", "all", { orderId, status: "queued" });
    return;
  }

  let tags: string[] = [];
  if ((settings.call_mode === "choose" || order.requested_admin_id) && order.requested_admin_id) {
    const { rows: reqAdm } = await pool.query(
      "SELECT tag FROM admins WHERE telegram_id = $1 AND is_active = TRUE",
      [order.requested_admin_id]
    );
    if (reqAdm[0]) tags = [reqAdm[0].tag];
  } else {
    const exclude = order.main_admin_id ? [Number(order.main_admin_id)] : [];
    const free = await getFreeAdmins(order.category, exclude);
    tags = free.map((a) => a.tag);
  }

  const intervalLabel =
    settings.call_interval_sec >= 60
      ? `${Math.round(settings.call_interval_sec / 60)} мин`
      : `${settings.call_interval_sec} сек`;

  const pingText =
    tags.length > 0
      ? `🔔 Созыв ${nextCall}/${settings.call_count} (интервал ${intervalLabel}) · Заказ #${order.id} (${order.category === "tarot" ? "Таро" : "Общение"})\n${tags.join(" ")}`
      : `🔔 Созыв ${nextCall}/${settings.call_count} · Заказ #${order.id} (${order.category === "tarot" ? "Таро" : "Общение"}) — свободных админов нет, но владелец или любой свободный может взять.`;

  const kb = new InlineKeyboard().text("✋ Взять заказ", `claim_order:${order.id}`);

  await bot.api.sendMessage(Number(order.group_chat_id), pingText, { reply_markup: kb }).catch((e) => {
    console.error("[callPing] error:", e);
  });

  await pool.query(
    `UPDATE orders SET calls_sent = $2, last_call_at = NOW() WHERE id = $1`,
    [orderId, nextCall]
  );
}

export async function claimOrder(
  bot: Bot,
  orderId: number,
  actorId: number,
  actorFrom?: { first_name?: string; username?: string }
): Promise<{ ok: boolean; message: string; adminTag?: string }> {
  const settings = await ensureSettings();
  const isOwner = Number(settings.owner_id) === actorId;

  // Владелец всегда может брать заказы — при необходимости автоматически создаём его профиль в admins
  if (isOwner) {
    await ensureOwnerAdminRow(actorFrom);
    await pool.query("UPDATE admins SET is_active = TRUE WHERE telegram_id = $1", [actorId]);
  }

  const { rows: adminRows } = await pool.query(
    "SELECT * FROM admins WHERE telegram_id = $1 AND is_active = TRUE",
    [actorId]
  );
  const admin = adminRows[0];
  if (!admin) return { ok: false, message: "Кнопка только для админов" };

  const client = await pool.connect();
  let order: any;
  let isFallbackTake = false;
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("SELECT * FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
    order = rows[0];
    if (!order || !["calling", "queued"].includes(order.status)) {
      await client.query("ROLLBACK");
      return { ok: false, message: "Заказ уже взят или закрыт." };
    }

    isFallbackTake = Boolean(order.main_admin_id) && Number(order.main_admin_id) !== actorId;

    if (isFallbackTake) {
      await client.query(
        `UPDATE orders SET temp_admin_id = $2, status = 'active', claimed_at = NOW() WHERE id = $1`,
        [orderId, actorId]
      );
    } else {
      await client.query(
        `UPDATE orders SET main_admin_id = $2, status = 'active', claimed_at = NOW() WHERE id = $1`,
        [orderId, actorId]
      );
    }
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }

  if (isFallbackTake) {
    await ensureTempPin(Number(order.client_id), actorId);
    const { rows: mainAdm } = await pool.query("SELECT display_name FROM admins WHERE telegram_id = $1", [order.main_admin_id]);
    await bot.api
      .sendMessage(
        Number(order.client_id),
        `${mainAdm[0]?.display_name ?? "Ваш админ"} не отвечает, с вами ${admin.display_name}. ${mainAdm[0]?.display_name ?? "Основной админ"} остаётся вашим админом.`
      )
      .catch(() => {});
  } else {
    await pool.query(
      `INSERT INTO client_admins (client_id, admin_id, role, active)
       VALUES ($1, $2, 'main', TRUE)
       ON CONFLICT DO NOTHING`,
      [order.client_id, actorId]
    );
  }

  if (order.group_chat_id && order.topic_id) {
    const newName = order.is_golden_topic ? `⭐ ${admin.tag}` : admin.tag;
    await bot.api.editForumTopic(Number(order.group_chat_id), Number(order.topic_id), { name: newName }).catch(() => {});
    if (order.card_message_id) {
      await bot.api
        .editMessageReplyMarkup(Number(order.group_chat_id), Number(order.card_message_id), {
          reply_markup: buildActiveTopicKeyboard(orderId),
        })
        .catch(() => {});
    }
    await bot.api.sendMessage(Number(order.group_chat_id), `✅ Заказ взят (${admin.tag}), общайтесь.`, {
      message_thread_id: Number(order.topic_id),
    });
  }

  await sendAdminGreeting(bot, Number(order.client_id), actorId);
  await logAudit(actorId, isOwner ? "owner" : "admin", "order.claim", "order", orderId);
  await emitEvent("order.updated", "all", { orderId, status: "active", adminId: actorId });

  return { ok: true, message: "Заказ взят!", adminTag: admin.tag };
}

export async function returnOrderToCall(bot: Bot, orderId: number, actorId: number): Promise<{ ok: boolean; message: string }> {
  const { rows } = await pool.query("SELECT * FROM orders WHERE id = $1", [orderId]);
  const order = rows[0];
  if (!order || !["active", "close_requested"].includes(order.status)) {
    return { ok: false, message: "Заказ не активен" };
  }

  await pool.query(
    `UPDATE orders SET status = 'calling', calls_sent = 0, last_call_at = NULL, temp_admin_id = NULL WHERE id = $1`,
    [orderId]
  );

  if (order.group_chat_id && order.topic_id) {
    await bot.api
      .sendMessage(Number(order.group_chat_id), "🔄 Заказ возвращён в созыв для смены.", {
        message_thread_id: Number(order.topic_id),
      })
      .catch(() => {});
  }

  await sendCallPing(bot, orderId);
  await logAudit(actorId, "admin", "order.returned", "order", orderId);
  await emitEvent("order.updated", "all", { orderId, status: "calling" });
  return { ok: true, message: "Заказ возвращён в созыв" };
}

export async function closeOrder(bot: Bot, orderId: number, closedByAdminId: number) {
  const { rows } = await pool.query("SELECT * FROM orders WHERE id = $1", [orderId]);
  const order = rows[0];
  if (!order || order.status === "closed") return;

  await pool.query(
    `UPDATE orders
     SET status = 'closed', closed_at = NOW(), closed_by = $2, awaiting_review = TRUE
     WHERE id = $1`,
    [orderId, closedByAdminId]
  );

  await releaseTempIfMainFreed(bot, closedByAdminId);

  const primaryAdminId = Number(order.temp_admin_id ?? order.main_admin_id ?? closedByAdminId);
  await sendFarewellAndRateButton(bot, orderId, Number(order.client_id), primaryAdminId);

  if (order.group_chat_id && order.topic_id) {
    await bot.api
      .sendMessage(Number(order.group_chat_id), "🏁 Диалог закрыт админом. Ожидаем оценку и отзыв клиента.", {
        message_thread_id: Number(order.topic_id),
      })
      .catch(() => {});
  }

  await logAudit(closedByAdminId, "admin", "order.close", "order", orderId);
  await emitEvent("order.closed", "all", { orderId, clientId: order.client_id, adminId: closedByAdminId });
}

export async function releaseTempIfMainFreed(bot: Bot, freedAdminId: number) {
  const busy = await isAdminBusy(freedAdminId);
  if (busy) return;

  const { rows: admRows } = await pool.query("SELECT display_name FROM admins WHERE telegram_id = $1", [freedAdminId]);
  const adminName = admRows[0]?.display_name ?? "Ваш админ";

  const { rows: affected } = await pool.query(
    `
    SELECT DISTINCT ca_temp.client_id
    FROM client_admins ca_main
    JOIN client_admins ca_temp
      ON ca_temp.client_id = ca_main.client_id
     AND ca_temp.role = 'temp'
     AND ca_temp.active = TRUE
    WHERE ca_main.admin_id = $1
      AND ca_main.role = 'main'
      AND ca_main.active = TRUE
    `,
    [freedAdminId]
  );

  for (const row of affected) {
    await pool.query(
      `UPDATE client_admins
       SET active = FALSE, deactivated_at = NOW()
       WHERE client_id = $1 AND role = 'temp' AND active = TRUE`,
      [row.client_id]
    );
    await bot.api
      .sendMessage(Number(row.client_id), `${adminName} снова свободна! Временная подмена снята.`)
      .catch(() => {});
    await emitEvent("fallback.cleared", "client", { clientId: row.client_id, mainAdminId: freedAdminId }, row.client_id);
  }
}

export async function finalizeTopicWithRating(bot: Bot, orderId: number) {
  const { rows: orderRows } = await pool.query("SELECT * FROM orders WHERE id = $1", [orderId]);
  const order = orderRows[0];
  if (!order || !order.group_chat_id || !order.topic_id) return;

  const { rows: ratings } = await pool.query(
    `SELECT r.stars, r.review_text, r.admin_role, a.display_name
     FROM order_ratings r
     JOIN admins a ON a.telegram_id = r.admin_id
     WHERE r.order_id = $1
     ORDER BY r.admin_role ASC`,
    [orderId]
  );

  if (ratings.length === 0) return;

  const lines = ["Общение завершено."];
  for (const r of ratings) {
    const roleLabel = r.admin_role === "temp" ? " (подмена)" : "";
    lines.push(`${r.display_name}${roleLabel} — Оценка: ${r.stars} из 5.`);
    if (r.review_text) {
      lines.push(`Отзыв: ${r.review_text}`);
    }
  }

  await bot.api
    .sendMessage(Number(order.group_chat_id), lines.join("\n"), {
      message_thread_id: Number(order.topic_id),
    })
    .catch(() => {});

  await bot.api
    .editForumTopic(Number(order.group_chat_id), Number(order.topic_id), { name: "Выполнено" })
    .catch(() => {});
  await bot.api
    .closeForumTopic(Number(order.group_chat_id), Number(order.topic_id))
    .catch(() => {});
}
