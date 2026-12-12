import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { unzipSync, strFromU8 } from 'fflate';
import { loadConfig } from '../src/config.ts';
import { Downloads } from '../src/downloads.ts';
import { TOOLS } from '../src/mcp.ts';
import { MoodleClient } from '../src/moodle/client.ts';
import { createHttpServer } from '../src/server.ts';
import { Clock } from '../src/time.ts';
import { quizState } from '../src/tools/work.ts';
import { EXPIRED_TOKEN, FakeMoodle, OTHER_TOKEN, TOKEN } from './fake-moodle.ts';

let moodle: FakeMoodle;
let server: Server;
let origin: string;
/** Everything the server wrote to the console or sent; the token must never be in it. */
const output: string[] = [];

before(async () => {
	moodle = await new FakeMoodle().start();
	for (const method of ['log', 'error', 'warn'] as const) {
		console[method] = (...args: unknown[]) => void output.push(args.map(String).join(' '));
	}
	// The port is only known once the server listens, so find a free one first.
	const probe = createHttpServer(
		loadConfig({ MOODLE_URL: moodle.url, ORIGIN: 'http://localhost' })
	);
	const listen = (target: Server, port: number) =>
		new Promise<number>((resolve) =>
			target.listen(port, '127.0.0.1', () => resolve((target.address() as AddressInfo).port))
		);
	const port = await listen(probe, 0);
	await new Promise((resolve) => probe.close(resolve));
	origin = `http://127.0.0.1:${port}`;
	server = createHttpServer(loadConfig({ MOODLE_URL: moodle.url, ORIGIN: origin }));
	await listen(server, port);
});

after(() => {
	server.close();
	server.closeAllConnections();
	moodle.stop();
});

beforeEach(() => moodle.overrides.clear());

async function rpc(method: string, params: object, token: string | null = TOKEN) {
	const response = await fetch(`${origin}/mcp`, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			accept: 'application/json, text/event-stream',
			...(token ? { authorization: `Bearer ${token}` } : {})
		},
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
	});
	const text = await response.text();
	output.push(text);
	const data = text.match(/^data: (.*)$/m)?.[1] ?? text;
	return { response, body: data ? JSON.parse(data) : undefined };
}

interface Result {
	isError?: boolean;
	content: { type: string; text?: string; data?: string; mimeType?: string }[];
}

async function call(name: string, args: object = {}, token = TOKEN) {
	const { body } = await rpc('tools/call', { name, arguments: args }, token);
	assert.ok(body.result, JSON.stringify(body));
	const result = body.result as Result;
	return { result, text: result.content.find((item) => item.type === 'text')?.text ?? '' };
}

async function data(name: string, args: object = {}, token = TOKEN) {
	const { result, text } = await call(name, args, token);
	assert.ok(!result.isError, text);
	return JSON.parse(text);
}

async function text(name: string, args: object = {}) {
	const { result, text } = await call(name, args);
	assert.ok(!result.isError, text);
	return text;
}

async function failure(name: string, args: object = {}, token = TOKEN) {
	const { result, text } = await call(name, args, token);
	assert.equal(result.isError, true, text);
	return text;
}

test('requests without a usable token get 401, other methods 405, other paths 404', async () => {
	for (const token of [null, 'not-a-token']) {
		const { response } = await rpc('tools/list', {}, token);
		assert.equal(response.status, 401);
		assert.match(response.headers.get('www-authenticate')!, /^Bearer/);
	}
	const get = await fetch(`${origin}/mcp`);
	assert.equal(get.status, 405);
	assert.equal(get.headers.get('allow'), 'POST');
	assert.equal((await fetch(`${origin}/`)).status, 404);
	assert.equal((await fetch(`${origin}/download/unknown`)).status, 404);
});

