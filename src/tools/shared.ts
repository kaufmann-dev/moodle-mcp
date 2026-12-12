import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { htmlToMarkdown } from '../documents.ts';
import type { Downloads } from '../downloads.ts';
import type { MoodleClient } from '../moodle/client.ts';
import { MoodleError } from '../moodle/errors.ts';
import type { CourseModule, CourseSection, EnrolledCourse, MoodleFile } from '../moodle/types.ts';
import type { Clock } from '../time.ts';

export interface Context {
	moodle: MoodleClient;
	clock: Clock;
	downloads: Downloads;
}

export interface Tool {
	name: string;
	title: string;
	description: string;
	input: z.ZodObject;
	run(context: Context, input: never): Promise<CallToolResult>;
}

export function defineTool<Input extends z.ZodObject>(tool: {
	name: string;
	title: string;
	description: string;
	input: Input;
	run(context: Context, input: z.output<Input>): Promise<CallToolResult>;
}): Tool {
	return tool;
}

/** Characters of text in one result; longer texts are read on with `offset`. */
export const MAX_CHARS = 60_000;
/** How long a course still counts as current after its end date: grades often come later. */
const GRACE_DAYS = 45;

const id = (description: string) => z.number().int().positive().describe(description);
export const courseId = id('Course ID from list_courses');
export const optionalCourse = courseId
	.optional()
	.describe('Course ID from list_courses. Default: all current courses.');
export const offsetInput = z
	.number()
	.int()
	.min(0)
	.default(0)
	.describe('Where to read on: next_offset from the previous result');
export { id };

/** Compact JSON; unset and empty values are left out, empty lists stay: they mean "none". */
export function json(value: unknown): CallToolResult {
	const text = JSON.stringify(value, (_, v) => (v === null || v === '' ? undefined : v));
	return { content: [{ type: 'text', text }] };
}

/** A part of a long text, which always says when there is more. */
export function longText(text: string, offset = 0, heading = ''): CallToolResult {
	if (offset >= text.length && offset > 0) {
		throw new MoodleError(`The text ends at ${text.length}.`, 'Use a smaller offset.');
	}
	let end = Math.min(text.length, offset + MAX_CHARS);
	// Prefer to stop at the end of a line.
	if (end < text.length) {
		const line = text.lastIndexOf('\n', end);
		if (line > offset + MAX_CHARS / 2) end = line + 1;
	}
	const more =
		end < text.length
			? `\n\n[Characters ${offset}–${end} of ${text.length}. There is more: call again with offset ${end}.]`
			: '';
	const body = `${heading ? `${heading}\n\n` : ''}${text.slice(offset, end)}${more}`;
	return { content: [{ type: 'text', text: body }] };
}

/** One line of plain text from HTML, shortened visibly. */
export async function excerpt(html: string | null | undefined, length = 300): Promise<string> {
	const text = (await htmlToMarkdown(html))
		.replace(/!\[[^\]]*\]\([^)]*\)/g, '')
		.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
		.replace(/^#{1,6} /gm, '')
		.replace(/\s+/g, ' ')
		.trim();
	return text.length > length ? `${text.slice(0, length).trimEnd()} …` : text;
}

