import crypto from "node:crypto";
import { Bot, InlineKeyboard, GrammyError } from "grammy";
import { config } from "./config.js";
import {
  pool,
  ensureSettings,
  ensureOwnerAdminRow,
  isStaff,
  emitEvent,
  logAudit,
  DEFAULT_BOT_WELCOME,
} from "./db.js";
import { detectSelfHarm } from "./safety.js";
import { recordMutualMessage } from "./streak.js";
import {
  createOrderFlow,
  claimOrder,
  closeOrder,
  returnOrderToCall,
  finalizeTopicWithRating,
  sendOperatorMessage,
} from "./orders.js";
import { runBackup } from "./backup.js";
import { startScheduler } from "./scheduler.js";
import { startHttpServer, startPgListener, stopPgListener } from "./server.js";

const bot = new Bot(config.botToken);

const pendingCapture = new Map<
  number,
  { mode: "greeting" | "bye" | "post" | "welcome" | "weriti"; targetAdminId?: number }
>();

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

async function buildClientStartKeyboard(userId: number) {
  const { rows } = await pool.query<{ anonymous_mode: boolean }>(
    "SELECT anonymous_mode FROM users WHERE telegram_id = $1",
    [userId]
  );
  const anon = rows[0]?.anonymous_mode ?? true;

  return new InlineKeyboard()
    .text("💬 Позвать админа", "order:chat")
    .text("🃏 Позвать таро", "order:tarot")
    .row()
    .text(anon ? "🙈 Анонимно: ВКЛ" : "👁 Анонимно: ВЫКЛ", "toggle:anon");
}

function buildStaffPanelKeyboard(isOwner: boolean) {
  const kb = new InlineKeyboard()
    .text("💬 Мои чаты", "staff:chats")
    .text("📊 Мой статус", "staff:status")
    .row()
    .text("🏖 Выходной сегодня", "staff:vac_today")
    .text("💧 Моя Капля", "staff:pet")
    .row()
    .text("✍️ Моё приветствие", "staff:greeting");

  if (isOwner) {
    kb.row()
      .text("👋 Главное приветствие", "owner:welcome")
      .text("✨ Эмодзи Weriti", "owner:weriti")
      .row()
      .text("🏁 Шаблон прощания", "owner:bye")
      .text("📈 Сводка дня", "owner:stats")
      .row()
      .text("💾 Бэкап сейчас", "owner:backup");
  }
  return kb;
}

// Безопасная привязка группы: НЕ обнуляет chat_id у старой строки (не ломает FK orders.group_chat_id!)
// и НЕ нарушает UNIQUE work_groups_chat_id_key!
async function tryConnectGroupByCode(chat: any, rawText: string): Promise<boolean> {
  const match = rawText.match(/OPORA-[A-Z0-9]{6}/i);
  if (!match) return false;
  const code = match[0].toUpperCase();

  const { rows } = await pool.query(
    `SELECT * FROM work_groups
     WHERE UPPER(connect_code) = $1 AND status = 'pending' AND code_expires_at > NOW()`,
    [code]
  );

  if (!rows[0]) {
    await bot.api
      .sendMessage(
        chat.id,
        "❌ Код не найден или истёк (действует 5 минут). Сгенерируйте новый код во вкладке «Группы» мини-приложения и отправьте /connect КОД."
      )
      .catch(() => {});
    return true;
  }

  const pendingRow = rows[0];
  let connectedGroupId = Number(pendingRow.id);

  // Проверяем, была ли эта группа уже когда-то в таблице work_groups
  const { rows: existingByChat } = await pool.query(
    `SELECT id FROM work_groups WHERE chat_id = $1 LIMIT 1`,
    [chat.id]
  );

  if (existingByChat[0]) {
    // Переиспользуем существующую строку (сохраняем целостность всех прошлых orders!)
    connectedGroupId = Number(existingByChat[0].id);
    await pool.query(
      `UPDATE work_groups
       SET title = $2,
           category = $3,
           status = 'active',
           connected_at = NOW(),
           connect_code = NULL,
           code_expires_at = NULL
       WHERE id = $1`,
      [connectedGroupId, chat.title ?? "Рабочая группа", pendingRow.category]
    );
    if (connectedGroupId !== Number(pendingRow.id)) {
      await pool.query("DELETE FROM work_groups WHERE id = $1", [pendingRow.id]);
    }
  } else {
    await pool.query(
      `UPDATE work_groups
       SET chat_id = $2,
           title = $3,
           status = 'active',
           connected_at = NOW(),
           connect_code = NULL
       WHERE id = $1`,
      [pendingRow.id, chat.id, chat.title ?? "Рабочая группа"]
    );
  }

  const timer = pendingGroupLeaves.get(chat.id);
  if (timer) {
    clearTimeout(timer);
    pendingGroupLeaves.delete(chat.id);
  }

  const warnings: string[] = [];
  try {
    const chatInfo = (await bot.api.getChat(chat.id)) as any;
    if (!chatInfo.is_forum) {
      warnings.push("• В настройках группы не включены «Темы» (Forum) — включите их, чтобы бот создавал отдельную тему на каждый заказ.");
    }
    const me = await bot.api.getMe();
    const member = (await bot.api.getChatMember(chat.id, me.id)) as any;
    if (member.status !== "administrator") {
      warnings.push("• Бот ещё не назначен администратором этой группы (без этого он не видит сообщения админов и не может создавать темы).");
    } else if (!member.can_manage_topics) {
      warnings.push("• У бота нет права «Управление темами» — включите его в правах администратора.");
    }
  } catch {}

  const reply =
    warnings.length === 0
      ? "✅ Группа успешно подключена к Точке опоры! Темы включены, права администратора в порядке."
      : `✅ Группа подключена к Точке опоры!\n\n⚠️ Чтобы заказы и темы работали без сбоев, проверьте:\n${warnings.join("\n")}`;

  await bot.api.sendMessage(chat.id, reply).catch(() => {});
  await emitEvent("group.updated", "owner", { groupId: connectedGroupId, chatId: chat.id, status: "active" });
  return true;
}

