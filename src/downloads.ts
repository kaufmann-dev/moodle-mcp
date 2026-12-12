import { downloadZip } from 'client-zip';
import { randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import type { MoodleClient } from './moodle/client.ts';
import { MoodleError } from './moodle/errors.ts';

const LIFETIME_MS = 60 * 60_000;
const MAX_TICKETS = 100;
const FAILED_LIST = '_nicht geladen.txt';

export interface DownloadFile {
	/** Folders and file name inside the ZIP; only the name is used for a single file. */
	path: string[];
	url: string;
	modified?: number | undefined;
}

interface Ticket {
	/** Holds the user's token, so it never appears in the link. */
	moodle: MoodleClient;
	files: DownloadFile[];
	name: string;
	expires: number;
}

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;
/** Windows refuses to unpack paths over 260 characters, including the folder they end up in. */
const MAX_NAME = 70;
const MAX_FOLDER = 45;

/** A name every system accepts, Windows being the strictest. */
export function safeName(name: string, max = MAX_NAME): string {
	const clean = (text: string) =>
		text
			.replace(/\s+/g, ' ')
			.replace(/[\s.]+$/, '')
			.trim();
	let safe = clean(name.normalize('NFC').replace(/[<>:"/\\|?*\p{Cc}\p{Cf}]/gu, ' '));
	if (RESERVED.test(safe)) safe = `_${safe}`;
	if (safe.length > max) {
		const extension = safe.match(/\.[a-z0-9]{1,8}$/i)?.[0] ?? '';
		// toWellFormed replaces half of a character that was cut in two.
		const stem = safe
			.slice(0, max - extension.length)
			.toWellFormed()
			.replace(/\uFFFD$/, '');
		safe = clean(stem) + extension;
	}
	return safe || '_';
}

/** Paths for the ZIP: safe, and different from each other even where case does not count. */
export function zipPaths(files: DownloadFile[]): string[] {
	const used = new Set([FAILED_LIST]);
	return files.map(({ path }) => {
		const folders = path.slice(0, -1).map((folder) => safeName(folder, MAX_FOLDER));
		const full = [...folders, safeName(path.at(-1)!)].join('/');
		const [, stem, extension] = full.match(/^(.*?)(\.[^./]*)?$/s)!;
		let candidate = full;
		for (let n = 2; used.has(candidate.toLowerCase()); n++) {
			candidate = `${stem} (${n})${extension ?? ''}`;
		}
		used.add(candidate.toLowerCase());
		return candidate;
	});
}

function disposition(name: string): string {
	const ascii = name.replace(/[^\x20-\x7e]|["\\%]/g, '_');
	const encoded = encodeURIComponent(name).replace(
		/['()*]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
	);
	return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** Links that stream files from Moodle to whoever opens them, for an hour. */
export class Downloads {
	readonly #origin: string;
	readonly #tickets = new Map<string, Ticket>();

	constructor(origin: string) {
		this.#origin = origin;
	}

	create(
		moodle: MoodleClient,
		files: DownloadFile[],
		name: string
	): { url: string; expires: number } {
		const now = Date.now();
		for (const [id, ticket] of this.#tickets) if (ticket.expires <= now) this.#tickets.delete(id);
		const oldest = this.#tickets.keys().next();
		if (this.#tickets.size >= MAX_TICKETS && !oldest.done) this.#tickets.delete(oldest.value);
		const id = randomBytes(32).toString('base64url');
		const expires = now + LIFETIME_MS;
		this.#tickets.set(id, { moodle, files, name: safeName(name), expires });
		return { url: `${this.#origin}/download/${id}`, expires: Math.floor(expires / 1000) };
	}

	async serve(id: string, response: ServerResponse): Promise<void> {
		response.setHeader('Cache-Control', 'no-store');
		response.setHeader('X-Content-Type-Options', 'nosniff');
		response.setHeader('Referrer-Policy', 'no-referrer');
		const ticket = this.#tickets.get(id);
		if (!ticket || ticket.expires <= Date.now()) {
			const text = 'Dieser Download-Link ist abgelaufen. Bitte in Claude einen neuen anfordern.\n';
			response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end(text);
			return;
		}
		// Stops the transfer from Moodle when the browser cancels the download.
		const controller = new AbortController();
		response.once('close', () => controller.abort());
		try {
			const single = ticket.files.length === 1;
			const body = single
				? await this.#single(ticket, response, controller.signal)
				: await this.#zip(ticket, controller.signal);
			response.setHeader('Content-Disposition', disposition(ticket.name));
			if (!single) response.setHeader('Content-Type', 'application/zip');
			response.writeHead(200);
			if (!body) return void response.end();
			await pipeline(Readable.fromWeb(body as NodeReadableStream), response);
		} catch (error) {
			if (controller.signal.aborted) return;
			// A cut connection makes the browser report a failed download instead of a broken file.
			if (response.headersSent) return void response.destroy();
			if (!(error instanceof MoodleError)) console.error('Download failed:', error);
			const reason = error instanceof MoodleError ? error.message : 'Unexpected error.';
			const text = `Der Download ist fehlgeschlagen: ${reason}\n`;
			response.removeHeader('Content-Length');
			response.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }).end(text);
		}
	}

	async #single({ moodle, files }: Ticket, response: ServerResponse, signal: AbortSignal) {
		const file = await moodle.openFile(files[0]!.url, signal);
		response.setHeader(
			'Content-Type',
			file.headers.get('content-type') ?? 'application/octet-stream'
		);
		const length = file.headers.get('content-length');
		if (length && !file.headers.has('content-encoding'))
			response.setHeader('Content-Length', length);
		return file.body;
	}

	async #zip({ moodle, files }: Ticket, signal: AbortSignal) {
		const paths = zipPaths(files);
		const failed: string[] = [];
		const entries = async function* () {
			for (const [index, { url, modified }] of files.entries()) {
				const name = paths[index]!;
				let input: Response;
				try {
					input = await moodle.openFile(url, signal);
				} catch (error) {
					if (!(error instanceof MoodleError) || error.code === 'invalidtoken') throw error;
					failed.push(`${name}: ${error.message}`);
					continue;
				}
				yield { name, input, ...(modified ? { lastModified: new Date(modified * 1000) } : {}) };
			}
			if (failed.length) {
				const text = `Diese Dateien konnte Moodle nicht liefern:\r\n\r\n${failed.join('\r\n')}\r\n`;
				yield { name: FAILED_LIST, input: text };
			}
		};
		// Opening the first file before answering turns a rejected token into a readable error.
		const iterator = entries();
		const first = await iterator.next();
		return downloadZip(
			(async function* () {
				if (first.done) return;
				yield first.value;
				yield* iterator;
			})()
		).body;
	}
}
