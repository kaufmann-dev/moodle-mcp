import { createCanvas, loadImage } from '@napi-rs/canvas';
import { fileURLToPath } from 'node:url';
import { OfficeParser } from 'officeparser';
import type { SupportedFileType } from 'officeparser';
import { getDocument, VerbosityLevel } from 'pdfjs-dist/legacy/build/pdf.mjs';

const PARSE_TIMEOUT_MS = 60_000;
/** Long edge of images sent to the model; more detail is scaled away on its side anyway. */
const IMAGE_EDGE = 1400;

const PLAIN_TYPES = /^text\/(?!html|rtf)|[/+](json|xml|csv|javascript|x-sh|x-python|x-tex)$/;
const PLAIN_EXTENSIONS = new Set(
	(
		'txt csv tsv json xml ics log md yaml yml tex bib srt vtt sql ' +
		'py ipynb r m js ts java c h cpp cs go rs php sh css'
	).split(' ')
);

const DOCUMENT_TYPES: Record<string, SupportedFileType> = {
	'application/pdf': 'pdf',
	'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
	'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
	'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
	'application/vnd.oasis.opendocument.text': 'odt',
	'application/vnd.oasis.opendocument.spreadsheet': 'ods',
	'application/vnd.oasis.opendocument.presentation': 'odp',
	'application/rtf': 'rtf',
	'text/rtf': 'rtf',
	'text/html': 'html',
	'application/epub+zip': 'epub'
};
const DOCUMENT_EXTENSIONS: Record<string, SupportedFileType> = {
	pdf: 'pdf',
	docx: 'docx',
	xlsx: 'xlsx',
	pptx: 'pptx',
	odt: 'odt',
	ods: 'ods',
	odp: 'odp',
	rtf: 'rtf',
	html: 'html',
	htm: 'html',
	epub: 'epub'
};
const IMAGE = /^image\/(png|jpeg|gif|webp|avif|bmp)$/;
const IMAGE_EXTENSION = /^(png|jpe?g|gif|webp|avif|bmp)$/;

export type FileKind = 'plain' | 'image' | SupportedFileType | null;

/** How a file can be read, by extension first: Moodle often serves files as octet-stream. */
export function fileKind(filename: string, contentType: string): FileKind {
	const type = contentType.split(';', 1)[0]!.trim().toLowerCase();
	const extension = filename.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '';
	if (IMAGE_EXTENSION.test(extension) || IMAGE.test(type)) return 'image';
	return (
		DOCUMENT_EXTENSIONS[extension] ??
		(PLAIN_EXTENSIONS.has(extension) ? 'plain' : undefined) ??
		DOCUMENT_TYPES[type] ??
		(PLAIN_TYPES.test(type) ? 'plain' : null)
	);
}

