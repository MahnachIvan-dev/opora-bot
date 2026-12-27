import { pool, emitEvent } from "./db.js";

export async function recordMutualMessage(
  clientId: number,
  adminId: number,
  sender: "client" | "admin"
) {
  const col = sender === "client" ? "client_wrote_date" : "admin_wrote_date";

  const { rows } = await pool.query(
    `
    INSERT INTO streaks (client_id, admin_id, ${col})
    VALUES ($1, $2, CURRENT_DATE)
    ON CONFLICT (client_id, admin_id)
    DO UPDATE SET ${col} = CURRENT_DATE
    RETURNING *;
    `,
    [clientId, adminId]
  );

  const s = rows[0];
  const today = new Date().toISOString().slice(0, 10);
  const clientDate = s.client_wrote_date ? new Date(s.client_wrote_date).toISOString().slice(0, 10) : null;
  const adminDate = s.admin_wrote_date ? new Date(s.admin_wrote_date).toISOString().slice(0, 10) : null;
  const lastMutual = s.last_mutual_date ? new Date(s.last_mutual_date).toISOString().slice(0, 10) : null;

  if (clientDate === today && adminDate === today && lastMutual !== today) {
    let nextDays = 1;
    let pausesLeft = Number(s.pauses_left);

    if (lastMutual) {
      const diffMs = new Date(today).getTime() - new Date(lastMutual).getTime();
      const diffDays = Math.round(diffMs / 86_400_000);
      if (diffDays === 1) {
        nextDays = Number(s.current_days) + 1;
      } else if (diffDays === 2 && pausesLeft > 0) {
        // Пропуск 1 дня закрывается паузой из запаса
        pausesLeft -= 1;
        nextDays = Number(s.current_days) + 1;
        const missed = new Date(new Date(today).getTime() - 86_400_000).toISOString().slice(0, 10);
        await pool.query(
          `INSERT INTO streak_days (streak_id, day_date, status) VALUES ($1, $2, 'paused') ON CONFLICT DO NOTHING`,
          [s.id, missed]
        );
      } else {
        nextDays = 1;
      }
    }

    const longest = Math.max(Number(s.longest_days), nextDays);
    const unlockHeadphones = nextDays >= 30 || Boolean(s.headphones_unlocked);

    await pool.query(
      `
      UPDATE streaks
      SET current_days = $2,
          longest_days = $3,
          pauses_left = $4,
          last_mutual_date = CURRENT_DATE,
          headphones_unlocked = $5
      WHERE id = $1
      `,
      [s.id, nextDays, longest, pausesLeft, unlockHeadphones]
    );

    await pool.query(
      `INSERT INTO streak_days (streak_id, day_date, status) VALUES ($1, CURRENT_DATE, 'active') ON CONFLICT DO NOTHING`,
      [s.id]
    );

    if (unlockHeadphones) {
      await pool.query(
        `UPDATE pets SET has_headphones = TRUE WHERE owner_telegram_id = $1`,
        [adminId]
      );
    }

    await emitEvent("streak.updated", "client", { clientId, adminId, currentDays: nextDays }, clientId);
  }
}

export async function getClientBestStreak(clientId: number): Promise<number> {
  const { rows } = await pool.query<{ max_days: number }>(
    `SELECT COALESCE(MAX(current_days), 0)::int AS max_days FROM streaks WHERE client_id = $1`,
    [clientId]
  );
  return rows[0]?.max_days ?? 0;
}
