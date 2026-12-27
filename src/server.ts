import http from "node:http";
import pg from "pg";
import { Bot, webhookCallback } from "grammy";
import { config } from "./config.js";
import { createOrderFlow, closeOrder, finalizeTopicWithRating } from "./orders.js";
import { runBackup } from "./backup.js";
import { pool } from "./db.js";

interface SseClient {
  id: number;
  res: http.ServerResponse;
}

const sseClients = new Set<SseClient>();
let clientSeq = 0;

export async function startPgListener() {
  const client = new pg.Client({
    connectionString: config.databaseUrl,
    ssl: config.databaseUrl.includes("supabase") || config.databaseUrl.includes("neon")
      ? { rejectUnauthorized: false }
      : undefined,
  });

  await client.connect();
  await client.query("LISTEN realtime_events");

  client.on("notification", (msg) => {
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
  });

  client.on("error", (err) => {
    console.error("[pg-listen] error:", err);
  });

  console.log("[sse] PostgreSQL LISTEN realtime_events активен");
}

function readJsonBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) reject(new Error("Слишком большой запрос"));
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

    // CORS для мини-приложения на Vercel
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Internal-Secret");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, service: "opora-bot" }));
      return;
    }

    if (url.pathname === "/webhook" && handleWebhook && req.method === "POST") {
      await handleWebhook(req, res);
      return;
    }

    // Живой SSE поток (/api/stream)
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
      }, 25_000);

      req.on("close", () => {
        clearInterval(ping);
        sseClients.delete(client);
      });
      return;
    }

    // Внутренний RPC от мини-приложения (создать заказ с темой, закрыть заказ, бэкап, итог оценки)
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

        if (url.pathname === "/internal/backup") {
          const result = await runBackup(bot, "manual", body.ownerId ? Number(body.ownerId) : undefined);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, ...result }));
          return;
        }

        if (url.pathname === "/internal/rated") {
          await bot.api
            .sendMessage(Number(body.clientId), "Спасибо за оценку! Напишите короткий отзыв одним сообщением (или пропустите).")
            .catch(() => {});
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
}