test('initialize and tools/list describe a read-only server', async () => {
	const { body } = await rpc('initialize', {
		protocolVersion: '2025-06-18',
		capabilities: {},
		clientInfo: { name: 'test', version: '1' }
	});
	assert.match(body.result.instructions, /Read-only/);
	const list = await rpc('tools/list', {});
	const tools = list.body.result.tools as {
		name: string;
		annotations: { readOnlyHint: boolean };
		inputSchema: { type: string };
	}[];
	assert.deepEqual(
		tools.map((tool) => tool.name),
		TOOLS.map((tool) => tool.name)
	);
	assert.equal(tools.length, 16);
	assert.ok(
		tools.every((tool) => tool.annotations.readOnlyHint && tool.inputSchema.type === 'object')
	);
});

test('an expired token is explained, with the link to renew it', async () => {
	for (const name of ['list_courses', 'get_notifications', 'get_calendar']) {
		const message = await failure(name, {}, EXPIRED_TOKEN);
		assert.match(message, /rejected the token/);
		assert.match(message, /launch\.php\?service=moodle_mobile_app/);
		assert.match(message, /RSS/);
	}
});

test('two users never share cached data', async () => {
	assert.equal((await data('list_courses')).courses[0].id, 100);
	assert.equal((await data('list_courses', {}, OTHER_TOKEN)).courses[0].id, 200);
	assert.equal((await data('list_courses')).courses[0].id, 100);
});

test('a Moodle error never looks like an empty result', async () => {
	const tools: [string, string, object?][] = [
		['mod_assign_get_assignments', 'list_assignments'],
		['mod_assign_get_submission_status', 'list_assignments'],
		['mod_quiz_get_quizzes_by_courses', 'list_quizzes'],
		['mod_forum_get_forums_by_courses', 'list_discussions'],
		['mod_forum_get_forum_discussions', 'list_discussions'],
		['core_calendar_get_calendar_events', 'get_calendar'],
		['core_calendar_get_action_events_by_timesort', 'get_calendar'],
		['core_course_get_updates_since', 'list_changes'],
		['message_popup_get_popup_notifications', 'get_notifications'],
		['core_message_get_conversations', 'get_messages'],
		['gradereport_overview_get_course_grades', 'get_grades'],
		['gradereport_user_get_grade_items', 'get_grades', { course_id: 100 }]
	];
	for (const [name, tool, args] of tools) {
		moodle.overrides.set(name, () => ({
			exception: 'moodle_exception',
			errorcode: 'nopermissions',
			message: 'Keine Berechtigung'
		}));
		assert.match(await failure(tool, args), /Keine Berechtigung/, tool);
		moodle.overrides.clear();
	}
});

test('a partial failure is named next to the results', async () => {
	const answer = moodle.answers().mod_assign_get_submission_status!;
	moodle.overrides.set('mod_assign_get_submission_status', (params) =>
		params.get('assignid') === '41'
			? { exception: 'x', errorcode: 'nopermissions', message: 'Keine Berechtigung' }
			: answer(params)
	);
	const result = await data('list_assignments');
	assert.equal(result.assignments.length, 1);
	assert.match(result.failed[0], /Schon abgegeben: .*Keine Berechtigung/);
});