export function fileSize(bytes: number | undefined): string | undefined {
	if (!bytes) return undefined;
	if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
	return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** The address without options such as `?forcedownload=1`, which nobody needs here. */
export const fileUrl = (url: string) => url.split('?', 1)[0]!;

export function fileOut(file: Partial<MoodleFile> & { url?: string }) {
	const url = file.fileurl ?? file.url;
	return { name: file.filename, size: fileSize(file.filesize), file_url: url && fileUrl(url) };
}

export function fileLine(file: Partial<MoodleFile> & { url?: string }): string {
	const { name, size, file_url } = fileOut(file);
	const folder = file.filepath?.replace(/^\/|\/$/g, '');
	return `- ${folder ? `${folder}/` : ''}${name}${size ? ` (${size})` : ''}: ${file_url}`;
}

export const courseUrl = (moodle: MoodleClient, course: number) =>
	`${moodle.url}/course/view.php?id=${course}`;
export const moduleUrl = (moodle: MoodleClient, type: string, cmid: number) =>
	`${moodle.url}/mod/${type}/view.php?id=${cmid}`;

export function courseStatus(
	course: EnrolledCourse,
	now: number
): 'upcoming' | 'running' | 'ended' {
	if (course.startdate && course.startdate > now) return 'upcoming';
	return course.enddate && course.enddate < now ? 'ended' : 'running';
}

/** Courses that have not ended long ago and are not hidden; every course if none is left. */
export function currentCourses(courses: EnrolledCourse[], now: number): EnrolledCourse[] {
	const current = courses.filter(
		(course) => !course.hidden && !(course.enddate && course.enddate < now - GRACE_DAYS * 86_400)
	);
	return current.length ? current : courses;
}

/** The named course, or all current ones. */
export async function selectCourses(
	{ moodle, clock }: Context,
	courseId: number | undefined
): Promise<EnrolledCourse[]> {
	const courses = await moodle.courses();
	if (courseId === undefined) return currentCourses(courses, clock.now());
	const course = courses.find((candidate) => candidate.id === courseId);
	if (!course) {
		throw new MoodleError(
			`The user is not enrolled in a course with ID ${courseId}.`,
			'Get the ID from list_courses with include_past.'
		);
	}
	return [course];
}

/**
 * Loads something for several items. Failures are returned next to the results, so a partial
 * answer says that it is one; if nothing worked, the first failure is thrown.
 */
export async function loadEach<Item, Result>(
	items: Item[],
	name: (item: Item) => string,
	load: (item: Item) => Promise<Result>
): Promise<{ results: Result[]; failed: string[] | undefined }> {
	const settled = await Promise.allSettled(items.map(load));
	const results: Result[] = [];
	const failed: string[] = [];
	settled.forEach((outcome, index) => {
		if (outcome.status === 'fulfilled') return results.push(outcome.value);
		const error: unknown = outcome.reason;
		if (!(error instanceof MoodleError)) throw error;
		failed.push(`${name(items[index]!)}: ${error.message}`);
	});
	const first = settled.find((outcome) => outcome.status === 'rejected');
	if (first && !results.length) throw first.reason;
	// An expired token is never just a partial failure.
	for (const outcome of settled) {
		if (outcome.status === 'rejected' && outcome.reason.code === 'invalidtoken')
			throw outcome.reason;
	}
	return { results, failed: failed.length ? failed : undefined };
}

export interface OrderedSection {
	number: number | undefined;
	/** Includes the parent's name for a section nested in another one. */
	title: string;
	section: CourseSection;
	modules: CourseModule[];
}

/** Sections in page order, with subsections right after the section that contains them. */
export function orderSections(sections: CourseSection[]): OrderedSection[] {
	const nested = new Map(
		sections
			.filter((section) => section.component === 'mod_subsection')
			.map((section) => [section.itemid, section])
	);
	const ordered: OrderedSection[] = [];
	const add = (section: CourseSection, parent?: string) => {
		const title = parent ? `${parent} / ${section.name}` : section.name;
		const modules = section.modules.filter((module) => module.modname !== 'subsection');
		ordered.push({ number: section.section, title, section, modules });
		for (const module of section.modules) {
			const child = module.modname === 'subsection' && nested.get(module.instance);
			if (child && nested.delete(module.instance)) add(child, title);
		}
	};
	for (const section of sections) {
		if (section.component !== 'mod_subsection') add(section);
	}
	for (const section of nested.values()) add(section);
	return ordered;
}

/** Files a user would recognise as such; a page's or book's own HTML is read with open_activity. */
export function visibleFiles(module: CourseModule): MoodleFile[] {
	return (module.contents ?? []).filter(
		(content) =>
			content.type === 'file' &&
			content.fileurl &&
			!(['page', 'book'].includes(module.modname) && content.filename === 'index.html')
	);
}
