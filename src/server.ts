import http from "node:http";
import pg from "pg";
import { Bot, webhookCallback } from "grammy";
import { config } from "./config.js";
import {
  createOrderFlow,
  closeOrder,
  approveAdminChange,
  finalizeTopicWithRating,
  returnOrderToCall,
  setupTopicAndNotifyForOrder,
  sendOperatorMessage,
  executeBroadcast,
} from "./orders.js";
import { runBackup } from "./backup.js";
import { pool, ensureSettings } from "./db.js";

interface SseClient {
  id: number;
  res: http.ServerResponse;
}

const sseClients = new Set<SseClient>();
let clientSeq = 0;
let listenerClient: pg.Client | null = null;

export async function startPgListener(bot: Bot) {
  listenerClient = new pg.Client({
    connectionString: config.databaseUrl,
    ssl:
      config.databaseUrl.includes("supabase") || config.databaseUrl.includes("neon")
        ? { rejectUnauthorized: false }
        : undefined,
  });

  await listenerClient.connect();
  await listenerClient.query("LISTEN realtime_events");

  listenerClient.on("notification", async (msg) => {
    if (!msg.payload) return;
    let parsed: any;
    try {
      parsed = JSON.parse(msg.payload);
    } catch {
      return;
    }

    const frame = `id: ${parsed.id}\nevent: ${parsed.eventType}\ndata: ${JSON.stringify(parsed)}\n\n`;
    for (const c of sseClients) {
      c.res.write(frame);
    }

    try {
      const p = parsed.payload || {};
      if (parsed.eventType === "order.created_web" && p.orderId) {
        await setupTopicAndNotifyForOrder(bot, Number(p.orderId), true);
      } else if (parsed.eventType === "order.close_web" && p.orderId) {
        await closeOrder(bot, Number(p.orderId), Number(p.adminId || config.ownerTelegramId));
      } else if (parsed.eventType === "order.approve_change_web" && p.orderId) {
        await approveAdminChange(bot, Number(p.orderId), Number(p.adminId || config.ownerTelegramId));
      } else if (parsed.eventType === "order.return_web" && p.orderId) {
        await returnOrderToCall(bot, Number(p.orderId), Number(p.adminId || config.ownerTelegramId));
      } else if (parsed.eventType === "order.rated_web" && p.clientId) {
        const settings = await ensureSettings();
        const ratedMsg =
          settings.weriti_rated_text ||
          "Спасибо за оценку! Напишите короткий отзыв одним сообщением — он поможет нам стать лучше.";
        await sendOperatorMessage(bot, Number(p.clientId), ratedMsg);
      } else if (parsed.eventType === "broadcast.requested" && p.broadcastId) {
        await executeBroadcast(bot, Number(p.broadcastId));
      } else if (parsed.eventType === "backup.requested_web") {
        const res = await runBackup(bot, "manual", p.ownerId ? Number(p.ownerId) : undefined);
        if (p.ownerId) {
          await bot.api
            .sendMessage(
              Number(p.ownerId),
              `✅ Ручной бэкап отправлен в канал-склад (${(res.sizeBytes / 1024).toFixed(1)} КБ).`
            )
            .catch(() => {});
        }
      }
    } catch (err) {
      console.error("[pg-bridge] error handling event:", parsed.eventType, err);
    }
  });

  listenerClient.on("error", (err) => {
    console.error("[pg-listen] error:", err);
  });

  console.log("[sse] PostgreSQL LISTEN realtime_events активен (SSE + WebApp Bridge)");
}

export async function stopPgListener() {
  if (listenerClient) {
    await listenerClient.end().catch(() => {});
    listenerClient = null;
  }
}

function readJsonBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 2_000_000) reject(new Error("Слишком большой запрос"));
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("Некорректный JSON"));
      }
    });
    req.on("error", reject);
  });
}

