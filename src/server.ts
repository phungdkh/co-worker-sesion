import { loadConfig } from './config.js';
import { createApp } from './app.js';

const config = loadConfig();
const { httpServer } = createApp(config);

httpServer.listen(config.PORT, () => {
  console.log(`Shared AI Sessions server listening on http://localhost:${config.PORT}`);
  console.log(`MCP Streamable HTTP endpoint: ${config.PUBLIC_BASE_URL}${config.MCP_PATH}`);
  console.log(`Socket.IO endpoint: ${config.PUBLIC_BASE_URL}${config.REALTIME_PATH}`);
});
