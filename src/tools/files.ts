import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { documentToMarkdown, fileKind, imageToJpeg, renderPdf } from '../documents.ts';
import type { DownloadFile } from '../downloads.ts';
import { MoodleError } from '../moodle/errors.ts';
import type { Assignment, EnrolledCourse, MoodleFile } from '../moodle/types.ts';
import {
	defineTool,
	fileSize,
	json,
	loadEach,
	longText,
	offsetInput,
	orderSections,
	selectCourses,
	type Context
} from './shared.ts';

const MAX_READ = 25 * 1024 * 1024;
const MAX_PAGES = 8;
const MAX_IMAGE_BYTES = 700 * 1024;

export function fileName(url: string): string {
	const last = new URL(url).pathname.split('/').at(-1)!;
	try {
		return decodeURIComponent(last);
	} catch {
		return last;
	}
}

/** Opens a file and reads it whole, unless it is larger than this server can handle. */
async function readWhole(
	{ moodle }: Context,
	url: string
): Promise<{ type: string; data: Buffer }> {
	const response = await moodle.openFile(url);
	const tooLarge = () =>
		new MoodleError(
			`The file is larger than ${fileSize(MAX_READ)}, too large to read here.`,
			'Offer the user a link with download_files.'
		);
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for await (const chunk of response.body ?? []) {
			size += chunk.length;
			if (size > MAX_READ) throw tooLarge();
			chunks.push(chunk);
		}
	} catch (error) {
		if (error instanceof MoodleError) throw error;
		throw new MoodleError('The transfer from Moodle broke off.', 'Try again.');
	}
	return { type: response.headers.get('content-type') ?? '', data: Buffer.concat(chunks) };
}

const unreadable = (name: string) =>
	new MoodleError(
		`${name} could not be read: it may be damaged or password-protected.`,
		'Offer the user a link with download_files.'
	);

/** Extracted text of a document, or null when there is no way to read this type. */
export function readDocument(context: Context, url: string): Promise<string | null> {
	const name = fileName(url);
	return context.moodle.document(url, async () => {
		const { type, data } = await readWhole(context, url);
		const kind = fileKind(name, type);
		if (!kind || kind === 'image') return null;
		return documentToMarkdown(data, kind).catch(() => {
			throw unreadable(name);
		});
	});
}

const image = (jpeg: Buffer) => ({
	type: 'image' as const,
	data: jpeg.toString('base64'),
	mimeType: 'image/jpeg'
});

async function readPages(context: Context, url: string, pages: string): Promise<CallToolResult> {
	const [, first, last] = pages.match(/^(\d+)(?:-(\d+))?$/)!;
	const from = Number(first);
	const to = Math.min(Number(last ?? first), from + MAX_PAGES - 1);
	if (from < 1 || to < from) {
		throw new MoodleError('pages is not valid.', 'Use a page or a range, such as "3" or "3-6".');
	}
	const name = fileName(url);
	const { type, data } = await readWhole(context, url);
	if (fileKind(name, type) !== 'pdf') {
		throw new MoodleError(
			`${name} is not a PDF, so it has no pages to show as images.`,
			'Leave out pages to read its text, or offer a link with download_files.'
		);
	}
	const result = await renderPdf(data, from, to, MAX_IMAGE_BYTES).catch(() => {
		throw unreadable(name);
	});
	if (!result.pages.length) {
		throw new MoodleError(`${name} has only ${result.total} pages.`, 'Ask for an earlier page.');
	}
	const shown = result.pages.map(({ page }) => page);
	const next = shown.at(-1)! + 1;
	const summary =
		`${name}: page ${shown.join(', ')} of ${result.total}.` +
		(next <= result.total
			? ` Go on with pages "${next}-${Math.min(next + 3, result.total)}".`
			: '');
	return {
		content: [{ type: 'text', text: summary }, ...result.pages.map(({ jpeg }) => image(jpeg))]
	};
}

export const readFile = defineTool({
	name: 'read_file',
	title: 'Read file',
	description:
		'Reads a Moodle file: the text of PDF, Word, PowerPoint, Excel, OpenDocument, EPUB, HTML, code ' +
		'and text files, or an image. For diagrams, formulas, tables and scanned PDFs, pass pages to ' +
		`see PDF pages as images (up to ${MAX_PAGES} per call). Long texts continue with offset. To ` +
		'give the user the file itself, use download_files.',
	input: z.object({
		file_url: z.url().describe('file_url exactly as another tool returned it'),
		offset: offsetInput,
		pages: z
			.string()
			.trim()
			.regex(/^\d+(-\d+)?$/)
			.optional()
			.describe('PDF only: show these pages as images, such as "3" or "3-6"')
	}),
	async run(context, { file_url, offset, pages }) {
		if (pages) return readPages(context, file_url, pages);
		const name = fileName(file_url);
		if (fileKind(name, '') === 'image') {
			const { data } = await readWhole(context, file_url);
			const jpeg = await imageToJpeg(data).catch(() => {
				throw unreadable(name);
			});
			return { content: [{ type: 'text', text: name }, image(jpeg)] };
		}
		const text = await readDocument(context, file_url);
		if (text === null) {
			throw new MoodleError(
				`${name} is of a type that cannot be read as text.`,
				'Offer the user a link with download_files.'
			);
		}
		if (!text) {
			throw new MoodleError(
				`${name} contains no text; it is probably a scan or only images.`,
				'For a PDF, call read_file again with pages "1-4" to see the pages as images.'
			);
		}
		return longText(text, offset, `# ${name}`);
	}
});