async function configureBotUi() {
  if (config.webappUrl.startsWith("https://")) {
    await bot.api
      .setChatMenuButton({
        menu_button: {
          type: "web_app",
          text: "Точка опоры",
          web_app: { url: config.webappUrl },
        },
      })
      .then(() => console.log(`[bot] Menu Button (Mini App) установлена: ${config.webappUrl}`))
      .catch((e) => console.error("[bot] Ошибка setChatMenuButton:", e));
  } else {
    console.warn("[bot] WEBAPP_URL не начинается с https:// — Menu Button не установлена.");
  }

  await bot.api
    .setMyCommands([
      { command: "start", description: "Начать и позвать собеседника" },
      { command: "close", description: "Попросить закрыть текущий диалог" },
      { command: "help", description: "Помощь и список команд" },
    ])
    .catch(() => {});

  await bot.api
    .setMyCommands(
      [
        { command: "start", description: "Главное меню" },
        { command: "panel", description: "Панель управления владельца и смены" },
        { command: "welcome", description: "Главное приветствие бота (/start)" },
        { command: "weriti", description: "Премиум-эмодзи оператора Weriti" },
        { command: "greeting", description: "Приветствие админа (@tag или себе)" },
        { command: "bye", description: "Шаблон прощания ({admin_name})" },
        { command: "chats", description: "Активные диалоги" },
        { command: "stats", description: "Сводка заказов за сегодня" },
        { command: "pet", description: "Забота о Капле и приглашение" },
        { command: "cast", description: "Рассылка (all|streak|admins)" },
        { command: "post", description: "Закрепить пост в канале проекта" },
        { command: "backup", description: "Сделать бэкап в канал-склад" },
        { command: "addadmin", description: "Добавить админа: ID Имя @tag chat|tarot" },
      ],
      { scope: { type: "chat", chat_id: config.ownerTelegramId } }
    )
    .catch(() => {});
}

// 1. /start — настраиваемое главное приветствие бота (из БД / /welcome) + клиентские кнопки
bot.command("start", async (ctx) => {
  if (ctx.chat.type !== "private" || !ctx.from) return;
  await upsertUser(ctx.from);

  const settings = await ensureSettings();
  const { isOwner, isAdmin } = await isStaff(ctx.from.id);

  if (isOwner) {
    const hasPrem = Boolean((ctx.from as any).is_premium);
    await pool.query("UPDATE app_settings SET owner_has_premium = $1 WHERE id = 1", [hasPrem]);
    await ensureOwnerAdminRow(ctx.from);
  }

  const clientKb = await buildClientStartKeyboard(ctx.from.id);
  const welcomeText = settings.bot_welcome_text || DEFAULT_BOT_WELCOME;

  let sent = false;
  if (settings.bot_welcome_file_id && settings.bot_welcome_media_type === "photo") {
    await bot.api
      .sendPhoto(ctx.chat.id, settings.bot_welcome_file_id, {
        caption: welcomeText,
        caption_entities: settings.bot_welcome_entities ?? undefined,
        reply_markup: clientKb,
      })
      .then(() => {
        sent = true;
      })
      .catch(() => {});
  } else if (settings.bot_welcome_file_id && settings.bot_welcome_media_type === "video") {
    await bot.api
      .sendVideo(ctx.chat.id, settings.bot_welcome_file_id, {
        caption: welcomeText,
        caption_entities: settings.bot_welcome_entities ?? undefined,
        reply_markup: clientKb,
      })
      .then(() => {
        sent = true;
      })
      .catch(() => {});
  } else if (settings.bot_welcome_file_id && settings.bot_welcome_media_type === "animation") {
    await bot.api
      .sendAnimation(ctx.chat.id, settings.bot_welcome_file_id, {
        caption: welcomeText,
        caption_entities: settings.bot_welcome_entities ?? undefined,
        reply_markup: clientKb,
      })
      .then(() => {
        sent = true;
      })
      .catch(() => {});
  }

  if (!sent) {
    await bot.api
      .sendMessage(ctx.chat.id, welcomeText, {
        entities: settings.bot_welcome_entities ?? undefined,
        reply_markup: clientKb,
      })
      .catch(async () => {
        await ctx.reply(welcomeText, { reply_markup: clientKb });
      });
  }

  if (isOwner || isAdmin) {
    await ctx.reply(
      isOwner
        ? "👑 Панель владельца и смены — управляйте проектом, текстами и заказами:"
        : "🧡 Панель админа — быстрые действия прямо в боте:",
      { reply_markup: buildStaffPanelKeyboard(isOwner) }
    );
  }
});

// 2. /connect КОД — 100% надёжная привязка группы (даже при Privacy Mode!)
bot.command("connect", async (ctx) => {
  if (ctx.chat.type !== "supergroup" && ctx.chat.type !== "group") {
    await ctx.reply("Команду /connect OPORA-XXXXXX нужно отправлять прямо в рабочую группу админов.");
    return;
  }
  const matched = await tryConnectGroupByCode(ctx.chat, ctx.message?.text ?? "");
  if (!matched) {
    await ctx.reply("Укажите код из вкладки «Группы»: /connect OPORA-XXXXXX");
  }
});

// 3. /panel и /help
bot.command("panel", async (ctx) => {
  if (ctx.chat.type !== "private" || !ctx.from) return;
  const { isOwner, isAdmin } = await isStaff(ctx.from.id);
  if (!isOwner && !isAdmin) {
    await ctx.reply("Панель доступна только команде. Нажмите /start, чтобы позвать собеседника.");
    return;
  }
  await ctx.reply("🧡 Быстрое управление прямо из бота:", {
    reply_markup: buildStaffPanelKeyboard(isOwner),
  });
});

bot.command("help", async (ctx) => {
  if (ctx.chat.type !== "private" || !ctx.from) return;
  const { isOwner, isAdmin } = await isStaff(ctx.from.id);

  if (isOwner) {
    await ctx.reply(
      [
        "👑 Команды владельца:",
        "/panel — быстрые кнопки управления",
        "/welcome — задать главное приветствие бота на /start (с медиа и премиум-эмодзи)",
        "/weriti — задать премиум-эмодзи (или имя) оператора Weriti",
        "/greeting [@tag] — сохранить приветствие админа (или своё)",
        "/bye — сохранить шаблон прощания ({admin_name})",
        "/chats — активные чаты",
        "/stats — сводка заказов сегодня",
        "/cast all|streak|admins Текст — рассылка (берёт скорость и закрепление из мини-приложения)",
        "/post — опубликовать и закрепить пост в канале проекта",
        "/backup — сделать бэкап сейчас",
        "/addadmin <ID> <Имя> <@tag> <chat|tarot> — добавить админа",
        "В группе: /connect OPORA-XXXXXX — подключить группу, /close — закрыть заказ, /ban и /unban — блокировка",
      ].join("\n")
    );
  } else if (isAdmin) {
    await ctx.reply(
      [
        "🧡 Команды админа:",
        "/panel — быстрые кнопки",
        "/chats — ваши активные диалоги",
        "/status — загрузка, рейтинг, отпуск",
        "/pet — забота о Капле и приглашение на 2 часа",
        "/greeting — обновить своё приветствие",
        "В теме группы: /close — закрыть заказ, /return — вернуть заказ в созыв",
      ].join("\n")
    );
  } else {
    await ctx.reply(
      [
        "🧡 Команды клиента:",
        "/start — позвать собеседника или таро",
        "/close — попросить закрыть текущий диалог",
        "Мини-приложение открывается по кнопке «Точка опоры» слева от поля ввода.",
      ].join("\n")
    );
  }
});

