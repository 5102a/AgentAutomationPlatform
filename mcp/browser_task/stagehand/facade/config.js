import { StagehandClientCreateConfigSchema } from "@browserbasehq/stagehand";

export function stagehandFacadeConfigFromEnv(env = process.env) {
  const parsed = StagehandClientCreateConfigSchema.parse({
    logging: { level: "off" },
  });
  return {
    browser: {
      type: "local",
      launchOptions: {
        headless: true,
        keepAlive: false,
        executablePath: env.BENCH_CHROME,
        userDataDir: env.BENCH_CHROME_DATA,
      },
    },
    stagehand: parsed,
  };
}