export function startHttpServer(bot: Bot) {
  const handleWebhook =
    config.botMode === "webhook"
      ? webhookCallback(bot, "http", { secretToken: config.webhookSecret || undefined })
      : null;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Internal-Secret");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (url.pathname === "/health" || url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, service: "opora-bot", version: "6.0.0" }));
      return;
    }

    if (url.pathname === "/webhook" && handleWebhook && req.method === "POST") {
      await handleWebhook(req, res);
      return;
    }

    if (url.pathname === "/api/stream" && req.method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      res.write(": connected\n\n");

      const lastEventId = Number(req.headers["last-event-id"] ?? url.searchParams.get("lastEventId") ?? 0);
      if (lastEventId > 0) {
        const { rows } = await pool.query(
          `SELECT id, event_type, target_role, target_telegram_id, payload, created_at
           FROM realtime_events WHERE id > $1 ORDER BY id ASC LIMIT 50`,
          [lastEventId]
        );
        for (const r of rows) {
          const data = {
            id: Number(r.id),
            eventType: r.event_type,
            targetRole: r.target_role,
            targetTelegramId: r.target_telegram_id ? String(r.target_telegram_id) : null,
            payload: r.payload,
            createdAt: r.created_at,
          };
          res.write(`id: ${data.id}\nevent: ${data.eventType}\ndata: ${JSON.stringify(data)}\n\n`);
        }
      }

      const client: SseClient = { id: ++clientSeq, res };
      sseClients.add(client);

      const ping = setInterval(() => {
        res.write(": ping\n\n");
      }, 15_000);

      req.on("close", () => {
        clearInterval(ping);
        sseClients.delete(client);
      });
      return;
    }

    if (url.pathname.startsWith("/internal/") && req.method === "POST") {
      if (req.headers["x-internal-secret"] !== config.internalApiSecret) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Неверный секрет внутреннего API" }));
        return;
      }

      try {
        const body = await readJsonBody(req);

        if (url.pathname === "/internal/order") {
          const order = await createOrderFlow(bot, {
            clientId: Number(body.clientId),
            category: body.category === "tarot" ? "tarot" : "chat",
            requestedAdminId: body.requestedAdminId ? Number(body.requestedAdminId) : null,
            isDirect: Boolean(body.isDirect),
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, order }));
          return;
        }

        if (url.pathname === "/internal/close") {
          await closeOrder(bot, Number(body.orderId), Number(body.adminId));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        if (url.pathname === "/internal/approve-change") {
          await approveAdminChange(bot, Number(body.orderId), Number(body.adminId));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        if (url.pathname === "/internal/return-order") {
          const result = await returnOrderToCall(bot, Number(body.orderId), Number(body.adminId));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        }

        if (url.pathname === "/internal/backup") {
          const result = await runBackup(bot, "manual", body.ownerId ? Number(body.ownerId) : undefined);
          if (body.ownerId) {
            await bot.api
              .sendMessage(
                Number(body.ownerId),
                `✅ Ручной бэкап отправлен в канал-склад (${(result.sizeBytes / 1024).toFixed(1)} КБ).`
              )
              .catch(() => {});
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, ...result }));
          return;
        }

        if (url.pathname === "/internal/broadcast") {
          await executeBroadcast(bot, Number(body.broadcastId));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        if (url.pathname === "/internal/rated") {
          const settings = await ensureSettings();
          const ratedMsg =
            settings.weriti_rated_text ||
            "Спасибо за оценку! Напишите короткий отзыв одним сообщением — он поможет нам стать лучше.";
          await sendOperatorMessage(bot, Number(body.clientId), ratedMsg);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        if (url.pathname === "/internal/finalize-topic") {
          await finalizeTopicWithRating(bot, Number(body.orderId));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Неизвестный внутренний маршрут" }));
      } catch (err: any) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err?.message ?? "Внутренняя ошибка бота" }));
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Не найдено" }));
  });

  server.listen(config.port, "0.0.0.0", () => {
    console.log(`[http] Сервер бота и SSE запущен на 0.0.0.0:${config.port}`);
  });

  return server;
}
