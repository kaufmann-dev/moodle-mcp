import { z } from 'zod';
import { documentToMarkdown, htmlToMarkdown } from '../documents.ts';
import { MoodleError } from '../moodle/errors.ts';
import { plainName } from '../moodle/names.ts';
import type { CourseModule, MoodleFile } from '../moodle/types.ts';
import { latestDiscussions, forumsOf } from './forums.ts';
import {
	defineTool,
	fileLine,
	id,
	longText,
	moduleUrl,
	offsetInput,
	visibleFiles,
	type Context
} from './shared.ts';
import { assignmentsOf, describeAssignment, quizState, quizzesOf } from './work.ts';

interface Activity {
	cmid: number;
	course: number;
	instance: number;
	module: CourseModule | undefined;
}

/** Content beyond the description, by activity type. */
type Reader = (context: Context, activity: Activity) => Promise<string[]>;

const fileList = (files: MoodleFile[]) =>
	files.length ? [`## Files\n\n${files.map(fileLine).join('\n')}`] : [];

const missing = () =>
	new MoodleError(
		'Moodle does not show this activity to the user.',
		'It may be hidden or not open yet; get_course shows restrictions.'
	);

const page: Reader = async ({ moodle }, { course, cmid }) => {
	const { pages } = await moodle.call<{
		pages: { coursemodule: number; content: string; contentfiles: MoodleFile[] }[];
	}>('mod_page_get_pages_by_courses', { courseids: [course] });
	const found = pages.find((candidate) => candidate.coursemodule === cmid);
	if (!found) throw missing();
	return [await htmlToMarkdown(found.content), ...fileList(found.contentfiles)];
};

interface Chapter {
	title: string;
	href: string;
	level: number;
	subitems: Chapter[];
}

const book: Reader = async ({ moodle }, { module }) => {
	const contents = module?.contents ?? [];
	const structure = contents.find((content) => content.type === 'content')?.content;
	if (!structure) throw missing();
	const chapters = (JSON.parse(structure, plainName) as Chapter[]).flatMap((chapter) => [
		chapter,
		...chapter.subitems
	]);
	const texts = await Promise.all(
		chapters.map(async ({ title, href, level }) => {
			const file = contents.find((item) => `${item.filepath}${item.filename}` === `/${href}`);
			if (!file?.fileurl) throw missing();
			const url = file.fileurl;
			const text = await moodle.document(url, async () => {
				const response = await moodle.openFile(url);
				return documentToMarkdown(Buffer.from(await response.arrayBuffer()), 'html');
			});
			return `${level ? '###' : '##'} ${title}\n\n${text}`;
		})
	);
	return [...texts, ...(module ? fileList(visibleFiles(module)) : [])];
};

const files: Reader = async (_, { module }) => (module ? fileList(visibleFiles(module)) : []);

const link: Reader = async (_, { module }) => {
	const target = module?.contents?.find((content) => content.type === 'url')?.fileurl;
	return target ? [`Link: ${target}`] : [];
};

const GLOSSARY_PAGE = 100;

const glossary: Reader = async ({ moodle }, { instance }) => {
	interface Entry {
		concept: string;
		definition: string;
		attachments?: MoodleFile[];
	}
	const entries: Entry[] = [];
	for (let total = Infinity; entries.length < total;) {
		const batch = await moodle.call<{ count: number; entries: Entry[] }>(
			'mod_glossary_get_entries_by_letter',
			{ id: instance, letter: 'ALL', from: entries.length, limit: GLOSSARY_PAGE }
		);
		entries.push(...batch.entries);
		total = batch.entries.length ? batch.count : 0;
	}
	const texts = await Promise.all(
		entries.map(async ({ concept, definition, attachments = [] }) =>
			[`**${concept}**: ${await htmlToMarkdown(definition)}`, ...attachments.map(fileLine)].join(
				'\n'
			)
		)
	);
	return [`${entries.length} entries`, ...texts];
};

const wiki: Reader = async ({ moodle }, { instance }) => {
	const { pages } = await moodle.call<{ pages: { title: string; cachedcontent?: string }[] }>(
		'mod_wiki_get_subwiki_pages',
		{ wikiid: instance }
	);
	if (!pages.length) return ['The wiki has no pages yet.'];
	return Promise.all(
		pages.map(async (item) => `## ${item.title}\n\n${await htmlToMarkdown(item.cachedcontent)}`)
	);
};

const lesson: Reader = async ({ moodle }, { instance }) => {
	const { pages } = await moodle.call<{
		pages: { page: { title?: string; contents?: string; typestring: string } }[];
	}>('mod_lesson_get_pages', { lessonid: instance });
	const texts = await Promise.all(
		pages.map(async ({ page: item }) => {
			const text = await htmlToMarkdown(item.contents);
			return `## ${item.title ?? item.typestring}\n\n${text || '(only visible while working through the lesson)'}`;
		})
	);
	return texts;
};

const assignment: Reader = async (context, { course, cmid }) => {
	const found = (await assignmentsOf(context, [course])).find((item) => item.cmid === cmid);
	if (!found) throw missing();
	return [await describeAssignment(context, found)];
};

