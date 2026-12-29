import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(__dirname, 'web');
const port = parseInt(process.env.PORT || '8080', 10);

const MIME_TYPES = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.mjs': 'text/javascript; charset=utf-8',
	'.wasm': 'application/wasm',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.png': 'image/png',
	'.svg': 'image/svg+xml',
	'.ico': 'image/x-icon',
};

const server = http.createServer((req, res) => {
	const urlPath = (req.url || '/').split('?')[0];
	const relPath = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
	const filePath = path.resolve(rootDir, relPath);

	if (!filePath.startsWith(rootDir)) {
		res.writeHead(403);
		res.end('Forbidden');
		return;
	}

	fs.readFile(filePath, (err, data) => {
		if (err) {
			res.writeHead(404, { 'Content-Type': 'text/plain' });
			res.end('Not found');
			return;
		}
		const ext = path.extname(filePath).toLowerCase();
		res.writeHead(200, {
			'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
			'Cache-Control': 'no-cache',
		});
		res.end(data);
	});
});

server.listen(port, '127.0.0.1', () => {
	console.log(`YolahBoy web server listening at http://127.0.0.1:${port}`);
});