async function toMarkdown(content: Buffer, fileType: SupportedFileType): Promise<string> {
	const ast = await OfficeParser.parseOffice(content, {
		fileType,
		ocr: false,
		extractAttachments: false,
		abortSignal: AbortSignal.timeout(PARSE_TIMEOUT_MS)
	});
	const { value } = await ast.to('md');
	return (
		value
			// Front matter only holds metadata, and a page break comes before the first page too.
			.replace(/^---\n[\s\S]*?\n---\n+/, '')
			.replace(/^(?:---\s*\n)+/, '')
			.replace(/^(#{1,6} .*?) \{#[^}\n]*\}$/gm, '$1')
			// Layout that Markdown has no words for, and what is left of empty headings and lines.
			.replace(/<div style="text-align: [a-z]+">\n*|\n*<\/div>|<\/?u>|<a id="[^"]*"><\/a>/g, '')
			.replace(/(!\[[^\]\n]*\]\([^)\s]*\))\{[^}\n]*\}/g, '$1')
			.replace(/^[ \t]*(?:#{1,6}|\\)[ \t]*$/gm, '')
			.replace(/\n{3,}/g, '\n\n')
			// Formulas such as \(x^2\) come out with doubled backslashes.
			.replace(/\\\\(?=[()[\]a-zA-Z])/g, '\\')
			.replaceAll('\u00a0', ' ')
			.trim()
	);
}

/** A document as Markdown, or '' when it has no text, such as a scanned PDF. */
export async function documentToMarkdown(
	content: Buffer,
	kind: 'plain' | SupportedFileType
): Promise<string> {
	if (kind === 'plain') return content.toString('utf8').replace(/^﻿/, '');
	const source = kind === 'html' ? Buffer.from(embedsAsLinks(content.toString('utf8'))) : content;
	const text = await toMarkdown(source, kind);
	// Only page breaks and punctuation left: the pages are images.
	return /[\p{L}\p{N}]/u.test(text) ? text : '';
}

const escapeAttribute = (value: string) => value.replace(/"/g, '&quot;');

/** Videos and other embedded pages become links, which survive the conversion. */
function embedsAsLinks(html: string): string {
	return html
		.replace(
			/<iframe\b[^>]*?\ssrc=(["'])(.*?)\1[^>]*>(?:[\s\S]*?<\/iframe>)?/gi,
			(_, _quote, src) => `<p><a href="${escapeAttribute(src)}">Embedded content</a></p>`
		)
		.replace(/<(video|audio)\b([^>]*)>([\s\S]*?)<\/\1>/gi, (_, tag: string, attributes, inner) => {
			const src = `${attributes} ${inner}`.match(/\ssrc=(["'])(.*?)\1/i)?.[2];
			return src ? `<p><a href="${escapeAttribute(src)}">Embedded ${tag}</a></p>` : '';
		});
}

/** Moodle's HTML snippets (descriptions, posts, pages) as Markdown. */
export async function htmlToMarkdown(html: string | null | undefined): Promise<string> {
	const source = html?.trim() ?? '';
	if (!/[<&]/.test(source)) return source;
	return toMarkdown(Buffer.from(`<div>${embedsAsLinks(source)}</div>`), 'html');
}

const ASSETS = fileURLToPath(
	new URL('../../', import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs'))
);

export interface RenderedPages {
	total: number;
	pages: { page: number; jpeg: Buffer }[];
	/** The first requested page that no longer fit, if any. */
	next: number | undefined;
}

/** Renders PDF pages as images, so diagrams, formulas and scans can be read too. */
export async function renderPdf(
	content: Buffer,
	from: number,
	to: number,
	maxBytes: number
): Promise<RenderedPages> {
	const task = getDocument({
		data: new Uint8Array(content),
		standardFontDataUrl: `${ASSETS}standard_fonts/`,
		cMapUrl: `${ASSETS}cmaps/`,
		wasmUrl: `${ASSETS}wasm/`,
		iccUrl: `${ASSETS}iccs/`,
		verbosity: VerbosityLevel.ERRORS
	});
	try {
		const pdf = await task.promise;
		const pages: RenderedPages['pages'] = [];
		let bytes = 0;
		for (let number = from; number <= Math.min(to, pdf.numPages); number++) {
			const page = await pdf.getPage(number);
			const size = page.getViewport({ scale: 1 });
			const viewport = page.getViewport({ scale: IMAGE_EDGE / Math.max(size.width, size.height) });
			const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
			await page.render({ canvas: canvas as unknown as HTMLCanvasElement, viewport }).promise;
			const jpeg = await canvas.encode('jpeg', 75);
			page.cleanup();
			if (pages.length && bytes + jpeg.length > maxBytes) {
				return { total: pdf.numPages, pages, next: number };
			}
			bytes += jpeg.length;
			pages.push({ page: number, jpeg });
		}
		return { total: pdf.numPages, pages, next: undefined };
	} finally {
		await task.destroy();
	}
}

/** Any supported image as a JPEG of limited size. */
export async function imageToJpeg(content: Buffer): Promise<Buffer> {
	const image = await loadImage(content);
	const scale = Math.min(1, IMAGE_EDGE / Math.max(image.width, image.height));
	const canvas = createCanvas(Math.ceil(image.width * scale), Math.ceil(image.height * scale));
	const context = canvas.getContext('2d');
	context.fillStyle = '#fff';
	context.fillRect(0, 0, canvas.width, canvas.height);
	context.drawImage(image, 0, 0, canvas.width, canvas.height);
	return canvas.encode('jpeg', 80);
}