test('courses: current by default, with the outline, search and changes', async () => {
	const current = await data('list_courses');
	assert.deepEqual(
		current.courses.map((course: { name: string }) => course.name),
		['Statistik I']
	);
	assert.equal(current.not_shown, 1);
	assert.equal(current.courses[0].progress_percent, 33);
	assert.equal((await data('list_courses', { include_past: true })).courses.length, 2);

	const outline = await text('get_course', { course_id: 100 });
	assert.match(outline, /\*\*Folien: Einheit 1 & 2\*\* \(resource, cmid 1, done\)/);
	assert.match(outline, /- Übung 1\.pdf \(1 KB\): http.*\/%C3%9Cbung%201\.pdf\n/);
	assert.match(outline, /Raum 1\.01/);
	assert.match(outline, /https:\/\/video\.example\/1/);
	assert.match(outline, /## Woche 1 \/ Extra \(section 2\)/);
	assert.doesNotMatch(outline, /<p>|index\.html/);
	const section = await text('get_course', { course_id: 100, only_section: 1 });
	assert.doesNotMatch(section, /Folien/);

	const found = await data('search_materials', { query: 'ubung PDF' });
	assert.deepEqual(
		found.hits.map((hit: { cmid: number }) => hit.cmid),
		[1]
	);
	assert.equal(found.hits[0].files[0].name, 'Übung 1.pdf');
	// Files attached to an assignment are missing from Moodle's course contents.
	const attached = await data('search_materials', { query: 'task.json' });
	assert.equal(attached.hits[0].cmid, 4);
	assert.match(outline, /\*\*Hausübung\*\*[^*]*- task\.json/);

	const changes = await data('list_changes', { since: '2026-01-01' });
	assert.deepEqual(
		changes.changes.map((change: { cmid: number }) => change.cmid),
		[1]
	);
	assert.match(await failure('list_changes', { since: 'gestern' }), /not a valid date/);
	assert.match(await failure('list_changes', { course_id: 999 }), /not enrolled/);
});

test('open_activity reads every type', async () => {
	const expected: [number, RegExp][] = [
		[1, /Übung 1\.pdf \(1 KB\)/],
		[2, /data\/results\.csv/],
		[3, /## Intro\n\nFirst \*\*chapter\*\*/],
		[4, /not submitted[\s\S]*Rechne \\\(x\^2\\\)[\s\S]*task\.json/],
		[5, /Raum 1\.01/],
		[6, /Link: https:\/\/video\.example\/1/],
		[7, /\| Tag \|[\s\S]*https:\/\/video\.example\/embed\/9/],
		[8, /\*\*Median\*\*: Mitte/],
		[9, /## Start\n\nWiki-Text/],
		[10, /## Seite 1\n\nLerntext/],
		[11, /attempt_id 900/],
		[12, /discussion_id 700/],
		[13, /Wann passt es\?[\s\S]*only be used on the website/]
	];
	for (const [cmid, pattern] of expected) {
		assert.match(await text('open_activity', { cmid }), pattern, `cmid ${cmid}`);
	}
	const url = `${moodle.url}/mod/page/view.php?id=7`;
	assert.match(await text('open_activity', { url }), /# Ablauf/);
	assert.match(await failure('open_activity', { cmid: 999 }), /no such item/);
	assert.match(await failure('open_activity', {}), /either cmid or url/);
	assert.match(
		await failure('open_activity', { url: 'https://evil.example/' }),
		/not lead to this/
	);
	const thread = `${moodle.url}/mod/forum/discuss.php?d=700`;
	assert.match(await failure('open_activity', { url: thread }), /read_discussion.*700/);
});

test('read_file returns text, pages and pictures', async () => {
	const slides = moodle.file('/1/mod_resource/content/1/Übung 1.pdf');
	assert.match(await text('read_file', { file_url: slides }), /# Übung 1\.pdf\n\nHello slides/);
	const { result } = await call('read_file', { file_url: slides, pages: '1-3' });
	assert.equal(result.content[0]!.text, 'Übung 1.pdf: page 1 of 1.');
	assert.equal(result.content[1]!.mimeType, 'image/jpeg');
	assert.match(await failure('read_file', { file_url: slides, pages: '4' }), /only 1 pages/);

	const folder = '/2/mod_folder/content/1/data';
	assert.match(
		await text('read_file', { file_url: moodle.file(`${folder}/results.csv`) }),
		/Änne,5/
	);
	const picture = await call('read_file', { file_url: moodle.file(`${folder}/pic.png`) });
	assert.equal(picture.result.content[1]!.type, 'image');
	const model = moodle.file(`${folder}/model.bin`);
	assert.match(
		await failure('read_file', { file_url: model }),
		/cannot be read[\s\S]*download_files/
	);

	const attachment = '/4/mod_assign/introattachment/0';
	assert.match(
		await text('read_file', { file_url: moodle.file(`${attachment}/task.json`) }),
		/"task":1/
	);
	const long = moodle.file(`${attachment}/long.txt`);
	const first = await text('read_file', { file_url: long });
	const offset = Number(first.match(/call again with offset (\d+)/)![1]);
	assert.match(await text('read_file', { file_url: long, offset }), /\n\nline of text\n/);

	const empty = moodle.file('/1/mod_resource/content/1/empty.pdf');
	assert.match(await failure('read_file', { file_url: empty }), /pages "1-4"/);
	assert.match(await failure('read_file', { file_url: moodle.file('/9/gone.pdf') }), /no file/);
	assert.match(
		await failure('read_file', { file_url: moodle.file('/9/redirect.pdf') }),
		/HTTP 303/
	);
	assert.match(
		await failure('read_file', {
			file_url: 'https://evil.example/webservice/pluginfile.php/1/a.pdf'
		}),
		/not a file of this Moodle/
	);
});

test('calendar, work, grades, forums and messages', async () => {
	const { events } = await data('get_calendar');
	assert.equal(events.length, 2);
	assert.equal(events[0].details, 'HS 1');
	assert.equal(events[1].action, 'Abgabe hinzufügen');
	assert.match(await failure('get_calendar', { from: '2026-12-14', to: '2026-12-01' }), /period/);

	const { assignments } = await data('list_assignments');
	assert.equal(assignments[0].status, 'submitted');
	assert.equal(assignments[0].grade, '9,00 / 10,00');
	assert.equal(assignments[0].overdue, undefined);
	const open = await data('list_assignments', { only_open: true });
	assert.deepEqual(
		open.assignments.map((assignment: { cmid: number }) => assignment.cmid),
		[4]
	);

	const { quizzes } = await data('list_quizzes');
	assert.equal(quizzes[0].best_grade, 8.5);
	assert.equal(quizzes[0].attempts[0].attempt_id, 900);
	const review = await text('get_quiz_attempt', { attempt_id: 900 });
	assert.match(
		review,
		/Richtig, 1\.00 of 1 marks\)\n\nWas ist der Median\?\n- ☒ a\. Mitte \(Richtig\)\n- ☐ b\. Summe$/
	);

	assert.deepEqual(
		(await data('get_grades')).courses.map((course: { grade: string }) => course.grade),
		['85,00', 'none yet']
	);
	const { items } = await data('get_grades', { course_id: 100 });
	assert.equal(items[0].feedback, 'Sehr gut');
	assert.equal(items[1].name, 'Course total');

	const { discussions } = await data('list_discussions', { only_announcements: true });
	assert.equal(discussions[0].preview, 'Neuer Termin: **Montag**');
	const thread = await text('read_discussion', { discussion_id: 700 });
	assert.match(thread, /plan\.pdf \(2 KB\): http.*plan\.pdf\n/);
	assert.match(thread, /reply to Prof\. C, post 1/);

	assert.equal((await data('get_notifications')).notifications[0].unread, true);
	const { conversations } = await data('get_messages');
	assert.equal(conversations[0].with, 'Kollegin D');
	assert.equal(conversations[0].last_message.text, 'Hallo');
	const { messages } = await data('get_messages', { conversation_id: 300 });
	assert.deepEqual(
		messages.map((message: { from: string }) => message.from),
		['the user', 'Kollegin D']
	);
});

test('older Moodle versions use the former name of the attempts function', async () => {
	moodle.overrides.set('core_webservice_get_site_info', () => ({ userid: 42, functions: [] }));
	moodle.overrides.set(
		'mod_quiz_get_user_attempts',
		moodle.answers().mod_quiz_get_user_quiz_attempts!
	);
	// A client of its own, because the site information of TOKEN is already cached.
	const client = new MoodleClient(moodle.url, OTHER_TOKEN);
	client.site = () => client.call('core_webservice_get_site_info');
	const state = await quizState(
		{ moodle: client, clock: new Clock('Europe/Vienna'), downloads: new Downloads(origin) },
		{ id: 110, coursemodule: 11, course: 100, name: 'Test 1' }
	);
	assert.equal(state.attempts.length, 1);
	assert.ok(moodle.calls.some(({ name }) => name === 'mod_quiz_get_user_attempts'));
});

test('a single file is downloaded under its own name', async () => {
	const file = '/1/mod_resource/content/1/Übung 1.pdf';
	const link = await data('download_files', { file_urls: [moodle.file(file)] });
	assert.equal(link.files, 1);
	assert.equal(link.file_name, 'Übung 1.pdf');
	// The link works more than once.
	for (let round = 0; round < 2; round++) {
		const response = await fetch(link.url);
		assert.equal(response.status, 200);
		assert.equal(
			response.headers.get('content-disposition'),
			`attachment; filename="_bung 1.pdf"; filename*=UTF-8''%C3%9Cbung%201.pdf`
		);
		assert.equal(response.headers.get('cache-control'), 'no-store');
		assert.equal(response.headers.get('content-type'), 'application/pdf');
		assert.deepEqual(Buffer.from(await response.arrayBuffer()), moodle.files.get(file)!.data);
	}
	assert.match(
		await failure('download_files', { file_urls: [moodle.file('/9/gone.pdf')] }),
		/no file/
	);
});

test('a course is downloaded as a ZIP with all types, and says what is missing', async () => {
	const link = await data('download_files', { course_ids: [100] });
	assert.equal(link.file_name, 'Statistik I.zip');
	const gone = moodle.files.get('/2/mod_folder/content/1/data/model.bin')!;
	moodle.files.delete('/2/mod_folder/content/1/data/model.bin');
	const response = await fetch(link.url);
	const zip = unzipSync(new Uint8Array(await response.arrayBuffer()));
	moodle.files.set('/2/mod_folder/content/1/data/model.bin', gone);
	assert.deepEqual(Object.keys(zip), [
		'Statistik I/00 Allgemeines/Übung 1.pdf',
		'Statistik I/00 Allgemeines/Material/data/results.csv',
		'Statistik I/00 Allgemeines/Material/data/pic.png',
		'Statistik I/00 Allgemeines/Skript/7/index.html',
		'Statistik I/00 Allgemeines/Hausübung/task.json',
		'Statistik I/00 Allgemeines/Hausübung/long.txt',
		'_nicht geladen.txt'
	]);
	assert.match(strFromU8(zip['_nicht geladen.txt']!), /Material\/data\/model\.bin: /);
	assert.equal(zip['Statistik I/00 Allgemeines/Hausübung/long.txt']!.length, 130_000);

	const filtered = await data('download_files', { all_courses: true, extensions: ['.PNG', 'csv'] });
	assert.equal(filtered.files, 2);
	assert.match(
		await failure('download_files', { all_courses: true, extensions: ['docx'] }),
		/no files to download/
	);
	assert.match(await failure('download_files', {}), /exactly one/);
	assert.match(
		await failure('download_files', { course_ids: [100], all_courses: true }),
		/exactly one/
	);
});

test('a link expires after an hour', async (context) => {
	const link = await data('download_files', { all_courses: true });
	context.mock.timers.enable({ apis: ['Date'], now: Date.now() + 61 * 60_000 });
	const response = await fetch(link.url);
	assert.equal(response.status, 404);
	assert.match(await response.text(), /abgelaufen/);
});

test('the token stays out of results, logs and addresses', () => {
	for (const token of [TOKEN, OTHER_TOKEN, EXPIRED_TOKEN]) {
		assert.ok(output.every((line) => !line.includes(token)));
		assert.ok(moodle.urls.every((url) => !url.includes(token)));
	}
	assert.ok(output.length > 50);
});