// 4. /welcome и /weriti
bot.command("welcome", async (ctx) => {
  if (ctx.chat.type !== "private" || !ctx.from) return;
  const { isOwner } = await isStaff(ctx.from.id);
  if (!isOwner) {
    await ctx.reply("Команда доступна только владельцу.");
    return;
  }
  pendingCapture.set(ctx.from.id, { mode: "welcome" });
  await ctx.reply(
    "Отправьте следующим сообщением главное приветствие бота для команды /start (текст, премиум-эмодзи, фото, видео или гифку) — сохраню один в один."
  );
});

bot.command("weriti", async (ctx) => {
  if (ctx.chat.type !== "private" || !ctx.from) return;
  const { isOwner } = await isStaff(ctx.from.id);
  if (!isOwner) {
    await ctx.reply("Команда доступна только владельцу.");
    return;
  }

  const entities = ctx.message?.entities ?? [];
  const customEnt = entities.find((e) => e.type === "custom_emoji") as any;
  if (customEnt && ctx.message?.text) {
    const fallbackEmoji = ctx.message.text.slice(customEnt.offset, customEnt.offset + customEnt.length) || "✨";
    await pool.query(
      `UPDATE app_settings SET operator_custom_emoji_id = $1, operator_emoji_fallback = $2 WHERE id = 1`,
      [customEnt.custom_emoji_id, fallbackEmoji]
    );
    await emitEvent("settings.updated", "all", { operatorCustomEmojiId: customEnt.custom_emoji_id });
    await sendOperatorMessage(bot, ctx.chat.id, "Готово! Премиум-эмодзи оператора сохранён. Так будут выглядеть мои сообщения клиентам.");
    return;
  }

  pendingCapture.set(ctx.from.id, { mode: "weriti" });
  await ctx.reply(
    "Отправьте следующим сообщением ваш премиум-эмодзи для оператора Weriti (можно просто один эмодзи, или «Имя [премиум-эмодзи]»). Я автоматически достану его ID и покажу предпросмотр."
  );
});

async function sendAdminChats(chatId: number, staffId: number) {
  const { rows: orders } = await pool.query(
    `SELECT o.id, o.status, o.is_anonymous, o.category, o.last_message_preview, u.first_name
     FROM orders o
     JOIN users u ON u.telegram_id = o.client_id
     WHERE (o.main_admin_id = $1 OR o.temp_admin_id = $1)
       AND o.status IN ('active', 'close_requested')
     ORDER BY CASE WHEN o.status = 'close_requested' THEN 0 ELSE 1 END, o.updated_at DESC`,
    [staffId]
  );

  if (orders.length === 0) {
    await bot.api.sendMessage(chatId, "Сейчас у вас нет активных диалогов.");
    return;
  }

  const kb = new InlineKeyboard();
  const lines = [`💬 Ваши активные чаты (${orders.length}):`];
  for (const o of orders) {
    const label = o.is_anonymous ? `Аноним #${o.id}` : `${o.first_name ?? "Клиент"} #${o.id}`;
    const cat = o.category === "tarot" ? "Таро" : "Общение";
    lines.push(`• ${label} (${cat})${o.status === "close_requested" ? " — 🟠 просит закрыть" : ""}`);
    if (o.last_message_preview) lines.push(`  «${o.last_message_preview}»`);
    kb.text(`✅ Закрыть #${o.id}`, `admin_close:${o.id}`).text(`🔄 В созыв #${o.id}`, `return_order:${o.id}`).row();
  }
  await bot.api.sendMessage(chatId, lines.join("\n"), { reply_markup: kb });
}

async function sendStaffStatus(chatId: number, staffId: number) {
  const { rows } = await pool.query(
    `SELECT a.*,
       (SELECT COUNT(*)::int FROM orders o WHERE o.status IN ('active', 'close_requested') AND (o.main_admin_id = a.telegram_id OR o.temp_admin_id = a.telegram_id)) AS load,
       (SELECT ROUND(AVG(r.stars)::numeric, 1) FROM order_ratings r WHERE r.admin_id = a.telegram_id AND r.admin_role = 'main') AS rating,
       EXISTS (SELECT 1 FROM admin_vacations v WHERE v.admin_id = a.telegram_id AND v.vacation_date = CURRENT_DATE AND v.status = 'approved') AS on_vac
     FROM admins a WHERE a.telegram_id = $1`,
    [staffId]
  );
  const a = rows[0];
  if (!a) {
    await bot.api.sendMessage(chatId, "Ваш профиль админа ещё не создан — просто возьмите любой заказ.");
    return;
  }
  await bot.api.sendMessage(
    chatId,
    [
      `👤 ${a.display_name} (${a.tag})`,
      `Категория: ${a.category === "tarot" ? "Таро" : "Общение"}`,
      `Загрузка: ${a.load} из ${a.max_clients}`,
      `Рейтинг: ⭐ ${a.rating ?? "5.0"}`,
      `Статус: ${a.on_vac ? "🏖 В отпуске сегодня" : "🟢 На смене"}`,
    ].join("\n")
  );
}

async function sendOwnerStats(chatId: number) {
  const { rows: today } = await pool.query(
    `SELECT
       COUNT(*) FILTER (WHERE category = 'chat')::int AS chat_cnt,
       COUNT(*) FILTER (WHERE category = 'tarot')::int AS tarot_cnt
     FROM orders WHERE created_at::date = CURRENT_DATE`
  );
  const { rows: active } = await pool.query(
    `SELECT COUNT(*)::int AS cnt FROM orders WHERE status IN ('active', 'close_requested')`
  );
  const { rows: queued } = await pool.query(
    `SELECT COUNT(*)::int AS cnt FROM orders WHERE status IN ('calling', 'queued')`
  );
  const { rows: rating } = await pool.query(
    `SELECT COALESCE(ROUND(AVG(stars)::numeric, 1), 5.0) AS avg FROM order_ratings`
  );

  await bot.api.sendMessage(
    chatId,
    [
      "📈 Сводка Точки опоры на сегодня:",
      `• Общение: ${today[0].chat_cnt}`,
      `• Таро: ${today[0].tarot_cnt}`,
      `• Сейчас в работе: ${active[0].cnt}`,
      `• Ждут в очереди / созыве: ${queued[0].cnt}`,
      `• Средняя оценка: ⭐ ${rating[0].avg}`,
    ].join("\n")
  );
}

