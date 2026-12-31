import { Bot, InlineKeyboard, InputFile } from "grammy";
import { config } from "./config.js";
import {
  pool,
  ensureSettings,
  ensureOwnerAdminRow,
  emitEvent,
  logAudit,
  AppSettings,
  isWithinShiftHours,
} from "./db.js";
import { getClientBestStreak } from "./streak.js";

export function buildOperatorMessage(text: string, settings: AppSettings) {
  const opName = (settings.operator_name || "Weriti").trim();
  const emoji = settings.operator_emoji_fallback || "✨";
  const customEmojiId = settings.operator_custom_emoji_id || config.operatorCustomEmojiId || "";

  const prefix = "Оператор ";
  const header = `${prefix}${emoji} ${opName}`;
  const full = `${header}\n\n${text}`;

  const entities: any[] = [{ type: "bold", offset: 0, length: header.length }];

  if (customEmojiId) {
    entities.push({
      type: "custom_emoji",
      offset: prefix.length,
      length: emoji.length,
      custom_emoji_id: customEmojiId,
    });
  }

  return { text: full, entities };
}

export async function sendOperatorMessage(
  bot: Bot,
  chatId: number,
  bodyText: string,
  extra?: { reply_markup?: any }
) {
  const settings = await ensureSettings();
  const msg = buildOperatorMessage(bodyText, settings);
  try {
    await bot.api.sendMessage(chatId, msg.text, {
      entities: msg.entities,
      reply_markup: extra?.reply_markup,
    });
  } catch (err) {
    console.warn("[weriti] fallback without custom_emoji:", err);
    const plainEntities = msg.entities.filter((e) => e.type !== "custom_emoji");
    await bot.api
      .sendMessage(chatId, msg.text, {
        entities: plainEntities,
        reply_markup: extra?.reply_markup,
      })
      .catch(() => {});
  }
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
    await bot.api
      .sendPhoto(clientId, admin.greeting_file_id, {
        caption: admin.greeting_text ?? `Привет, я ${admin.display_name}.`,
        caption_entities: admin.greeting_entities ?? undefined,
      })
      .catch(() => {});
    return;
  }
  if (admin.greeting_file_id && admin.greeting_media_type === "video") {
    await bot.api
      .sendVideo(clientId, admin.greeting_file_id, {
        caption: admin.greeting_text ?? `Привет, я ${admin.display_name}.`,
        caption_entities: admin.greeting_entities ?? undefined,
      })
      .catch(() => {});
    return;
  }
  if (admin.greeting_file_id && admin.greeting_media_type === "animation") {
    await bot.api
      .sendAnimation(clientId, admin.greeting_file_id, {
        caption: admin.greeting_text ?? `Привет, я ${admin.display_name}.`,
        caption_entities: admin.greeting_entities ?? undefined,
      })
      .catch(() => {});
    return;
  }

  await bot.api
    .sendMessage(
      clientId,
      admin.greeting_text ?? `Привет, я ${admin.display_name}. Расскажи, что у тебя на душе?`,
      { entities: admin.greeting_entities ?? undefined }
    )
    .catch(() => {});
}

export async function sendConnectedFlow(bot: Bot, clientId: number, adminId: number) {
  const settings = await ensureSettings();
  await sendAdminGreeting(bot, clientId, adminId);
  const connectedText =
    settings.weriti_connected_text ||
    "Приятного общения! Если захотите закрыть диалог или поменять админа, отправьте команду /close.";
  await sendOperatorMessage(bot, clientId, connectedText);
}

