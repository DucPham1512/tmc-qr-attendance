import { createApp } from "./app.ts";
import { ConsoleAlertChannel } from "./alerting.ts";
import { buildContainer } from "./composition-root.ts";
import { loadConfig } from "./config.ts";

const config = loadConfig();
const container = await buildContainer({ config, alertChannels: [new ConsoleAlertChannel()] });
container.start();

const server = createApp(container).listen(config.port, () => {
  console.log(`site-api listening on http://localhost:${config.port} (turnstile: ${config.turnstile.mode}, demo mode: ${config.demoMode})`);
});

function shutdown(): void {
  container.stop();
  server.close(() => process.exit(0));
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
