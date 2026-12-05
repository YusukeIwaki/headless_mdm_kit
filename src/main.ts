// Entry point (ARCH §13): bun run src/main.ts
import { loadConfig } from "./config.ts";
import { createApp } from "./app.ts";

const config = loadConfig();
const app = createApp(config);

const server = Bun.serve({
  hostname: config.host,
  port: config.port,
  fetch: (req, srv) => app.fetch(req, srv),
  websocket: app.websocket as never,
});

console.log(`MDM device simulator listening on http://${config.host}:${server.port}`);
console.log(`  console:    http://${config.host}:${server.port}/`);
console.log(`  pseudo-APNs: POST http://${config.host}:${server.port}/3/device/<token-hex>`);
console.log(`  stub MDM:   ${config.stubMdmEnabled ? `http://${config.host}:${server.port}/stub-mdm/enroll.mobileconfig` : "disabled"}`);
console.log(`  db:         ${config.dbPath} (journal=${app.persistence.journalMode}), devices restored: ${app.registry.all().length}`);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    console.log(`\n${sig}: state is persisted in ${config.dbPath}; restart to resume.`);
    server.stop();
    app.stop();
    process.exit(0);
  });
}
