import { readFileSync } from "node:fs";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// workerd has no filesystem: binary fixtures (.deb) are imported as Uint8Array.
const binaryFixtures = {
  name: "binary-fixtures",
  load(id: string) {
    if (!id.endsWith(".deb")) return null;
    const b64 = readFileSync(id).toString("base64");
    return `export default Uint8Array.from(atob("${b64}"), (c) => c.charCodeAt(0));`;
  },
};

export default defineConfig({
  plugins: [
    binaryFixtures,
    cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } }),
  ],
  test: { globalSetup: ["./test/global-setup.ts"] },
});