export async function sendFarewellAndRateButton(bot: Bot, orderId: number, clientId: number, adminId: number) {
  const settings = await ensureSettings();
  const { rows } = await pool.query("SELECT display_name FROM admins WHERE telegram_id = $1", [adminId]);
  const adminName = rows[0]?.display_name ?? "Админ";

  const rawText =
    settings.bye_template_text ??
    "Обращение закрыто. С вами был(а) {admin_name}. Оцените админа в мини-приложении по кнопке ниже.";
  const text = rawText.replaceAll("{admin_name}", adminName);

  const kb = config.webappUrl.startsWith("https://")
    ? new InlineKeyboard().webApp("⭐ Поставить оценку", `${config.webappUrl}/?tab=rate&orderId=${orderId}`)
    : undefined;

  if (settings.bye_template_file_id && settings.bye_template_media_type === "photo") {
    const op = buildOperatorMessage(text, settings);
    await bot.api
      .sendPhoto(clientId, settings.bye_template_file_id, {
        caption: op.text,
        caption_entities: op.entities,
        reply_markup: kb,
      })
      .catch(() => sendOperatorMessage(bot, clientId, text, { reply_markup: kb }));
    return;
  }
  if (settings.bye_template_file_id && settings.bye_template_media_type === "video") {
    const op = buildOperatorMessage(text, settings);
    await bot.api
      .sendVideo(clientId, settings.bye_template_file_id, {
        caption: op.text,
        caption_entities: op.entities,
        reply_markup: kb,
      })
      .catch(() => sendOperatorMessage(bot, clientId, text, { reply_markup: kb }));
    return;
  }

  await sendOperatorMessage(bot, clientId, text, { reply_markup: kb });
}

export async function pickWorkGroup(category: "chat" | "tarot"): Promise<number | null> {
  const { rows } = await pool.query<{ chat_id: string }>(
    `
    SELECT chat_id FROM work_groups
    WHERE status = 'active' AND chat_id IS NOT NULL
      AND (category = $1 OR category = 'all')
    ORDER BY CASE WHEN category = $1 THEN 0 ELSE 1 END, connected_at DESC NULLS LAST, id DESC
    LIMIT 1
    `,
    [category]
  );
  return rows[0] ? Number(rows[0].chat_id) : null;
}