const fileEntry = (path: string[], file: MoodleFile) => {
	const folders = (file.filepath ?? '/').split('/').filter(Boolean);
	return {
		path: [...path, ...folders, file.filename],
		url: file.fileurl!,
		modified: file.timemodified,
		size: file.filesize ?? 0
	};
};

/** All files of a course: from files, folders, pages and books, and from assignment descriptions. */
async function courseFiles({ moodle }: Context, course: EnrolledCourse) {
	const [contents, assignments] = await Promise.all([
		moodle.contents(course.id),
		moodle.call<{ courses: { assignments: Assignment[] }[] }>('mod_assign_get_assignments', {
			courseids: [course.id]
		})
	]);
	const attachments = new Map(
		assignments.courses
			.flatMap((entry) => entry.assignments)
			.map((item) => [
				item.cmid,
				[...(item.introattachments ?? []), ...(item.activityattachments ?? [])]
			])
	);
	return orderSections(contents).flatMap(({ title, modules }, index) =>
		modules.flatMap((module) => {
			const folder = `${String(index).padStart(2, '0')} ${title.replaceAll(' / ', ' - ')}`;
			const files = [
				...(module.contents ?? []).filter((content) => content.type === 'file'),
				...(attachments.get(module.id) ?? [])
			].filter((file) => moodle.isFile(file.fileurl));
			// A file activity with its one file needs no folder of its own.
			const own = module.modname === 'resource' && files.length === 1 ? [] : [module.name];
			return files.map((file) => fileEntry([course.fullname, folder, ...own], file));
		})
	);
}

export const downloadFiles = defineTool({
	name: 'download_files',
	title: 'Download files',
	description:
		'Creates a link that downloads Moodle files of any type to the device of whoever opens it: one ' +
		'file as it is, several as a ZIP sorted by course, section and activity. Give the user the link ' +
		'to click; it works for an hour and needs no sign-in, so it is only for them. Choose exactly one ' +
		'of file_urls, course_ids and all_courses. Whole courses include the files of all activities ' +
		'and assignment descriptions, but not forum attachments, own submissions or videos hosted ' +
		'elsewhere. If failed is set, the download is incomplete: say so.',
	input: z.object({
		file_urls: z
			.array(z.url())
			.min(1)
			.max(500)
			.optional()
			.describe('file_url values exactly as other tools returned them'),
		course_ids: z
			.array(z.number().int().positive())
			.min(1)
			.max(100)
			.optional()
			.describe('Course IDs from list_courses: all files of these courses'),
		all_courses: z.literal(true).optional().describe('All files of all current courses'),
		extensions: z
			.array(z.string().trim().min(1))
			.optional()
			.describe('Only these file types, such as ["pdf", "pptx"]. Default: every type.')
	}),
	async run(context, { file_urls, course_ids, all_courses, extensions }) {
		const { moodle, clock, downloads } = context;
		if (
			[file_urls, course_ids, all_courses].filter((choice) => choice !== undefined).length !== 1
		) {
			throw new MoodleError(
				'The selection is not clear.',
				'Pass exactly one of file_urls, course_ids and all_courses.'
			);
		}
		let files: (DownloadFile & { size?: number })[];
		let failed: string[] | undefined;
		let name = `Moodle ${new Date().toISOString().slice(0, 10)}`;
		if (file_urls) {
			files = [...new Set(file_urls)].map((url) => {
				moodle.fileAddress(url);
				return { path: [fileName(url)], url };
			});
		} else {
			const courses = course_ids
				? (
						await Promise.all([...new Set(course_ids)].map((id) => selectCourses(context, id)))
					).flat()
				: await selectCourses(context, undefined);
			const loaded = await loadEach(
				courses,
				(course) => course.fullname,
				(course) => courseFiles(context, course)
			);
			files = loaded.results.flat();
			failed = loaded.failed;
			if (courses.length === 1) name = courses[0]!.fullname;
		}
		if (extensions?.length) {
			const wanted = extensions.map(
				(extension) => `.${extension.replace(/^\./, '').toLowerCase()}`
			);
			files = files.filter((file) =>
				wanted.some((extension) => file.path.at(-1)!.toLowerCase().endsWith(extension))
			);
		}
		if (!files.length) {
			throw new MoodleError(
				`There are no files to download.${failed ? ` Not loaded: ${failed.join('; ')}` : ''}`,
				'Leave out extensions, or look at get_course for what the course contains.'
			);
		}
		let size = files.reduce((sum, file) => sum + (file.size ?? 0), 0);
		if (files.length === 1) {
			// The link would only show the error after the user has clicked it.
			const file = await moodle.openFile(files[0]!.url);
			size = Number(file.headers.get('content-length') ?? size);
			await file.body?.cancel();
			name = files[0]!.path.at(-1)!;
		} else {
			name += '.zip';
		}
		const { url, expires } = downloads.create(moodle, files, name);
		return json({
			url,
			file_name: name,
			files: files.length,
			total_size: fileSize(size),
			link_expires: clock.moment(expires),
			failed
		});
	}
});
