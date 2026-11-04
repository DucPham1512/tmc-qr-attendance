import { createApp } from "./app.ts";
import { buildContainer } from "./composition-root.ts";

const port = Number(process.env.SITE_API_PORT ?? 3000);
createApp(buildContainer()).listen(port, () => {
  console.log(`site-api listening on http://localhost:${port}`);
});
