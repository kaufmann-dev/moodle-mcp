import { z } from 'zod';
import { htmlToMarkdown } from '../documents.ts';
import { MoodleError } from '../moodle/errors.ts';
import type { CourseModule, MoodleFile } from '../moodle/types.ts';
import {
	courseId,
	courseStatus,
	courseUrl,
	currentCourses,
	defineTool,
	excerpt,
	fileLine,
	fileOut,
	json,
	loadEach,
	MAX_CHARS,
	moduleUrl,
	optionalCourse,
	orderSections,
	selectCourses,
	visibleFiles,
	type Context
} from './shared.ts';

/** Areas of `core_course_get_updates_since` that only hold what the user did. */
const OWN_ACTIVITY = new Set([
	'answers',
	'attempts',
	'attemptsfinished',
	'attemptsunfinished',
	'completion',
	'submissions'
]);

const COMPLETION = ['not done', 'done', 'done, passed', 'done, failed'];

export const listCourses = defineTool({
	name: 'list_courses',
	title: 'List courses',
	description:
		'The courses the user is enrolled in, with the IDs other tools need. Start here. Shows current ' +
		'and upcoming courses; not_shown counts past and hidden ones, which include_past adds.',
	input: z.object({
		include_past: z.boolean().default(false).describe('Also list past and hidden courses')
	}),
	async run({ moodle, clock }, { include_past }) {
		const all = await moodle.courses();
		const now = clock.now();
		const shown = include_past ? all : currentCourses(all, now);
		return json({
			now: clock.moment(now),
			courses: shown
				.toSorted((a, b) => (b.startdate ?? 0) - (a.startdate ?? 0))
				.map((course) => ({
					id: course.id,
					name: course.fullname,
					short_name: course.shortname === course.fullname ? undefined : course.shortname,
					status: courseStatus(course, now),
					starts: clock.moment(course.startdate),
					ends: clock.moment(course.enddate),
					progress_percent: course.progress == null ? undefined : Math.round(course.progress),
					url: courseUrl(moodle, course.id)
				})),
			not_shown: all.length - shown.length || undefined
		});
	}
});

async function moduleLines(
	{ clock }: Context,
	module: CourseModule,
	attachments: MoodleFile[] = []
): Promise<string> {
	const label = module.modname === 'label';
	const notes = [
		label ? 'text' : module.modname,
		`cmid ${module.id}`,
		...(module.dates ?? []).map((date) => `${date.label} ${clock.deadline(date.timestamp)}`),
		...(module.completion ? [COMPLETION[module.completiondata?.state ?? 0]] : [])
	];
	const description = label
		? await htmlToMarkdown(module.description)
		: await excerpt(module.description);
	const link = module.contents?.find((content) => content.type === 'url')?.fileurl;
	const lines = [
		`- **${label ? 'Text' : module.name}** (${notes.join(', ')})${link ? `: ${link}` : ''}`,
		...(module.uservisible === false || module.availabilityinfo
			? [`Restricted: ${(await excerpt(module.availabilityinfo)) || 'not available yet'}`]
			: []),
		...(description ? [description] : []),
		...[...visibleFiles(module), ...attachments].map(fileLine)
	];
	return lines.join('\n').replace(/\n(?=.)/g, '\n  ');
}

export const getCourse = defineTool({
	name: 'get_course',
	title: 'Get course outline',
	description:
		'A course page as an outline: sections, activities with their cmid (for open_activity), dates, ' +
		'completion, and files with their file_url (for read_file and download_files). A very long ' +
		'course comes in parts; the end says which section to continue with.',
	input: z.object({
		course_id: courseId,
		from_section: z.number().int().min(0).default(0).describe('First section number to show'),
		only_section: z.number().int().min(0).optional().describe('Show just this section number')
	}),
	async run(context, { course_id, from_section, only_section }) {
		const { moodle } = context;
		const [contents, attachments, courses] = await Promise.all([
			moodle.contents(course_id),
			moodle.attachments(course_id),
			moodle.courses()
		]);
		const all = orderSections(contents).map((item, index) => ({ ...item, index }));
		const sections = all.filter((item) =>
			only_section === undefined ? item.index >= from_section : item.index === only_section
		);
		if (!sections.length) {
			throw new MoodleError('The course has no such section.', `Use 0 to ${all.length - 1}.`);
		}
		const name = courses.find((course) => course.id === course_id)?.fullname ?? 'Course';
		let text = `# ${name}\ncourse_id ${course_id}, ${courseUrl(moodle, course_id)}`;
		for (const { title, section, modules, index } of sections) {
			const parts = [`## ${title} (section ${index})`];
			if (section.uservisible === false || section.availabilityinfo) {
				parts.push(
					`Restricted: ${(await excerpt(section.availabilityinfo)) || 'not available yet'}`
				);
			}
			const summary = await htmlToMarkdown(section.summary);
			if (summary) parts.push(summary);
			if (modules.length) {
				const lines = await Promise.all(
					modules.map((module) => moduleLines(context, module, attachments.get(module.id)))
				);
				parts.push(lines.join('\n'));
			}
			const block = `\n\n${parts.join('\n\n')}`;
			if (text.length + block.length > MAX_CHARS && index !== sections[0]!.index) {
				text +=
					`\n\n[The course goes on with section ${index} of ${all.length - 1}: ` +
					`call again with from_section ${index}.]`;
				break;
			}
			text += block;
		}
		return { content: [{ type: 'text', text }] };
	}
});

