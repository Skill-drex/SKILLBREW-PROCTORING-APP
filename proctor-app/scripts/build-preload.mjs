// Copies src/preload/shim.js to dist/preload.cjs: a sandboxed preload script must be one CommonJS file.
import { copyFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const at = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
mkdirSync(at("dist"), { recursive: true });
copyFileSync(at("src/preload/shim.js"), at("dist/preload.cjs"));