async function sendPetCard(chatId: number, staffId: number) {
  await pool.query("INSERT INTO pets (owner_telegram_id) VALUES ($1) ON CONFLICT DO NOTHING", [staffId]);
  const { rows } = await pool.query("SELECT * FROM pets WHERE owner_telegram_id = $1", [staffId]);
  const p = rows[0];
  const stageMap: Record<string, string> = { drop: "Капля", blot: "Клякса", stroke: "Мазок", smile: "Смайл" };
  const kb = new InlineKeyboard()
    .text("🎨 Краска", `pet_care:${p.id}:paint`)
    .text("🌙 Спать", `pet_care:${p.id}:sleep`)
    .text("⚽ Играть", `pet_care:${p.id}:play`)
    .row()
    .text("🔗 Пригласить клиента (2 ч)", `pet_invite:${p.id}`);

  await bot.api.sendMessage(
    chatId,
    `💧 Питомец: ${stageMap[p.stage] ?? "Капля"} (рост: ${Math.min(100, Number(p.xp))}/100)\n🎨 Краска: ${p.paint}% · 🌙 Сон: ${p.sleep}% · 😊 Настроение: ${p.mood}%`,
    { reply_markup: kb }
  );
}

bot.command("chats", async (ctx) => {
  if (ctx.chat.type !== "private" || !ctx.from) return;
  const { isOwner, isAdmin } = await isStaff(ctx.from.id);
  if (!isOwner && !isAdmin) return;
  await sendAdminChats(ctx.chat.id, ctx.from.id);
});

bot.command("status", async (ctx) => {
  if (ctx.chat.type !== "private" || !ctx.from) return;
  const { isOwner, isAdmin } = await isStaff(ctx.from.id);
  if (!isOwner && !isAdmin) return;
  await sendStaffStatus(ctx.chat.id, ctx.from.id);
});

bot.command("stats", async (ctx) => {
  if (ctx.chat.type !== "private" || !ctx.from) return;
  const { isOwner } = await isStaff(ctx.from.id);
  if (!isOwner) return;
  await sendOwnerStats(ctx.chat.id);
});

bot.command("pet", async (ctx) => {
  if (ctx.chat.type !== "private" || !ctx.from) return;
  const { isOwner, isAdmin } = await isStaff(ctx.from.id);
  if (!isOwner && !isAdmin) return;
  await sendPetCard(ctx.chat.id, ctx.from.id);
});

bot.command("backup", async (ctx) => {
  if (ctx.chat.type !== "private" || !ctx.from) return;
  const { isOwner } = await isStaff(ctx.from.id);
  if (!isOwner) return;
  await ctx.reply("Создаю бэкап базы данных и отправляю в канал-склад...");
  try {
    const res = await runBackup(bot, "manual", ctx.from.id);
    await ctx.reply(`✅ Бэкап готов! Размер: ${(res.sizeBytes / 1024).toFixed(1)} КБ.`);
  } catch (e: any) {
    await ctx.reply(`Ошибка бэкапа: ${e?.message ?? "неизвестная ошибка"}`);
  }
});

bot.command("addadmin", async (ctx) => {
  if (ctx.chat.type !== "private" || !ctx.from) return;
  const { isOwner } = await isStaff(ctx.from.id);
  if (!isOwner) return;

  const parts = (ctx.match ?? "").trim().split(/\s+/);
  if (parts.length < 4) {
    await ctx.reply("Формат: /addadmin <TelegramID> <Имя> <@tag> <chat|tarot>\nПример: /addadmin 123456789 Рина @opora_rina chat");
    return;
  }
  const [idStr, displayName, rawTag, rawCat] = parts;
  const telegramId = Number(idStr);
  const tag = rawTag.startsWith("@") ? rawTag : `@${rawTag}`;
  const category = rawCat === "tarot" ? "tarot" : "chat";
  if (!telegramId) {
    await ctx.reply("Некорректный Telegram ID.");
    return;
  }
  const settings = await ensureSettings();
  await pool.query(
    `INSERT INTO admins (telegram_id, display_name, tag, category, max_clients, is_active)
     VALUES ($1, $2, $3, $4, $5, TRUE)
     ON CONFLICT (telegram_id) DO UPDATE
     SET display_name = EXCLUDED.display_name, tag = EXCLUDED.tag, category = EXCLUDED.category, is_active = TRUE, fired_at = NULL`,
    [telegramId, displayName, tag, category, settings.default_max_clients]
  );
  await pool.query("INSERT INTO pets (owner_telegram_id) VALUES ($1) ON CONFLICT DO NOTHING", [telegramId]);
  await emitEvent("admin.updated", "all", { adminId: telegramId });
  await ctx.reply(`✅ Админ ${displayName} (${tag}, ${category === "tarot" ? "Таро" : "Общение"}) добавлен!`);
});

bot.command("close", async (ctx) => {
  if (!ctx.from) return;

  if ((ctx.chat.type === "supergroup" || ctx.chat.type === "group") && ctx.message?.message_thread_id) {
    const { isOwner, isAdmin } = await isStaff(ctx.from.id);
    if (!isOwner && !isAdmin) return;
    const { rows } = await pool.query(
      `SELECT id FROM orders WHERE group_chat_id = $1 AND topic_id = $2 AND status IN ('active', 'close_requested') ORDER BY id DESC LIMIT 1`,
      [ctx.chat.id, ctx.message.message_thread_id]
    );
    if (!rows[0]) {
      await ctx.reply("В этой теме нет активного заказа.");
      return;
    }
    await closeOrder(bot, Number(rows[0].id), ctx.from.id);
    return;
  }

  if (ctx.chat.type !== "private") return;
  const { rows } = await pool.query(
    `SELECT * FROM orders WHERE client_id = $1 AND status IN ('active', 'close_requested') LIMIT 1`,
    [ctx.from.id]
  );
  const order = rows[0];
  if (!order) {
    await sendOperatorMessage(bot, ctx.from.id, "У вас сейчас нет активного диалога.");
    return;
  }

  await pool.query(`UPDATE orders SET status = 'close_requested', close_requested_at = NOW() WHERE id = $1`, [order.id]);

  const adminId = Number(order.temp_admin_id ?? order.main_admin_id);
  const kb = new InlineKeyboard()
    .text("✅ Закрыть", `admin_close:${order.id}`)
    .text("Оставить", `admin_keep:${order.id}`);

  if (adminId) {
    await bot.api
      .sendMessage(adminId, `Клиент по заказу #${order.id} просит закрыть диалог.`, { reply_markup: kb })
      .catch(() => {});
  }
  if (order.group_chat_id && order.topic_id) {
    await bot.api
      .sendMessage(Number(order.group_chat_id), `🟠 Клиент просит закрыть диалог #${order.id}.`, {
        message_thread_id: Number(order.topic_id),
        reply_markup: kb,
      })
      .catch(() => {});
  }

  await sendOperatorMessage(
    bot,
    ctx.from.id,
    "Запрос на завершение отправлен вашему собеседнику. Как только он подтвердит, обращение закроется."
  );
  await emitEvent("order.close_requested", "admin", { orderId: order.id }, adminId);
});

