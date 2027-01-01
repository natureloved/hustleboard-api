import { createApp } from "./app.js";
import { openStore } from "./store.js";

// Render injects PORT; locally we default to 3000.
// Binding 0.0.0.0 (not localhost) is required inside a container,
// otherwise nothing outside the container can reach the server.
const PORT = process.env.PORT || 3000;

const store = await openStore();
createApp(store).listen(PORT, "0.0.0.0", () => {
  console.log(`hustleboard-api listening on port ${PORT}`);
  console.log(`CORS allows only: ${process.env.FRONTEND_URL || "(FRONTEND_URL not set)"}`);
  console.log(`Persistence: ${store.persistent ? "Postgres (Neon)" : "in memory"}`);
});
