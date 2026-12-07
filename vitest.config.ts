import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      remoteBindings: false,
      wrangler: {
        configPath: "./wrangler.jsonc"
      }
    })
  ],
  test: {
    exclude: [...configDefaults.exclude, "packages/ui/test/**", "packages/chess/test/client.test.ts", "packages/indian-poker/test/client.test.ts", "packages/onecard/test/client.test.ts", "packages/yutnori/test/client.test.ts", "packages/yutnori/test/motion.test.ts"],
    setupFiles: ["./test/setup.ts"],
    provide: {
      d1Migrations: await readD1Migrations("./migrations")
    }
  }
});