bot.command("return", async (ctx) => {
  if (!ctx.from || !ctx.message?.message_thread_id) return;
  const { isOwner, isAdmin } = await isStaff(ctx.from.id);
  if (!isOwner && !isAdmin) return;
  const { rows } = await pool.query(
    `SELECT id FROM orders WHERE group_chat_id = $1 AND topic_id = $2 AND status IN ('active', 'close_requested') ORDER BY id DESC LIMIT 1`,
    [ctx.chat.id, ctx.message.message_thread_id]
  );
  if (!rows[0]) return;
  await returnOrderToCall(bot, Number(rows[0].id), ctx.from.id);
});

bot.command("greeting", async (ctx) => {
  if (ctx.chat.type !== "private" || !ctx.from) return;
  const { isOwner, isAdmin } = await isStaff(ctx.from.id);
  if (!isOwner && !isAdmin) {
    await ctx.reply("Команда доступна только команде.");
    return;
  }

  const arg = ctx.match?.trim();
  let targetAdminId: number = ctx.from.id;

  if (isOwner && arg) {
    const tag = arg.startsWith("@") ? arg : `@${arg}`;
    const { rows } = await pool.query("SELECT telegram_id FROM admins WHERE tag = $1", [tag]);
    if (!rows[0]) {
      await ctx.reply(`Админ с тегом ${tag} не найден.`);
      return;
    }
    targetAdminId = Number(rows[0].telegram_id);
  } else if (isOwner) {
    await ensureOwnerAdminRow(ctx.from);
  }

  pendingCapture.set(ctx.from.id, { mode: "greeting", targetAdminId });
  await ctx.reply("Отправьте следующим сообщением пост приветствия (текст, премиум-эмодзи, фото или видео) — сохраню один в один.");
});

bot.command("bye", async (ctx) => {
  if (ctx.chat.type !== "private" || !ctx.from) return;
  const { isOwner } = await isStaff(ctx.from.id);
  if (!isOwner) {
    await ctx.reply("Команда доступна только владельцу.");
    return;
  }
  pendingCapture.set(ctx.from.id, { mode: "bye" });
  await ctx.reply("Отправьте пост прощания от Weriti. Используйте {admin_name} для подстановки имени админа.");
});

bot.command("post", async (ctx) => {
  if (ctx.chat.type !== "private" || !ctx.from) return;
  const { isOwner } = await isStaff(ctx.from.id);
  if (!isOwner) return;
  pendingCapture.set(ctx.from.id, { mode: "post" });
  await ctx.reply("Отправьте сообщение, которое нужно опубликовать и закрепить в канале проекта.");
});

// /cast берёт скорость (до 30/сек) и закрепление из настроек мини-приложения (раздел 18 ТЗ)
bot.command("cast", async (ctx) => {
  if (ctx.chat.type !== "private" || !ctx.from) return;
  const { isOwner } = await isStaff(ctx.from.id);
  if (!isOwner) return;

  const raw = (ctx.match ?? "").trim();
  const [audience, ...rest] = raw.split(/\s+/);
  const text = rest.join(" ").trim();

  if (!["all", "streak", "admins"].includes(audience) || !text) {
    await ctx.reply("Формат: /cast all|streak|admins Текст рассылки\nКартинку можно приложить, ответив этой командой на фото.");
    return;
  }

  const settings = await ensureSettings();
  const ratePerSec = Math.min(30, Math.max(1, Number(settings.cast_default_rate || 20)));
  const delayMs = Math.ceil(1000 / ratePerSec);
  const shouldPin = Boolean(settings.cast_default_pin);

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

  await ctx.reply(
    `Запускаю рассылку (${audience}) на ${recipients.length} получателей (${ratePerSec} сообщ/сек${shouldPin ? ", с закреплением" : ""})...`
  );

  let sent = 0;
  let failed = 0;
  for (const uid of recipients) {
    try {
      const msg = photoFileId
        ? await bot.api.sendPhoto(uid, photoFileId, { caption: text })
        : await bot.api.sendMessage(uid, text);
      if (shouldPin && msg?.message_id) {
        await bot.api.pinChatMessage(uid, msg.message_id, { disable_notification: true }).catch(() => {});
      }
      sent++;
    } catch {
      failed++;
    }
    await new Promise((r) => setTimeout(r, delayMs));
  }

  await logAudit(ctx.from.id, "owner", "broadcast.sent", "cast", audience, { sent, failed, ratePerSec, shouldPin });
  await ctx.reply(`Рассылка завершена.\nУспешно: ${sent}\nНе удалось: ${failed}`);
});

bot.command(["ban", "unban"], async (ctx) => {
  if (!ctx.from) return;
  const { isOwner } = await isStaff(ctx.from.id);
  if (!isOwner) return;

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
  await ctx.reply(isBan ? "🚫 Клиент заблокирован." : "✅ Клиент разблокирован.");
});

