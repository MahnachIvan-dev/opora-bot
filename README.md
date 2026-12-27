# opora-bot (Репозиторий 1 — для Bothost.ru / VPS)

Telegram-бот проекта «Точка опоры» (Node.js 22, TypeScript, grammY, PostgreSQL, SSE, планировщик `quiet_hours` и бэкапы `pg_dump`).

## Запуск на Bothost.ru
1. Загрузите файлы из этого архива в GitHub-репозиторий `opora-bot` (или напрямую ZIP в Bothost).
2. В Supabase (SQL Editor) выполните `001_init.sql`.
3. В панели Bothost задайте переменные окружения из `.env.example` (`DATABASE_URL` — строка Session Pooler порт 5432).
4. Нажмите «Запустить».
