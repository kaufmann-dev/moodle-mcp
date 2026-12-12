/**
 * Calls the tools against the real Moodle with the token from `.env` and prints only whether they
 * worked, how long they took and how much they returned, never any content.
 */
import { loadConfig } from '../src/config.ts';
import { readToken } from '../src/credential.ts';
import { Downloads } from '../src/downloads.ts';
import { TOOLS } from '../src/mcp.ts';
import { MoodleClient } from '../src/moodle/client.ts';
import { MoodleError } from '../src/moodle/errors.ts';
import { READ_FUNCTIONS } from '../src/moodle/functions.ts';
import { Clock } from '../src/time.ts';
import { currentCourses, visibleFiles, type Context } from '../src/tools/shared.ts';

const config = loadConfig();
const token = readToken(`Bearer ${process.env.MOODLE_TOKEN ?? ''}`);
if (!token) {
	console.error('MOODLE_TOKEN in .env is missing or not a Moodle token or app link.');
	process.exit(1);
}
const moodle = new MoodleClient(config.moodleUrl, token);
const clock = new Clock(config.timeZone);
const context: Context = { moodle, clock, downloads: new Downloads(config.origin) };
let failures = 0;

async function run(name: string, input: object = {}, label = name): Promise<string> {
	const tool = TOOLS.find((candidate) => candidate.name === name)!;
	const start = performance.now();
	try {
		const { content } = await tool.run(context, tool.input.parse(input) as never);
		const size = content.reduce((sum, item) => sum + JSON.stringify(item).length, 0);
		const first = content[0]?.type === 'text' ? content[0].text : '';
		const partial = /"failed":\[/.test(first) ? ', INCOMPLETE' : '';
		const time = Math.round(performance.now() - start);
		console.log(`ok    ${label}: ${size} characters, ${time} ms${partial}`);
		return first;
	} catch (error) {
		failures++;
		const known = error instanceof MoodleError;
		console.log(`FAIL  ${label}: ${known ? `${error.code ?? ''} ${error.message}` : error}`);
		return '';
	}
}

const site = await moodle.site();
console.log(`Moodle ${site.release ?? 'of unknown version'}`);
const offered = new Set(site.functions.map((item) => item.name));
const absent = READ_FUNCTIONS.filter((name) => !offered.has(name));
console.log(`Functions not offered here: ${absent.join(', ') || 'none'}`);

for (const name of [
	'list_courses',
	'get_calendar',
	'list_assignments',
	'list_quizzes',
	'get_grades',
	'list_discussions',
	'list_changes',
	'get_notifications',
	'get_messages'
]) {
	await run(name);
}
await run('search_materials', { query: 'pdf' });

// One activity of each type and one file of each extension across the current courses.
const modules = new Map<string, number>();
const files = new Map<string, string>();
for (const course of currentCourses(await moodle.courses(), clock.now())) {
	await run('get_course', { course_id: course.id }, `get_course ${course.id}`);
	await run('get_grades', { course_id: course.id }, `get_grades ${course.id}`);
	for (const module of (await moodle.contents(course.id)).flatMap((section) => section.modules)) {
		if (module.uservisible === false) continue;
		if (!modules.has(module.modname)) modules.set(module.modname, module.id);
		for (const file of visibleFiles(module)) {
			const extension = file.filename.split('.').at(-1)!.toLowerCase();
			if (!files.has(extension)) files.set(extension, file.fileurl!);
		}
	}
}
for (const [type, cmid] of modules) await run('open_activity', { cmid }, `open_activity ${type}`);
for (const [type, file_url] of files) await run('read_file', { file_url }, `read_file ${type}`);
const pdf = files.get('pdf');
if (pdf) await run('read_file', { file_url: pdf, pages: '1-2' }, 'read_file pdf pages');
await run('download_files', { all_courses: true });

const attempt = (await run('list_quizzes', {}, 'list_quizzes again')).match(/"attempt_id":(\d+)/);
if (attempt) await run('get_quiz_attempt', { attempt_id: Number(attempt[1]) });
const conversation = (await run('get_messages', {}, 'get_messages again')).match(
	/"conversation_id":(\d+)/
);
if (conversation) {
	await run('get_messages', { conversation_id: Number(conversation[1]) }, 'get_messages one');
}
// read_discussion is left out: Moodle may mark the posts as read.

console.log(failures ? `${failures} failed` : 'All worked');
process.exit(failures ? 1 : 0);