export async function getAvailableAdminsForChoice(
  category: "chat" | "tarot",
  excludeAdminIds: number[] = []
) {
  const { rows } = await pool.query(
    `
    SELECT a.telegram_id, a.display_name, a.tag, a.max_clients,
           (
             SELECT COUNT(*)::int FROM orders o
             WHERE o.status IN ('active', 'close_requested', 'change_requested')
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
  return rows;
}

export async function getFreeAdmins(category: "chat" | "tarot", excludeAdminIds: number[] = []) {
  const rows = await getAvailableAdminsForChoice(category, excludeAdminIds);
  return rows.filter((r) => Number(r.current_load) < Number(r.max_clients));
}

export async function isAdminBusy(adminId: number): Promise<boolean> {
  const { rows } = await pool.query(
    `
    SELECT a.max_clients,
      (
        SELECT COUNT(*)::int FROM orders o
        WHERE o.status IN ('active', 'close_requested', 'change_requested')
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

// Показывает ПЗ кнопки с тегами конкретных админов в режиме choose (или после смены админа)
export async function sendAdminTagPicker(
  bot: Bot,
  clientId: number,
  category: "chat" | "tarot",
  excludeAdminIds: number[] = [],
  customPrompt?: string
) {
  const admins = await getAvailableAdminsForChoice(category, excludeAdminIds);
  if (admins.length === 0) {
    await sendOperatorMessage(
      bot,
      clientId,
      "Сейчас нет других свободных админов в этой категории. Попробуйте чуть позже или позовите общую смену."
    );
    return false;
  }

  const kb = new InlineKeyboard();
  for (const a of admins) {
    const label = `${a.tag} · ${a.display_name} (${a.current_load}/${a.max_clients})`;
    kb.text(label, `order_pick:${category}:${a.telegram_id}`).row();
  }
  kb.text("🎲 Любой свободный админ", `order_any:${category}`);

  const text =
    customPrompt ||
    `Выберите конкретного админа (${category === "tarot" ? "Таро" : "Общение"}) по тегу — созыв уйдёт именно ему:`;

  await sendOperatorMessage(bot, clientId, text, { reply_markup: kb });
  return true;
}

export async function setClientActiveOrder(clientId: number, orderId: number | null) {
  await pool.query("UPDATE users SET active_order_id = $2 WHERE telegram_id = $1", [clientId, orderId]);
}

export async function pickNextActiveOrderForClient(clientId: number): Promise<number | null> {
  const { rows } = await pool.query(
    `SELECT id FROM orders
     WHERE client_id = $1 AND status IN ('active', 'close_requested', 'change_requested', 'calling', 'queued')
     ORDER BY updated_at DESC LIMIT 1`,
    [clientId]
  );
  const nextId = rows[0] ? Number(rows[0].id) : null;
  await setClientActiveOrder(clientId, nextId);
  return nextId;
}

export function buildActiveTopicKeyboard(orderId: number) {
  return new InlineKeyboard()
    .text("✅ Закрыть заказ", `admin_close:${orderId}`)
    .text("🔄 Вернуть в созыв", `return_order:${orderId}`);
}

const initializingOrders = new Set<number>();

export async function setupTopicAndNotifyForOrder(bot: Bot, orderId: number, notifyClient = true) {
  if (initializingOrders.has(orderId)) return;
  initializingOrders.add(orderId);

  try {
    const { rows } = await pool.query(
      `SELECT o.*, u.first_name, u.username
       FROM orders o
       JOIN users u ON u.telegram_id = o.client_id
       WHERE o.id = $1`,
      [orderId]
    );
    const order = rows[0];
    if (!order || order.topic_id || order.card_message_id) return;
    if (!["calling", "queued", "active", "close_requested", "change_requested"].includes(order.status)) return;

    const settings = await ensureSettings();
    const category: "chat" | "tarot" = order.category === "tarot" ? "tarot" : "chat";
    const groupChatId = order.group_chat_id ? Number(order.group_chat_id) : await pickWorkGroup(category);

    if (!groupChatId) {
      await bot.api
        .sendMessage(
          Number(settings.owner_id),
          `⚠️ Заказ #${order.id} создан, но нет подключённой рабочей группы! Откройте вкладку «Группы» в мини-приложении, получите код и отправьте в группу команду /connect КОД.`
        )
        .catch(() => {});
      return;
    }

    let topicTitle = `Заказ • ${category === "tarot" ? "Таро" : "Общение"}`;
    const activeAdminId = order.temp_admin_id ?? order.main_admin_id ?? order.requested_admin_id;
    if (activeAdminId) {
      const { rows: aRows } = await pool.query("SELECT tag FROM admins WHERE telegram_id = $1", [activeAdminId]);
      if (aRows[0]?.tag) {
        topicTitle = order.is_golden_topic ? `⭐ ${aRows[0].tag}` : aRows[0].tag;
        if (order.temp_admin_id) topicTitle += " (подмена)";
      }
    }

    let topicId: number | null = null;
    try {
      const topic = await bot.api.createForumTopic(groupChatId, `#${order.id} ${topicTitle}`.slice(0, 120));
      topicId = topic.message_thread_id;
    } catch (err: any) {
      console.error(`[topic] Ошибка createForumTopic в группе ${groupChatId}:`, err?.description || err?.message);
      await bot.api
        .sendMessage(
          Number(settings.owner_id),
          `⚠️ Не удалось создать тему для заказа #${order.id} в группе (${err?.description || err?.message}).\n\nПроверьте два пункта в настройках рабочей группы:\n1) Включены «Темы» (Forum);\n2) Бот назначен администратором с правом «Управление темами».`
        )
        .catch(() => {});
    }

    const clientInfo = `Аноним #${order.id}`;

    const cardText = [
      `📌 Заказ #${order.id}${order.is_priority ? " 🔥 (Ранний созыв)" : ""}${order.is_golden_topic ? " ⭐ (Золотая тема)" : ""}`,
      `Категория: ${category === "tarot" ? "Таро" : "Общение"}`,
      `Клиент: ${clientInfo}`,
      order.requested_admin_id && !order.is_direct ? "Режим: Вызов конкретного админа" : "",
      order.temp_admin_id ? "Режим: Подмена (основной занят)" : order.is_direct ? "Режим: Прямое обращение к своему админу" : "",
    ]
      .filter(Boolean)
      .join("\n");

    const cardKb =
      order.status === "active"
        ? buildActiveTopicKeyboard(Number(order.id))
        : new InlineKeyboard().text("✋ Взять заказ", `claim_order:${order.id}`);

    const cardMsg = await bot.api.sendMessage(groupChatId, cardText, {
      message_thread_id: topicId ?? undefined,
      reply_markup: cardKb,
    });

    await bot.api.pinChatMessage(groupChatId, cardMsg.message_id).catch(() => {});

    await pool.query(
      `UPDATE orders SET group_chat_id = $2, topic_id = $3, card_message_id = $4 WHERE id = $1`,
      [order.id, groupChatId, topicId, cardMsg.message_id]
    );

    await setClientActiveOrder(Number(order.client_id), Number(order.id));

    const onShift = isWithinShiftHours(settings);

    if (notifyClient) {
      if (!onShift && order.status !== "active") {
        await sendOperatorMessage(
          bot,
          Number(order.client_id),
          settings.weriti_off_hours_text ||
            "Сейчас смена отдыхает. Мы получили ваше обращение и ответим, как только откроется смена."
        );
      } else {
        let waitText = settings.weriti_wait_text || "Здравствуйте! Ожидайте, сейчас мы подберём вам админа.";
        if (order.requested_admin_id && !order.is_direct) {
          const { rows: reqAdm } = await pool.query("SELECT display_name, tag FROM admins WHERE telegram_id = $1", [
            order.requested_admin_id,
          ]);
          if (reqAdm[0]) {
            waitText = `Здравствуйте! Зовём для вас ${reqAdm[0].display_name} (${reqAdm[0].tag}). Ожидайте подключения.`;
          }
        }
        await sendOperatorMessage(bot, Number(order.client_id), waitText);
      }
    }

    if (order.status === "active") {
      const targetAdmin = Number(order.temp_admin_id ?? order.main_admin_id);
      if (targetAdmin) {
        await sendConnectedFlow(bot, Number(order.client_id), targetAdmin);
      }
      await bot.api
        .sendMessage(groupChatId, "Заказ закреплён автоматически, можно общаться.", {
          message_thread_id: topicId ?? undefined,
        })
        .catch(() => {});
    } else if (onShift) {
      await sendCallPing(bot, Number(order.id));
    } else {
      await pool.query("UPDATE orders SET status = 'queued' WHERE id = $1", [order.id]);
    }
  } finally {
    initializingOrders.delete(orderId);
  }
}

export async function createOrderFlow(
  bot: Bot,
  params: {
    clientId: number;
    category: "chat" | "tarot";
    requestedAdminId?: number | null;
    excludedAdminId?: number | null;
    isDirect?: boolean;
    notifyClient?: boolean;
  }
) {
  const {
    clientId,
    category,
    requestedAdminId = null,
    excludedAdminId = null,
    isDirect = false,
    notifyClient = true,
  } = params;

  const { rows: userRows } = await pool.query("SELECT * FROM users WHERE telegram_id = $1", [clientId]);
  const user = userRows[0];
  if (!user) throw new Error("Пользователь не найден");
  if (user.is_banned) throw new Error("Вы заблокированы и не можете создавать заказы.");

  // Мульти-админы: разрешаем ПЗ иметь СРАЗУ НЕСКОЛЬКО активных диалогов с РАЗНЫМИ админами!
  // Блокируем только дубликат с тем же самым конкретным админом (переключаем активный чат на него).
  if (requestedAdminId) {
    const { rows: sameAdminOrder } = await pool.query(
      `SELECT o.*, a.display_name AS admin_name
       FROM orders o
       LEFT JOIN admins a ON a.telegram_id = COALESCE(o.temp_admin_id, o.main_admin_id, o.requested_admin_id)
       WHERE o.client_id = $1
         AND o.status IN ('queued', 'calling', 'active', 'close_requested', 'change_requested')
         AND ($2 IN (o.main_admin_id, o.temp_admin_id, o.requested_admin_id))
       ORDER BY o.id DESC LIMIT 1`,
      [clientId, requestedAdminId]
    );
    if (sameAdminOrder[0]) {
      await setClientActiveOrder(clientId, Number(sameAdminOrder[0].id));
      if (notifyClient) {
        await sendOperatorMessage(
          bot,
          clientId,
          `У вас уже открыт диалог с ${sameAdminOrder[0].admin_name || "этим админом"} — переключил активный чат на него. Просто пишите сюда!`
        );
      }
      await emitEvent("order.updated", "client", { orderId: sameAdminOrder[0].id, activeOrderId: sameAdminOrder[0].id }, clientId);
      return sameAdminOrder[0];
    }
  } else {
    // Если ПЗ уже ищет случайного админа той же категории (ещё не взятый заказ) — не плодим дубликаты
    const { rows: pendingSameCat } = await pool.query(
      `SELECT * FROM orders
       WHERE client_id = $1 AND category = $2 AND status IN ('queued', 'calling') AND requested_admin_id IS NULL
       ORDER BY id DESC LIMIT 1`,
      [clientId, category]
    );
    if (pendingSameCat[0]) {
      await setClientActiveOrder(clientId, Number(pendingSameCat[0].id));
      if (notifyClient) {
        await sendOperatorMessage(bot, clientId, "Мы уже зовём для вас свободного админа — совсем скоро подключится.");
      }
      return pendingSameCat[0];
    }
  }

  const bestStreak = await getClientBestStreak(clientId);
  const isPriority = bestStreak >= 3;
  const isGolden = bestStreak >= 30;

  const groupChatId = await pickWorkGroup(category);
  if (!groupChatId) {
    throw new Error("Нет подключённой рабочей группы админов. Владельцу нужно подключить группу во вкладке «Группы» командой /connect КОД.");
  }

  let assignedMainId: number | null = null;
  let initialStatus: "calling" | "active" = "calling";

  if (isDirect && requestedAdminId) {
    const { rows: targetRows } = await pool.query(
      "SELECT telegram_id FROM admins WHERE telegram_id = $1 AND is_active = TRUE",
      [requestedAdminId]
    );
    if (targetRows[0]) {
      assignedMainId = Number(targetRows[0].telegram_id);
      initialStatus = "active";
    }
  }

  const { rows: inserted } = await pool.query(
    `
    INSERT INTO orders (
      client_id, category, is_anonymous, status,
      main_admin_id, requested_admin_id, excluded_admin_id,
      is_direct, is_priority, is_golden_topic, group_chat_id,
      claimed_at
    )
    VALUES ($1, $2, TRUE, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    RETURNING *;
    `,
    [
      clientId,
      category,
      initialStatus,
      assignedMainId,
      requestedAdminId,
      excludedAdminId,
      isDirect,
      isPriority,
      isGolden,
      groupChatId,
      initialStatus === "active" ? new Date() : null,
    ]
  );
  const order = inserted[0];

  await setupTopicAndNotifyForOrder(bot, Number(order.id), notifyClient);
  await emitEvent("order.created", "all", { orderId: order.id, category, status: initialStatus });

  const { rows: refreshed } = await pool.query("SELECT * FROM orders WHERE id = $1", [order.id]);
  return refreshed[0] ?? order;
}

export async function ensureTempPin(clientId: number, tempAdminId: number) {
  await pool.query(
    `INSERT INTO client_admins (client_id, admin_id, role, active)
     VALUES ($1, $2, 'temp', TRUE)
     ON CONFLICT DO NOTHING`,
    [clientId, tempAdminId]
  );
}

export async function sendCallPing(bot: Bot, orderId: number) {
  const settings = await ensureSettings();
  if (!isWithinShiftHours(settings)) return;

  const { rows } = await pool.query("SELECT * FROM orders WHERE id = $1", [orderId]);
  const order = rows[0];
  if (!order || order.status !== "calling" || !order.group_chat_id) return;

  const nextCall = Number(order.calls_sent) + 1;
  if (nextCall > settings.call_count) {
    await pool.query(`UPDATE orders SET status = 'queued' WHERE id = $1`, [orderId]);
    await sendOperatorMessage(
      bot,
      Number(order.client_id),
      "Сейчас все админы заняты. Ваш заказ остался в очереди — как только кто-то освободится, мы сразу подключим его."
    );
    await emitEvent("order.updated", "all", { orderId, status: "queued" });
    return;
  }

  // Исключаем админов, с которыми у ПЗ уже идёт другой активный диалог, а также excluded_admin_id
  const { rows: busyWithClient } = await pool.query(
    `SELECT COALESCE(temp_admin_id, main_admin_id) AS aid
     FROM orders
     WHERE client_id = $1 AND id <> $2 AND status IN ('active', 'close_requested', 'change_requested')
       AND COALESCE(temp_admin_id, main_admin_id) IS NOT NULL`,
    [order.client_id, orderId]
  );
  const exclude: number[] = busyWithClient.map((r) => Number(r.aid));
  if (order.main_admin_id) exclude.push(Number(order.main_admin_id));
  if (order.excluded_admin_id) exclude.push(Number(order.excluded_admin_id));

  let tags: string[] = [];
  if (order.requested_admin_id) {
    const { rows: reqAdm } = await pool.query(
      "SELECT tag FROM admins WHERE telegram_id = $1 AND is_active = TRUE",
      [order.requested_admin_id]
    );
    if (reqAdm[0]) tags = [reqAdm[0].tag];
  } else {
    const free = await getFreeAdmins(order.category, exclude);
    tags = free.map((a) => a.tag);
  }

  const intervalLabel =
    settings.call_interval_sec >= 60
      ? `${Math.round(settings.call_interval_sec / 60)} мин`
      : `${settings.call_interval_sec} сек`;

  const pingText =
    tags.length > 0
      ? `🔔 Созыв ${nextCall}/${settings.call_count} (интервал ${intervalLabel}) · Заказ #${order.id} (${order.category === "tarot" ? "Таро" : "Общение"})${order.requested_admin_id ? " · По выбору ПЗ" : ""}\n${tags.join(" ")}`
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

  if (isOwner) {
    await ensureOwnerAdminRow(actorFrom);
  }

  const { rows: adminRows } = await pool.query(
    isOwner
      ? "SELECT * FROM admins WHERE telegram_id = $1"
      : "SELECT * FROM admins WHERE telegram_id = $1 AND is_active = TRUE",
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

    // Если заказ был на конкретного выбранного ПЗ админа — напоминаем другим (владелец всё равно может взять)
    if (order.requested_admin_id && Number(order.requested_admin_id) !== actorId && !isOwner) {
      await client.query("ROLLBACK");
      return { ok: false, message: "ПЗ вызвал другого конкретного админа." };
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

  // Закрепляем нового админа за ПЗ, НЕ удаляя остальных его админов!
  if (isFallbackTake) {
    await ensureTempPin(Number(order.client_id), actorId);
    const { rows: mainAdm } = await pool.query("SELECT display_name FROM admins WHERE telegram_id = $1", [order.main_admin_id]);
    await sendOperatorMessage(
      bot,
      Number(order.client_id),
      `${mainAdm[0]?.display_name ?? "Ваш админ"} не отвечает, с вами ${admin.display_name}. ${mainAdm[0]?.display_name ?? "Основной админ"} остаётся в вашем списке админов.`
    );
  } else {
    await pool.query(
      `INSERT INTO client_admins (client_id, admin_id, role, active)
       VALUES ($1, $2, 'main', TRUE)
       ON CONFLICT DO NOTHING`,
      [order.client_id, actorId]
    );
  }

  await setClientActiveOrder(Number(order.client_id), orderId);

  if (order.group_chat_id) {
    if (order.topic_id) {
      const newName = order.is_golden_topic ? `⭐ ${admin.tag}` : admin.tag;
      await bot.api.editForumTopic(Number(order.group_chat_id), Number(order.topic_id), { name: newName }).catch(() => {});
    }
    if (order.card_message_id) {
      await bot.api
        .editMessageReplyMarkup(Number(order.group_chat_id), Number(order.card_message_id), {
          reply_markup: buildActiveTopicKeyboard(orderId),
        })
        .catch(() => {});
    }
    await bot.api
      .sendMessage(Number(order.group_chat_id), `✅ Заказ взят (${admin.tag}), общайтесь.`, {
        message_thread_id: order.topic_id ? Number(order.topic_id) : undefined,
      })
      .catch(() => {});
  }

  await sendConnectedFlow(bot, Number(order.client_id), actorId);
  await logAudit(actorId, isOwner ? "owner" : "admin", "order.claim", "order", orderId);
  await emitEvent("order.updated", "all", { orderId, status: "active", adminId: actorId });

  return { ok: true, message: "Заказ взят!", adminTag: admin.tag };
}

export async function returnOrderToCall(bot: Bot, orderId: number, actorId: number): Promise<{ ok: boolean; message: string }> {
  const { rows } = await pool.query("SELECT * FROM orders WHERE id = $1", [orderId]);
  const order = rows[0];
  if (!order || !["active", "close_requested", "change_requested"].includes(order.status)) {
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

// Текущий админ одобрил запрос ПЗ на смену админа!
export async function approveAdminChange(bot: Bot, orderId: number, approvedByAdminId: number) {
  const { rows } = await pool.query("SELECT * FROM orders WHERE id = $1", [orderId]);
  const order = rows[0];
  if (!order || order.status === "closed") return;

  const oldAdminId = Number(order.temp_admin_id ?? order.main_admin_id ?? approvedByAdminId);
  const clientId = Number(order.client_id);
  const category: "chat" | "tarot" = order.category === "tarot" ? "tarot" : "chat";

  await pool.query(
    `UPDATE orders
     SET status = 'closed', closed_at = NOW(), closed_by = $2, awaiting_review = FALSE
     WHERE id = $1`,
    [orderId, approvedByAdminId]
  );

  // Открепляем старого админа по этому диалогу, чтобы не вернуть клиента к нему же
  await pool.query(
    `UPDATE client_admins SET active = FALSE, deactivated_at = NOW()
     WHERE client_id = $1 AND admin_id = $2 AND active = TRUE`,
    [clientId, oldAdminId]
  );

  if (order.group_chat_id) {
    await bot.api
      .sendMessage(Number(order.group_chat_id), "🔄 Смена админа одобрена. Диалог передан в новый созыв.", {
        message_thread_id: order.topic_id ? Number(order.topic_id) : undefined,
      })
      .catch(() => {});
    if (order.topic_id) {
      await bot.api
        .editForumTopic(Number(order.group_chat_id), Number(order.topic_id), { name: "Смена админа" })
        .catch(() => {});
      await bot.api.closeForumTopic(Number(order.group_chat_id), Number(order.topic_id)).catch(() => {});
    }
  }

  const settings = await ensureSettings();

  // Собираем список админов, с которыми у ПЗ уже открыты другие диалоги + старый админ
  const { rows: otherActive } = await pool.query(
    `SELECT COALESCE(temp_admin_id, main_admin_id) AS aid
     FROM orders
     WHERE client_id = $1 AND status IN ('active', 'close_requested', 'change_requested')`,
    [clientId]
  );
  const excludeIds = [oldAdminId, ...otherActive.map((r) => Number(r.aid)).filter(Boolean)];

  if (settings.call_mode === "choose") {
    await sendAdminTagPicker(
      bot,
      clientId,
      category,
      excludeIds,
      "Текущий админ одобрил смену! Выберите нового админа по тегу ниже — созыв уйдёт именно ему:"
    );
  } else {
    await sendOperatorMessage(
      bot,
      clientId,
      "Текущий админ одобрил смену! Уже запускаем созыв для подбора нового админа."
    );
    await createOrderFlow(bot, {
      clientId,
      category,
      excludedAdminId: oldAdminId,
      notifyClient: false,
    }).catch(async (e: any) => {
      await sendOperatorMessage(bot, clientId, e?.message || "Не удалось создать новый заказ.");
    });
  }

  await logAudit(approvedByAdminId, "admin", "order.change_approved", "order", orderId, { oldAdminId });
  await emitEvent("order.closed", "all", { orderId, clientId, adminId: approvedByAdminId, reason: "admin_changed" });
}

const notifiedClosedOrders = new Set<number>();

export async function closeOrder(bot: Bot, orderId: number, closedByAdminId: number) {
  const { rows } = await pool.query("SELECT * FROM orders WHERE id = $1", [orderId]);
  const order = rows[0];
  if (!order) return;

  if (order.status !== "closed") {
    await pool.query(
      `UPDATE orders
       SET status = 'closed', closed_at = NOW(), closed_by = $2, awaiting_review = TRUE
       WHERE id = $1`,
      [orderId, closedByAdminId]
    );
  }

  if (notifiedClosedOrders.has(orderId)) return;
  notifiedClosedOrders.add(orderId);
  setTimeout(() => notifiedClosedOrders.delete(orderId), 60_000);

  await pickNextActiveOrderForClient(Number(order.client_id));
  await releaseTempIfMainFreed(bot, closedByAdminId);

  const primaryAdminId = Number(order.temp_admin_id ?? order.main_admin_id ?? closedByAdminId);

  // Награда +2 искры (✦) в Опорыша админа за завершённый диалог!
  await pool.query("UPDATE pets SET sparks = LEAST(999, sparks + 2) WHERE owner_telegram_id = $1", [primaryAdminId]);

  await sendFarewellAndRateButton(bot, orderId, Number(order.client_id), primaryAdminId);

  if (order.group_chat_id) {
    await bot.api
      .sendMessage(Number(order.group_chat_id), "🏁 Диалог закрыт админом. Ожидаем оценку и отзыв клиента.", {
        message_thread_id: order.topic_id ? Number(order.topic_id) : undefined,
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
    await sendOperatorMessage(
      bot,
      Number(row.client_id),
      `${adminName} снова свободен(на)! Временная подмена снята.`
    );
    await emitEvent("fallback.cleared", "client", { clientId: row.client_id, mainAdminId: freedAdminId }, row.client_id);
  }
}

export async function finalizeTopicWithRating(bot: Bot, orderId: number) {
  const { rows: orderRows } = await pool.query("SELECT * FROM orders WHERE id = $1", [orderId]);
  const order = orderRows[0];
  if (!order || !order.group_chat_id) return;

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
      message_thread_id: order.topic_id ? Number(order.topic_id) : undefined,
    })
    .catch(() => {});

  if (order.topic_id) {
    await bot.api
      .editForumTopic(Number(order.group_chat_id), Number(order.topic_id), { name: "Выполнено" })
      .catch(() => {});
    await bot.api
      .closeForumTopic(Number(order.group_chat_id), Number(order.topic_id))
      .catch(() => {});
  }
}

export async function executeBroadcast(bot: Bot, broadcastId: number) {
  const { rows } = await pool.query(
    `UPDATE broadcasts SET status = 'sending'
     WHERE id = $1 AND status = 'pending' AND (scheduled_at IS NULL OR scheduled_at <= NOW())
     RETURNING *`,
    [broadcastId]
  );
  const b = rows[0];
  if (!b) return;

  let recipients: number[] = [];
  if (b.audience === "all") {
    const res = await pool.query("SELECT telegram_id FROM users WHERE is_banned = FALSE");
    recipients = res.rows.map((r) => Number(r.telegram_id));
  } else if (b.audience === "streak") {
    const res = await pool.query("SELECT DISTINCT client_id AS telegram_id FROM streaks WHERE current_days > 0");
    recipients = res.rows.map((r) => Number(r.telegram_id));
  } else if (b.audience === "admins") {
    const res = await pool.query("SELECT telegram_id FROM admins WHERE is_active = TRUE");
    recipients = res.rows.map((r) => Number(r.telegram_id));
  }

  let imgBuffer: Buffer | null = null;
  if (b.image_data_url && typeof b.image_data_url === "string" && b.image_data_url.includes("base64,")) {
    try {
      const base64Part = b.image_data_url.split("base64,")[1];
      imgBuffer = Buffer.from(base64Part, "base64");
    } catch {}
  }

  const ratePerSec = Math.min(30, Math.max(1, Number(b.rate_per_sec || 20)));
  const delayMs = Math.ceil(1000 / ratePerSec);
  const shouldPin = Boolean(b.pin_message);

  let sent = 0;
  let failed = 0;
  for (const uid of recipients) {
    try {
      const msg = imgBuffer
        ? await bot.api.sendPhoto(uid, new InputFile(imgBuffer, "opora.jpg"), { caption: b.text })
        : await bot.api.sendMessage(uid, b.text);
      if (shouldPin && msg?.message_id) {
        await bot.api.pinChatMessage(uid, msg.message_id, { disable_notification: true }).catch(() => {});
      }
      sent++;
    } catch {
      failed++;
    }
    await new Promise((r) => setTimeout(r, delayMs));
  }

  await pool.query(
    `UPDATE broadcasts SET status = 'sent', sent_count = $2, failed_count = $3, finished_at = NOW() WHERE id = $1`,
    [broadcastId, sent, failed]
  );

  await logAudit(Number(b.created_by), "owner", "broadcast.sent", "broadcast", broadcastId, {
    audience: b.audience,
    sent,
    failed,
    pin: shouldPin,
    ratePerSec,
  });
  await emitEvent("broadcast.updated", "owner", { id: broadcastId, sent, failed, status: "sent" });
}
