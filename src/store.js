// Postgres snapshot store (Neon). The whole board state is one JSONB row,
// loaded on boot and written through after every mutation. One Render
// instance, so no write conflicts. If DATABASE_URL is absent or the
// database is unreachable, the API still runs in memory: persistence is
// an upgrade, never a single point of failure for the assignment demo.
import pg from "pg";

export async function openStore() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.log("DATABASE_URL not set, running in memory");
    return { initial: null, save: async () => {}, persistent: false };
  }
  const pool = new pg.Pool({
    connectionString: url,
    ssl: { rejectUnauthorized: false },
    max: 3,
  });
  try {
    await pool.query(
      "CREATE TABLE IF NOT EXISTS hb_state (id INT PRIMARY KEY, data JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT now())",
    );
    const { rows } = await pool.query("SELECT data FROM hb_state WHERE id = 1");
    console.log("Postgres connected, state loaded");
    let queue = Promise.resolve();
    return {
      initial: rows[0]?.data ?? null,
      persistent: true,
      save(state) {
        // Serialize writes so a slow save cannot overwrite a newer one.
        queue = queue.then(() =>
          pool.query(
            "INSERT INTO hb_state (id, data, updated_at) VALUES (1, $1, now()) ON CONFLICT (id) DO UPDATE SET data = $1, updated_at = now()",
            [JSON.stringify(state)],
          ).catch((err) => console.error("state save failed:", err.message)),
        );
        return queue;
      },
    };
  } catch (err) {
    console.error("Postgres unreachable, running in memory:", err.message);
    return { initial: null, save: async () => {}, persistent: false };
  }
}