bot.on("callback_query:data", async (ctx) => {
  const data = ctx.callbackQuery.data;
  const from = ctx.from;

  if (data === "toggle:anon") {
    await upsertUser(from);
    await pool.query("UPDATE users SET anonymous_mode = NOT anonymous_mode WHERE telegram_id = $1", [from.id]);
    const kb = await buildClientStartKeyboard(from.id);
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
    const res = await claimOrder(bot, orderId, from.id, from);
    await ctx.answerCallbackQuery({ text: res.message, show_alert: !res.ok });
    if (res.ok && ctx.callbackQuery.message) {
      const oldText = ctx.callbackQuery.message.text ?? "";
      if (oldText.startsWith("🔔")) {
        await ctx.editMessageText(`${oldText}\n\n✅ Взял(а) ${res.adminTag ?? ""}`).catch(() => {});
      }
    }
    return;
  }

  if (data.startsWith("return_order:")) {
    const orderId = Number(data.split(":")[1]);
    const { isOwner, isAdmin } = await isStaff(from.id);
    if (!isOwner && !isAdmin) {
      await ctx.answerCallbackQuery({ text: "Только для админов", show_alert: true });
      return;
    }
    const res = await returnOrderToCall(bot, orderId, from.id);
    await ctx.answerCallbackQuery(res.message);
    return;
  }

  if (data.startsWith("admin_close:")) {
    const orderId = Number(data.split(":")[1]);
    const { isOwner, isAdmin } = await isStaff(from.id);
    if (!isOwner && !isAdmin) {
      await ctx.answerCallbackQuery({ text: "Только для админов", show_alert: true });
      return;
    }
    await closeOrder(bot, orderId, from.id);
    await ctx.answerCallbackQuery("Диалог закрыт");
    if (ctx.chat?.type === "private") {
      await ctx.editMessageText(`✅ Диалог #${orderId} закрыт.`).catch(() => {});
    }
    return;
  }

  if (data.startsWith("admin_keep:")) {
    const orderId = Number(data.split(":")[1]);
    await pool.query(`UPDATE orders SET status = 'active' WHERE id = $1 AND status = 'close_requested'`, [orderId]);
    await ctx.answerCallbackQuery("Диалог оставлен открытым");
    await ctx.editMessageText(`Диалог #${orderId} продолжен.`).catch(() => {});
    await emitEvent("order.updated", "all", { orderId, status: "active" });
    return;
  }

  if (data === "staff:chats") {
    await ctx.answerCallbackQuery();
    await sendAdminChats(from.id, from.id);
    return;
  }
  if (data === "staff:status") {
    await ctx.answerCallbackQuery();
    await sendStaffStatus(from.id, from.id);
    return;
  }
  if (data === "staff:pet") {
    await ctx.answerCallbackQuery();
    await sendPetCard(from.id, from.id);
    return;
  }
  if (data === "staff:greeting") {
    const { isOwner } = await isStaff(from.id);
    if (isOwner) await ensureOwnerAdminRow(from);
    pendingCapture.set(from.id, { mode: "greeting", targetAdminId: from.id });
    await ctx.answerCallbackQuery();
    await bot.api.sendMessage(from.id, "Отправьте следующим сообщением ваш новый пост приветствия (текст, премиум-эмодзи, фото или видео) — сохраню один в один.");
    return;
  }
  if (data === "staff:vac_today") {
    const { isOwner } = await isStaff(from.id);
    if (isOwner) await ensureOwnerAdminRow(from);
    await pool.query(
      `INSERT INTO admin_vacations (admin_id, vacation_date, status, approved_by)
       VALUES ($1, CURRENT_DATE, $2, $3)
       ON CONFLICT (admin_id, vacation_date) DO UPDATE SET status = EXCLUDED.status`,
      [from.id, isOwner ? "approved" : "pending", isOwner ? from.id : null]
    );
    await emitEvent("vacation.updated", "all", { adminId: from.id });
    await ctx.answerCallbackQuery(isOwner ? "Выходной на сегодня включён" : "Заявка отправлена владельцу");
    return;
  }
  if (data === "owner:welcome") {
    const { isOwner } = await isStaff(from.id);
    if (!isOwner) return ctx.answerCallbackQuery({ text: "Только для владельца", show_alert: true });
    pendingCapture.set(from.id, { mode: "welcome" });
    await ctx.answerCallbackQuery();
    await bot.api.sendMessage(from.id, "Отправьте новым сообщением главное приветствие бота для /start (текст, премиум-эмодзи, фото или видео) — сохраню один в один.");
    return;
  }
  if (data === "owner:weriti") {
    const { isOwner } = await isStaff(from.id);
    if (!isOwner) return ctx.answerCallbackQuery({ text: "Только для владельца", show_alert: true });
    pendingCapture.set(from.id, { mode: "weriti" });
    await ctx.answerCallbackQuery();
    await bot.api.sendMessage(from.id, "Отправьте следующим сообщением премиум-эмодзи для оператора Weriti (можно просто один эмодзи) — я автоматически достану его ID.");
    return;
  }
  if (data === "owner:bye") {
    const { isOwner } = await isStaff(from.id);
    if (!isOwner) return ctx.answerCallbackQuery({ text: "Только для владельца", show_alert: true });
    pendingCapture.set(from.id, { mode: "bye" });
    await ctx.answerCallbackQuery();
    await bot.api.sendMessage(from.id, "Отправьте шаблон прощания от Weriti. Используйте {admin_name} для имени админа.");
    return;
  }
  if (data === "owner:stats") {
    const { isOwner } = await isStaff(from.id);
    if (!isOwner) return ctx.answerCallbackQuery({ text: "Только для владельца", show_alert: true });
    await ctx.answerCallbackQuery();
    await sendOwnerStats(from.id);
    return;
  }
  if (data === "owner:backup") {
    const { isOwner } = await isStaff(from.id);
    if (!isOwner) return ctx.answerCallbackQuery({ text: "Только для владельца", show_alert: true });
    await ctx.answerCallbackQuery("Запускаю бэкап...");
    try {
      const res = await runBackup(bot, "manual", from.id);
      await bot.api.sendMessage(from.id, `✅ Бэкап отправлен в канал-склад (${(res.sizeBytes / 1024).toFixed(1)} КБ).`);
    } catch (e: any) {
      await bot.api.sendMessage(from.id, `Ошибка бэкапа: ${e?.message}`);
    }
    return;
  }

  // Питомец в боте: пороги роста 0-24 / 25-49 / 50-74 / 75-100, краска +2, игра +3 (раздел 05 ТЗ)
  if (data.startsWith("pet_care:")) {
    const [, petIdStr, action] = data.split(":");
    const petId = Number(petIdStr);
    const { rows } = await pool.query("SELECT * FROM pets WHERE id = $1", [petId]);
    if (!rows[0]) return ctx.answerCallbackQuery("Питомец не найден");
    let { paint, sleep, mood, xp } = rows[0];
    if (action === "paint") {
      paint = Math.min(100, Number(paint) + 25);
      xp = Math.min(100, Number(xp) + 2);
    } else if (action === "sleep") {
      sleep = Math.min(100, Number(sleep) + 30);
    } else if (action === "play") {
      mood = Math.min(100, Number(mood) + 25);
      sleep = Math.max(0, Number(sleep) - 5);
      xp = Math.min(100, Number(xp) + 3);
    }
    const stage = xp >= 75 ? "smile" : xp >= 50 ? "stroke" : xp >= 25 ? "blot" : "drop";
    await pool.query(
      `UPDATE pets SET paint = $2, sleep = $3, mood = $4, xp = $5, stage = $6, last_decay_at = NOW() WHERE id = $1`,
      [petId, paint, sleep, mood, xp, stage]
    );
    await emitEvent("pet.updated", "all", { petId, stage, paint, sleep, mood, xp });
    await ctx.answerCallbackQuery("Капля довольна! 🧡");
    const stageMap: Record<string, string> = { drop: "Капля", blot: "Клякса", stroke: "Мазок", smile: "Смайл" };
    await ctx
      .editMessageText(
        `💧 Питомец: ${stageMap[stage]} (рост: ${xp}/100)\n🎨 Краска: ${paint}% · 🌙 Сон: ${sleep}% · 😊 Настроение: ${mood}%`,
        { reply_markup: ctx.callbackQuery.message?.reply_markup }
      )
      .catch(() => {});
    return;
  }

  if (data.startsWith("pet_invite:")) {
    const petId = Number(data.split(":")[1]);
    const token = crypto.randomBytes(6).toString("hex");
    await pool.query(
      `INSERT INTO pet_invites (pet_id, token, expires_at) VALUES ($1, $2, NOW() + INTERVAL '2 hours')`,
      [petId, token]
    );
    const link = `https://t.me/${config.botUsername}?startapp=pet_${token}`;
    await ctx.answerCallbackQuery("Ссылка создана!");
    await bot.api.sendMessage(from.id, `🔗 Ссылка-приглашение к вашей Капле (действует 2 часа):\n${link}`);
    return;
  }

  await ctx.answerCallbackQuery();
});