const quiz: Reader = async (context, { course, cmid }) => {
	const found = (await quizzesOf(context, [course])).find((item) => item.coursemodule === cmid);
	if (!found) throw missing();
	const { attempts, ...facts } = await quizState(context, found);
	const lines = Object.entries(facts)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => `- ${key.replaceAll('_', ' ')}: ${value}`);
	const list = attempts.map((attempt) => {
		const times = `started ${attempt.started}${attempt.finished ? `, finished ${attempt.finished}` : ''}`;
		return `- Attempt ${attempt.number} (attempt_id ${attempt.attempt_id}): ${attempt.state}, ${times}`;
	});
	return [lines.join('\n'), `## Own attempts\n\n${list.join('\n') || 'None yet.'}`];
};

const forum: Reader = async (context, { course, cmid }) => {
	const found = (await forumsOf(context, [{ id: course }])).find((item) => item.cmid === cmid);
	if (!found) throw missing();
	const { discussions, next_offset, failed } = await latestDiscussions(
		context,
		[found],
		() => undefined,
		0,
		20
	);
	if (failed) throw new MoodleError(failed.join('; '), 'Try list_discussions.');
	const lines = discussions.map(
		(item) =>
			`- **${item.title}** (discussion_id ${item.discussion_id}), ${item.author}, ` +
			`last activity ${item.last_activity}, ${item.replies} replies: ${item.preview}`
	);
	const more = next_offset
		? [`More: list_discussions with forum_cmid ${cmid} and offset ${next_offset}.`]
		: [];
	return [`## Discussions\n\n${lines.join('\n') || 'None yet.'}`, ...more];
};

const READERS: Record<string, Reader> = {
	assign: assignment,
	book,
	folder: files,
	forum,
	glossary,
	label: async () => [],
	lesson,
	page,
	quiz,
	resource: files,
	url: link,
	wiki
};
/** These show the description themselves, next to the task. */
const OWN_DESCRIPTION = new Set(['assign']);

function cmidFromUrl({ moodle }: Context, url: string): number {
	if (!url.startsWith(`${moodle.url}/`)) {
		throw new MoodleError('This link does not lead to this Moodle.', 'Open it in a browser.');
	}
	const { pathname, searchParams } = new URL(url);
	if (pathname.endsWith('/mod/forum/discuss.php')) {
		throw new MoodleError(
			'This link leads to a forum discussion.',
			`Call read_discussion with discussion_id ${searchParams.get('d')}.`
		);
	}
	if (pathname.endsWith('/course/view.php')) {
		throw new MoodleError(
			'This link leads to a course.',
			`Call get_course with course_id ${searchParams.get('id')}.`
		);
	}
	const cmid = /\/mod\/[a-z0-9_]+\/[a-z]+\.php$/.test(pathname) && Number(searchParams.get('id'));
	if (!cmid || !Number.isInteger(cmid)) {
		throw new MoodleError(
			'This link does not name an activity.',
			'Use a link such as …/mod/page/view.php?id=123, or a cmid from get_course.'
		);
	}
	return cmid;
}

export const openActivity = defineTool({
	name: 'open_activity',
	title: 'Open activity',
	description:
		'Opens any activity or resource of a course by cmid or link and returns its content: page, book, ' +
		'text, link, folder, file entry, glossary, wiki, lesson, assignment (task, own submission, ' +
		'grade, feedback), quiz (dates, own attempts) or forum (latest discussions). Other types give ' +
		'the description and link. Read files it lists with read_file.',
	input: z.object({
		cmid: id(
			'cmid from get_course and other tools; it is the id in …/mod/…/view.php?id='
		).optional(),
		url: z.url().optional().describe('Instead of cmid: a link to the activity in this Moodle'),
		offset: offsetInput
	}),
	async run(context, { cmid: given, url, offset }) {
		if ((given === undefined) === (url === undefined)) {
			throw new MoodleError('The activity is not clear.', 'Pass either cmid or url.');
		}
		const { moodle, clock } = context;
		const cmid = given ?? cmidFromUrl(context, url!);
		const { cm } = await moodle.call<{
			cm: { course: number; name: string; modname: string; instance: number };
		}>('core_course_get_course_module', { cmid });
		const sections = await moodle.contents(cm.course);
		const section = sections.find(({ modules }) => modules.some((module) => module.id === cmid));
		const module = section?.modules.find((candidate) => candidate.id === cmid);
		const read = READERS[cm.modname];
		const facts = [
			`Type: ${cm.modname}, cmid ${cmid}, course_id ${cm.course}`,
			...(section ? [`Section: ${section.name}`] : []),
			...(module?.dates ?? []).map((date) => `${date.label} ${clock.deadline(date.timestamp)}`),
			moduleUrl(moodle, cm.modname, cmid)
		];
		const description = OWN_DESCRIPTION.has(cm.modname)
			? ''
			: await htmlToMarkdown(module?.description);
		const body = read
			? await read(context, { cmid, course: cm.course, instance: cm.instance, module })
			: ['This type of activity can only be used on the website; give the user the link.'];
		const text = [description, ...body].filter(Boolean).join('\n\n');
		return longText(text || 'No content.', offset, `# ${cm.name}\n${facts.join('\n')}`);
	}
});
