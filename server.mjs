import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { server as wisp } from "@mercuryworkshop/wisp-js/server";

const gzip = promisify(zlib.gzip);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(process.env.DIST_DIR || path.join(__dirname, "dist"));
const PORT = Number(process.env.PORT || 4141);
const HOST = process.env.HOST || "0.0.0.0";
const ALLOW_PRIVATE_IPS = process.env.WISP_ALLOW_PRIVATE_IPS === "true";

wisp.options.allow_private_ips = ALLOW_PRIVATE_IPS;
wisp.options.allow_loopback_ips = ALLOW_PRIVATE_IPS;

const MIME_TYPES = {
	".html": "text/html; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
	".mjs": "application/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".wasm": "application/wasm",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".svg": "image/svg+xml",
	".ico": "image/x-icon",
	".txt": "text/plain; charset=utf-8",
	".map": "application/json; charset=utf-8",
	".woff2": "font/woff2",
};

const COMPRESSIBLE_EXTS = new Set([
	".html",
	".js",
	".mjs",
	".css",
	".json",
	".wasm",
	".svg",
	".txt",
	".map",
]);

function getMimeType(filePath) {
	const ext = path.extname(filePath).toLowerCase();
	return MIME_TYPES[ext] || "application/octet-stream";
}

// In-memory cache of static files + pre-compressed gzip buffers
const fileCache = new Map();

async function getStaticFile(filePath) {
	const cached = fileCache.get(filePath);
	if (cached) return cached;

	const raw = await fs.readFile(filePath);
	const ext = path.extname(filePath).toLowerCase();
	const gz =
		COMPRESSIBLE_EXTS.has(ext) && raw.byteLength > 1024
			? await gzip(raw, { level: 6 })
			: null;

	const entry = {
		raw,
		gz,
		mime: getMimeType(filePath),
	};
	fileCache.set(filePath, entry);
	return entry;
}

const server = http.createServer(async (req, res) => {
	try {
		const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
		if (url.pathname === "/health") {
			res.writeHead(200, { "Content-Type": "text/plain" });
			res.end("ok");
			return;
		}

		let relPath = decodeURIComponent(url.pathname);
		if (relPath === "/") {
			relPath = "/index.html";
		}

		const safePath = path.normalize(path.join(DIST_DIR, relPath));
		if (!safePath.startsWith(DIST_DIR)) {
			res.writeHead(403, { "Content-Type": "text/plain" });
			res.end("Forbidden");
			return;
		}

		let filePath = safePath;
		let stat;
		try {
			stat = await fs.stat(filePath);
			if (stat.isDirectory()) {
				filePath = path.join(filePath, "index.html");
				stat = await fs.stat(filePath);
			}
		} catch {
			res.writeHead(404, { "Content-Type": "text/plain" });
			res.end("Not Found");
			return;
		}

		const entry = await getStaticFile(filePath);
		const acceptEncoding = String(req.headers["accept-encoding"] || "");
		const useGzip = entry.gz && acceptEncoding.includes("gzip");
		const payload = useGzip ? entry.gz : entry.raw;

		const headers = {
			"Content-Type": entry.mime,
			"Content-Length": payload.byteLength,
			"Vary": "Accept-Encoding",
		};

		if (useGzip) {
			headers["Content-Encoding"] = "gzip";
		}

		if (relPath.startsWith("/assets/")) {
			headers["Cache-Control"] = "public, max-age=31536000, immutable";
		} else if (relPath === "/index.html" || relPath === "/sw.js") {
			headers["Cache-Control"] = "no-cache";
		} else {
			headers["Cache-Control"] = "public, max-age=3600";
		}

		if (filePath.endsWith(".js") || filePath.endsWith(".mjs")) {
			headers["Service-Worker-Allowed"] = "/";
		}

		res.writeHead(200, headers);
		res.end(payload);
	} catch (err) {
		console.error("Server error:", err);
		res.writeHead(500, { "Content-Type": "text/plain" });
		res.end("Internal Server Error");
	}
});

server.on("upgrade", (req, socket, head) => {
	const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
	if (url.pathname.startsWith("/wisp") || url.pathname === "/") {
		wisp.routeRequest(req, socket, head);
	} else {
		socket.destroy();
	}
});

server.listen(PORT, HOST, () => {
	console.log(`Scramjet NAS server listening on http://${HOST}:${PORT}`);
	console.log(`Wisp WebSocket endpoint: ws://${HOST}:${PORT}/wisp/`);
});