bot.on("my_chat_member", async (ctx) => {
  const chat = ctx.chat;
  if (chat.type !== "supergroup" && chat.type !== "group") return;
  const oldStatus = ctx.myChatMember.old_chat_member.status;
  const newStatus = ctx.myChatMember.new_chat_member.status;

  if ((oldStatus === "left" || oldStatus === "kicked") && (newStatus === "member" || newStatus === "administrator")) {
    const { rows } = await pool.query(
      "SELECT id FROM work_groups WHERE chat_id = $1 AND status = 'active'",
      [chat.id]
    );
    if (rows[0]) return;

    await bot.api
      .sendMessage(
        chat.id,
        "👋 Чтобы подключить эту группу к Точке опоры:\n1) Включите «Темы» и выдайте боту права администратора («Управление темами»);\n2) Отправьте сюда команду /connect КОД (из вкладки «Группы» мини-приложения) в течение 5 минут, иначе я автоматически выйду."
      )
      .catch(() => {});

    const oldTimer = pendingGroupLeaves.get(chat.id);
    if (oldTimer) clearTimeout(oldTimer);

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

bot.on("edited_message", async (ctx) => {
  if (ctx.chat.type === "supergroup" || ctx.chat.type === "group") {
    const txt = ctx.editedMessage.text ?? "";
    if (/OPORA-[A-Z0-9]{6}/i.test(txt)) {
      await tryConnectGroupByCode(ctx.chat, txt);
    }
  }
});

bot.on("message", async (ctx) => {
  if (!ctx.from) return;

  if (ctx.chat.type === "private") {
    const capture = pendingCapture.get(ctx.from.id);
    if (capture) {
      pendingCapture.delete(ctx.from.id);
      const settings = await ensureSettings();
      const storageId = Number(settings.storage_channel_id ?? config.storageChannelId);

      if (capture.mode === "weriti") {
        const text = ctx.message.text ?? "";
        const entities = ctx.message.entities ?? [];
        const customEnt = entities.find((e) => e.type === "custom_emoji") as any;

        if (customEnt) {
          const fallbackEmoji = text.slice(customEnt.offset, customEnt.offset + customEnt.length) || "✨";
          const cleanedName = text.replace(fallbackEmoji, "").trim().slice(0, 32);
          await pool.query(
            `UPDATE app_settings
             SET operator_custom_emoji_id = $1,
                 operator_emoji_fallback = $2,
                 operator_name = COALESCE(NULLIF($3, ''), operator_name)
             WHERE id = 1`,
            [customEnt.custom_emoji_id, fallbackEmoji, cleanedName]
          );
          await emitEvent("settings.updated", "all", { operatorCustomEmojiId: customEnt.custom_emoji_id });
          await sendOperatorMessage(
            bot,
            ctx.chat.id,
            `Премиум-эмодзи сохранён (ID: ${customEnt.custom_emoji_id})! Так теперь выглядят все мои сообщения клиентам.`
          );
          return;
        }

        if (/^\d{10,}$/.test(text.trim())) {
          await pool.query(`UPDATE app_settings SET operator_custom_emoji_id = $1 WHERE id = 1`, [text.trim()]);
          await emitEvent("settings.updated", "all", { operatorCustomEmojiId: text.trim() });
          await sendOperatorMessage(bot, ctx.chat.id, `ID премиум-эмодзи сохранён (${text.trim()}).`);
          return;
        }

        if (text.trim()) {
          await pool.query(
            `UPDATE app_settings SET operator_emoji_fallback = $1, operator_custom_emoji_id = NULL WHERE id = 1`,
            [text.trim().slice(0, 8)]
          );
          await emitEvent("settings.updated", "all", { operatorEmojiFallback: text.trim().slice(0, 8) });
          await sendOperatorMessage(
            bot,
            ctx.chat.id,
            "Обычный эмодзи оператора обновлён! (Чтобы поставить премиум-эмодзи, отправьте анимированный Telegram Premium эмодзи через /weriti)."
          );
          return;
        }
        await ctx.reply("Не нашёл эмодзи в сообщении. Попробуйте ещё раз через /weriti.");
        return;
      }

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
        await ctx.reply("✅ Объявление опубликовано и закреплено в канале проекта.");
        return;
      }

      let storedMsgId: number | null = null;
      if (storageId) {
        try {
          const copied = await bot.api.copyMessage(storageId, ctx.chat.id, ctx.message.message_id);
          storedMsgId = copied.message_id;
        } catch {}
      }

      if (capture.mode === "welcome") {
        await pool.query(
          `UPDATE app_settings
           SET bot_welcome_message_id = $1,
               bot_welcome_text = $2,
               bot_welcome_entities = $3::jsonb,
               bot_welcome_media_type = $4,
               bot_welcome_file_id = $5
           WHERE id = 1`,
          [storedMsgId, text, entities ? JSON.stringify(entities) : null, mediaType, fileId]
        );
        await logAudit(ctx.from.id, "owner", "welcome.updated", "settings", 1);
        await emitEvent("settings.updated", "all", { welcomeUpdated: true });
        await ctx.reply("✅ Главное приветствие бота для /start сохранено один в один! Проверьте командой /start.");
        return;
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
        await emitEvent("admin.updated", "all", { adminId: capture.targetAdminId });
        await ctx.reply("✅ Пост приветствия админа сохранён один в один.");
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
        await emitEvent("settings.updated", "all", { byeUpdated: true });
        await ctx.reply("✅ Шаблон прощания от Weriti сохранён.");
        return;
      }
      return;
    }

    const { rows: reviewOrders } = await pool.query(
      `SELECT id FROM orders
       WHERE client_id = $1 AND status = 'closed' AND awaiting_review = TRUE
       ORDER BY closed_at DESC LIMIT 1`,
      [ctx.from.id]
    );
    if (reviewOrders[0] && ctx.message.text && !ctx.message.text.startsWith("/")) {
      const orderId = Number(reviewOrders[0].id);
      const { rows: hasRating } = await pool.query("SELECT id FROM order_ratings WHERE order_id = $1 LIMIT 1", [orderId]);
      if (hasRating[0]) {
        await pool.query(`UPDATE order_ratings SET review_text = $2 WHERE order_id = $1`, [
          orderId,
          ctx.message.text.slice(0, 1000),
        ]);
        await pool.query(`UPDATE orders SET awaiting_review = FALSE WHERE id = $1`, [orderId]);
        const settings = await ensureSettings();
        await sendOperatorMessage(
          bot,
          ctx.from.id,
          settings.weriti_thanks_text || "Спасибо за ваш отзыв! Будем рады видеть вас снова."
        );
        await finalizeTopicWithRating(bot, orderId);
        await emitEvent("order.rated", "owner", { orderId });
        return;
      }
    }

    const { rows: activeOrders } = await pool.query(
      `SELECT * FROM orders
       WHERE client_id = $1 AND status IN ('active', 'close_requested', 'calling', 'queued')
       ORDER BY id DESC LIMIT 1`,
      [ctx.from.id]
    );
    const order = activeOrders[0];
    if (!order || !order.group_chat_id) return;

    const preview = (ctx.message.text ?? ctx.message.caption ?? "[Медиа]").slice(0, 120);
    const settings = await ensureSettings();

    if (Boolean(settings.crisis_help_enabled ?? true) && detectSelfHarm(ctx.message.text ?? ctx.message.caption)) {
      await sendOperatorMessage(bot, ctx.from.id, settings.crisis_help_text || config.crisisHelpText);
      await pool.query(`UPDATE orders SET self_harm_flagged = TRUE WHERE id = $1`, [order.id]);

      const { rows: allAdmins } = await pool.query("SELECT tag FROM admins WHERE is_active = TRUE");
      const allTags = allAdmins.map((a) => a.tag).join(" ");
      await bot.api
        .sendMessage(
          Number(order.group_chat_id),
          `🚨 СРОЧНО! Клиент по заказу #${order.id} написал о возможном самоповреждении. Вся смена: ${allTags}`,
          { message_thread_id: order.topic_id ? Number(order.topic_id) : undefined }
        )
        .catch(() => {});
    }

    await bot.api.copyMessage(Number(order.group_chat_id), ctx.chat.id, ctx.message.message_id, {
      message_thread_id: order.topic_id ? Number(order.topic_id) : undefined,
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
    await emitEvent("order.updated", "admin", { orderId: order.id, preview }, activeAdminId || null);
    return;
  }

  if (ctx.chat.type === "supergroup" || ctx.chat.type === "group") {
    const msgText = ctx.message.text?.trim() ?? "";

    if (/OPORA-[A-Z0-9]{6}/i.test(msgText)) {
      await tryConnectGroupByCode(ctx.chat, msgText);
      return;
    }

    const topicId = ctx.message.message_thread_id;
    if (!topicId || ctx.from.is_bot) return;
    if (msgText.startsWith("/")) return;

    const { isOwner, isAdmin } = await isStaff(ctx.from.id);
    if (!isOwner && !isAdmin) return;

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

async function startPollingWithRetry() {
  let attempt = 0;
  while (true) {
    try {
      await bot.api.deleteWebhook({ drop_pending_updates: false }).catch(() => {});
      console.log(`[bot] Запуск в режиме long polling (попытка ${attempt + 1})...`);
      await bot.start({
        onStart: (me) => console.log(`[bot] Онлайн как @${me.username}`),
      });
      return;
    } catch (err: any) {
      const is409 =
        (err instanceof GrammyError && err.error_code === 409) ||
        String(err?.message ?? "").includes("409");
      if (is409 && attempt < 15) {
        attempt++;
        const delayMs = Math.min(10_000, 2500 * attempt);
        console.warn(`[bot] Конфликт 409 (старый экземпляр выключается). Повтор через ${delayMs / 1000} с...`);
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      throw err;
    }
  }
}

async function bootstrap() {
  await ensureSettings();
  await ensureOwnerAdminRow();
  await configureBotUi();
  await startPgListener(bot);
  const httpServer = startHttpServer(bot);
  const stopScheduler = startScheduler(bot);

  const shutdown = async (signal: string) => {
    console.log(`[bot] Получен сигнал ${signal}, аккуратно завершаем работу...`);
    stopScheduler();
    await bot.stop().catch(() => {});
    httpServer.close();
    await stopPgListener();
    await pool.end().catch(() => {});
    process.exit(0);
  };

  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));

  if (config.botMode === "webhook" && config.webhookUrl) {
    await bot.api.setWebhook(config.webhookUrl, {
      secret_token: config.webhookSecret || undefined,
    });
    console.log(`[bot] Webhook установлен: ${config.webhookUrl}`);
  } else {
    await startPollingWithRetry();
  }
}

bootstrap().catch((err) => {
  console.error("[bootstrap] Критическая ошибка:", err);
  process.exit(1);
});
