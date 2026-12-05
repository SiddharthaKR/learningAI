/** Server-start work for the Node.js runtime (imported by instrumentation.ts). */
import { PATHS } from "./config.ts";
import { clearStaleAccountLock } from "./src/server/accounts.ts";
import { reloadOfficeModelsAtStartup } from "./src/server/office-model-registry.ts";

await clearStaleAccountLock(PATHS.data);
// Every start (deploy, restart, code change) lists what the servers have
// loaded now — the same reload as Settings → Reload (owner, 2026-12-05).
await reloadOfficeModelsAtStartup();
