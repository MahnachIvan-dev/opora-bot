import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pool, ensureSettings, ensureOwnerAdminRow } from "./db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sqlPath = path.resolve(__dirname, "../001_init.sql");

async function run() {
  const sql = await fs.readFile(sqlPath, "utf-8");
  await pool.query(sql);
  await ensureSettings();
  await ensureOwnerAdminRow();
  console.log("[migrate] Схема БД успешно применена.");
  await pool.end();
}

run().catch((err) => {
  console.error("[migrate] Ошибка:", err);
  process.exit(1);
});
