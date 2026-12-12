import { loadConfig } from './config.ts';
import { createHttpServer } from './server.ts';

const config = loadConfig();
const server = createHttpServer(config);
server.listen(config.port, () => console.log(`Moodle MCP server listening on port ${config.port}`));

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
	process.once(signal, () => {
		server.close(() => process.exit(0));
		server.closeIdleConnections();
		// Downloads still running get a moment to finish.
		setTimeout(() => process.exit(0), 8000).unref();
	});
}
