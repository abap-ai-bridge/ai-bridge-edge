// Removes what the browser never loads: debug sources, source maps, test pages and other themes
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dist = fileURLToPath(new URL("dist/", import.meta.url));
rmSync(join(dist, "test-resources"), { recursive: true, force: true });
for (const entry of readdirSync(dist, { recursive: true, withFileTypes: true }))
  if (entry.isFile() && /(-dbg(\.\w+)*\.js|\.map|\.less|\.d\.ts)$/.test(entry.name)) rmSync(join(entry.parentPath, entry.name));
