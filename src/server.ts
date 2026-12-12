import { createServer, type Server } from 'node:http';
import type { Config } from './config.ts';
import { Downloads } from './downloads.ts';
import { createMcp } from './mcp.ts';

export function createHttpServer(config: Config): Server {
	const downloads = new Downloads(config.origin);
	const mcp = createMcp(config, downloads);
	return createServer((request, response) => {
		const path = (request.url ?? '/').split('?', 1)[0]!;
		const download = path.match(/^\/download\/([\w-]+)$/)?.[1];
		if (path === '/mcp') {
			if (request.method === 'POST') return void mcp(request, response);
			return void response.writeHead(405, { Allow: 'POST' }).end();
		}
		if (download && request.method === 'GET') return void downloads.serve(download, response);
		response.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found\n');
	});
}
