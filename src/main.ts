import { readConfig } from "./config.ts";
import { createEdge } from "./server.ts";

try {
  const config = readConfig(process.env);
  const server = createEdge(config);
  server.on("error", (error) => {
    console.error(error.message);
    process.exit(1);
  });
  server.listen(config.port, config.host, () => console.log(`MCP address: ${config.url}/mcp`));
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      server.close(() => process.exit(0));
      server.closeIdleConnections();
      setTimeout(() => process.exit(0), 5_000).unref();
    });
  }
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
