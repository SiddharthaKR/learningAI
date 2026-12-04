import fs from "node:fs";
import path from "node:path";

// Import config only after the test's LH_DATA_DIR is set.
const { MODEL_REGISTRY_FILE } = await import("../../config.ts");

/** Write the office model registry as a successful Settings → Reload would:
 *  the listed models are what each server reported. */
export function seedOfficeModels(servers: Record<string, string[]>): void {
	const updatedAt = new Date().toISOString();
	fs.mkdirSync(path.dirname(MODEL_REGISTRY_FILE), { recursive: true });
	fs.writeFileSync(MODEL_REGISTRY_FILE, JSON.stringify({
		version: 1,
		servers: Object.fromEntries(Object.entries(servers).map(([id, models]) => [id, { models, updatedAt }])),
	}));
}