/** Lower case without accents, so "ubung" finds "Übung". */
const normalize = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

const MAX_HITS = 50;

export const searchMaterials = defineTool({
	name: 'search_materials',
	title: 'Search course materials',
	description:
		'Finds activities and files whose title, description, section or file name contains all words of ' +
		'the query, including files attached to assignments. It does not search inside files or pages: open likely hits with read_file or open_activity.',
	input: z.object({
		query: z.string().trim().min(2).describe('Words to look for; case and accents do not matter'),
		course_id: optionalCourse
	}),
	async run(context, { query, course_id }) {
		const { moodle } = context;
		const words = normalize(query).split(/\s+/);
		const matches = (text: string) => {
			const normalized = normalize(text);
			return words.every((word) => normalized.includes(word));
		};
		const courses = await selectCourses(context, course_id);
		const { results, failed } = await loadEach(
			courses,
			(course) => course.fullname,
			async (course) => {
				const hits = [];
				const [contents, attachments] = await Promise.all([
					moodle.contents(course.id),
					moodle.attachments(course.id)
				]);
				for (const { title, modules } of orderSections(contents)) {
					for (const module of modules) {
						const description = await htmlToMarkdown(module.description);
						const files = [...visibleFiles(module), ...(attachments.get(module.id) ?? [])];
						const about = `${title}\n${module.name}\n${description}`;
						const named = files.filter((file) => matches(`${about}\n${file.filename}`));
						if (!matches(about) && !named.length) continue;
						hits.push({
							course: course.fullname,
							section: title,
							activity: module.name,
							type: module.modname,
							cmid: module.id,
							url: module.url ?? moduleUrl(moodle, module.modname, module.id),
							files: named.length ? named.slice(0, 10).map(fileOut) : undefined,
							more_files: named.length > 10 ? named.length - 10 : undefined
						});
					}
				}
				return hits;
			}
		);
		const hits = results.flat();
		return json({
			hits: hits.slice(0, MAX_HITS),
			not_shown: hits.length > MAX_HITS ? hits.length - MAX_HITS : undefined,
			searched_courses: courses.length,
			failed
		});
	}
});

export const listChanges = defineTool({
	name: 'list_changes',
	title: 'List changes',
	description:
		'Activities that are new or changed since a point in time: new files, edited descriptions, new ' +
		'forum posts, grades. For the content, open the activity by its cmid.',
	input: z.object({
		since: z
			.string()
			.optional()
			.describe('Local date or time such as 2026-12-01 or 2026-12-01T08:00. Default: 7 days ago.'),
		course_id: optionalCourse
	}),
	async run(context, { since, course_id }) {
		const { moodle, clock } = context;
		const start = since ? clock.parse(since) : clock.now() - 7 * 86_400;
		if (start === null) {
			throw new MoodleError('since is not a valid date.', 'Use a form such as 2026-12-01.');
		}
		const { results, failed } = await loadEach(
			await selectCourses(context, course_id),
			(course) => course.fullname,
			async (course) => {
				const [updates, contents] = await Promise.all([
					moodle.call<{
						instances: {
							contextlevel: string;
							id: number;
							updates: { name: string; timeupdated?: number }[];
						}[];
					}>('core_course_get_updates_since', { courseid: course.id, since: start }),
					moodle.contents(course.id)
				]);
				const modules = new Map(
					contents.flatMap((section) => section.modules).map((module) => [module.id, module])
				);
				return updates.instances.flatMap(({ contextlevel, id, updates: areas }) => {
					const module = contextlevel === 'module' && modules.get(id);
					const changed = areas.filter((area) => !OWN_ACTIVITY.has(area.name));
					if (!module || !changed.length) return [];
					const time = Math.max(...changed.map((area) => area.timeupdated ?? 0));
					return [
						{
							time,
							course: course.fullname,
							activity: module.name,
							type: module.modname,
							cmid: id,
							changed: changed.map((area) => area.name),
							url: module.url
						}
					];
				});
			}
		);
		return json({
			since: clock.moment(start),
			changes: results
				.flat()
				.toSorted((a, b) => b.time - a.time)
				.map(({ time, ...change }) => ({ ...change, when: clock.moment(time) })),
			failed
		});
	}
});
