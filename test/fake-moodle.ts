import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createCanvas } from '@napi-rs/canvas';

export const TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
export const OTHER_TOKEN = 'ffffffffffffffffffffffffffffffff';
export const EXPIRED_TOKEN = '00000000000000000000000000000000';

const now = Math.floor(Date.now() / 1000);
const DAY = 86_400;

/** A one-page PDF without any library: correct offsets are all a reader needs. */
function pdf(text: string): Buffer {
	const stream = `BT /F1 24 Tf 40 100 Td (${text}) Tj ET`;
	const objects = [
		'<< /Type /Catalog /Pages 2 0 R >>',
		'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
		'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
		`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
		'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
	];
	let out = '%PDF-1.4\n';
	const offsets = objects.map((body, index) => {
		const offset = out.length;
		out += `${index + 1} 0 obj\n${body}\nendobj\n`;
		return offset;
	});
	const start = out.length;
	out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	out += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
	out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`;
	return Buffer.from(out, 'latin1');
}

export class FakeMoodle {
	readonly server: Server;
	/** Every function called, with its parameters. */
	readonly calls: { name: string; params: URLSearchParams }[] = [];
	/** Tests replace answers here; a function returns the JSON body. */
	readonly overrides = new Map<string, (params: URLSearchParams) => unknown>();
	readonly files = new Map<string, { type: string; data: Buffer }>();
	/** Requests for files that carried the token anywhere but in the body. */
	readonly urls: string[] = [];
	url = '';

	constructor() {
		const picture = createCanvas(40, 20);
		this.files.set('/1/mod_resource/content/1/Übung 1.pdf', {
			type: 'application/pdf',
			data: pdf('Hello slides')
		});
		this.files.set('/1/mod_resource/content/1/empty.pdf', {
			type: 'application/pdf',
			data: pdf(' ')
		});
		this.files.set('/2/mod_folder/content/1/data/results.csv', {
			type: 'text/csv',
			data: Buffer.from('name,points\nÄnne,5\n')
		});
		this.files.set('/2/mod_folder/content/1/data/pic.png', {
			type: 'image/png',
			data: picture.toBuffer('image/png')
		});
		this.files.set('/2/mod_folder/content/1/data/model.bin', {
			type: 'application/octet-stream',
			data: Buffer.from([1, 2, 3, 4])
		});
		this.files.set('/3/mod_book/chapter/7/index.html', {
			type: 'text/html',
			data: Buffer.from('<p>First <b>chapter</b></p>')
		});
		this.files.set('/4/mod_assign/introattachment/0/task.json', {
			type: 'application/json',
			data: Buffer.from('{"task":1}')
		});
		this.files.set('/4/mod_assign/introattachment/0/long.txt', {
			type: 'text/plain',
			data: Buffer.from('line of text\n'.repeat(10_000))
		});
		this.server = createServer(async (request, response) => {
			let body = '';
			for await (const chunk of request) body += chunk;
			const params = new URLSearchParams(body);
			const path = decodeURIComponent(request.url!);
			this.urls.push(request.url!);
			const json = (value: unknown, status = 200) =>
				response
					.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
					.end(JSON.stringify(value));
			const token = params.get('wstoken') ?? params.get('token');
			if (token !== TOKEN && token !== OTHER_TOKEN) {
				return json({
					exception: 'core\\exception\\moodle_exception',
					errorcode: 'invalidtoken',
					message: 'Invalid token - token not found'
				});
			}
			if (path === '/webservice/rest/server.php') {
				const name = params.get('wsfunction')!;
				this.calls.push({ name, params });
				const answer = this.overrides.get(name) ?? this.answers()[name];
				if (!answer) {
					return json({
						exception: 'webservice_access_exception',
						errorcode: 'accessexception',
						message: 'Access control exception'
					});
				}
				return json(answer(params));
			}
			const file = this.files.get(path.replace('/webservice/pluginfile.php', ''));
			if (path.endsWith('/redirect.pdf')) {
				return response.writeHead(303, { Location: 'https://example.com/' }).end();
			}
			if (!file) return json({ error: 'File not found', errorcode: 'filenotfound' }, 404);
			response.writeHead(200, { 'Content-Type': file.type, 'Content-Length': file.data.length });
			response.end(file.data);
		});
	}

	async start(): Promise<this> {
		await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
		this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
		return this;
	}

	stop(): void {
		this.server.close();
		this.server.closeAllConnections();
	}

	file(path: string): string {
		return `${this.url}/webservice/pluginfile.php${encodeURI(path)}`;
	}

	#file(path: string) {
		const name = path.split('/').at(-1)!;
		return {
			type: 'file',
			filename: name,
			filepath: path.includes('/data/') ? '/data/' : '/',
			filesize: this.files.get(path)?.data.length ?? 0,
			fileurl: `${this.file(path)}?forcedownload=1`,
			timemodified: 1_760_000_000
		};
	}

	answers(): Record<string, (params: URLSearchParams) => unknown> {
		const module = (id: number, modname: string, name: string, more: object = {}) => ({
			id,
			modname,
			name,
			instance: id * 10,
			url: `${this.url}/mod/${modname}/view.php?id=${id}`,
			uservisible: true,
			contents: [],
			...more
		});
		const modules = [
			module(1, 'resource', 'Folien: Einheit 1 &amp; 2', {
				description: '<p>Die <b>Folien</b> zur Übung</p>',
				completion: 1,
				completiondata: { state: 1 },
				contents: [this.#file('/1/mod_resource/content/1/Übung 1.pdf')]
			}),
			module(2, 'folder', 'Material', {
				contents: [
					this.#file('/2/mod_folder/content/1/data/results.csv'),
					this.#file('/2/mod_folder/content/1/data/pic.png'),
					this.#file('/2/mod_folder/content/1/data/model.bin')
				]
			}),
			module(3, 'book', 'Skript', {
				contents: [
					{
						type: 'content',
						filename: 'structure',
						filepath: '/',
						fileurl: null,
						content: JSON.stringify([
							{ title: 'Intro', href: '7/index.html', level: 0, hidden: '0', subitems: [] }
						])
					},
					{ ...this.#file('/3/mod_book/chapter/7/index.html'), filepath: '/7/' }
				]
			}),
			module(4, 'assign', 'Hausübung', {
				dates: [{ label: 'Fällig:', timestamp: now + 5 * DAY }]
			}),
			module(5, 'label', 'Hinweis', { description: '<h4>Bitte lesen</h4><p>Raum 1.01</p>' }),
			module(6, 'url', 'Video', {
				contents: [{ type: 'url', filename: 'Video', fileurl: 'https://video.example/1' }]
			}),
			module(7, 'page', 'Ablauf'),
			module(8, 'glossary', 'Begriffe'),
			module(9, 'wiki', 'Wiki'),
			module(10, 'lesson', 'Lektion'),
			module(11, 'quiz', 'Test 1'),
			module(12, 'forum', 'Ankündigungen'),
			module(13, 'choice', 'Abstimmung', { description: '<p>Wann passt es?</p>' })
		];
		const post = {
			subject: 'Prüfung verschoben',
			message: '<p>Neuer Termin: <b>Montag</b></p>',
			attachments: []
		};
		return {
			core_webservice_get_site_info: (params) => ({
				sitename: 'Fake',
				fullname: params.get('wstoken') === TOKEN ? 'Student A' : 'Student B',
				userid: params.get('wstoken') === TOKEN ? 42 : 43,
				release: '5.0',
				functions: [{ name: 'mod_quiz_get_user_quiz_attempts' }]
			}),
			core_enrol_get_users_courses: (params) =>
				params.get('userid') === '42'
					? [
							{
								id: 100,
								fullname: 'Statistik I',
								shortname: 'STAT',
								startdate: now - 30 * DAY,
								enddate: now + 60 * DAY,
								progress: 33.3,
								hidden: false
							},
							{
								id: 101,
								fullname: 'Alter Kurs',
								shortname: 'ALT',
								startdate: now - 500 * DAY,
								enddate: now - 300 * DAY,
								progress: null,
								hidden: false
							}
						]
					: [{ id: 200, fullname: 'Course of B', shortname: 'B', startdate: 0, enddate: 0 }],
			core_course_get_contents: () => [
				{ id: 1, section: 0, name: 'Allgemeines', summary: '', modules: modules.slice(0, 6) },
				{
					id: 2,
					section: 1,
					name: 'Woche 1',
					summary: '<p>Grundlagen</p>',
					modules: [...modules.slice(6), module(14, 'subsection', 'Extra', { instance: 77 })]
				},
				{
					id: 3,
					section: 2,
					name: 'Extra',
					summary: '',
					component: 'mod_subsection',
					itemid: 77,
					modules: [module(15, 'page', 'Bonus')]
				}
			],
			core_course_get_course_module: (params) => {
				const cm = modules.find(({ id }) => String(id) === params.get('cmid'));
				if (!cm) {
					return {
						exception: 'dml_missing_record_exception',
						errorcode: 'invalidcoursemodule',
						message: 'Invalid course module ID'
					};
				}
				return { cm: { ...cm, course: 100 }, warnings: [] };
			},
			core_course_get_updates_since: () => ({
				instances: [
					{
						contextlevel: 'module',
						id: 1,
						updates: [{ name: 'contentfiles', timeupdated: now - DAY, itemids: [5] }]
					},
					{ contextlevel: 'module', id: 4, updates: [{ name: 'submissions', itemids: [1] }] }
				],
				warnings: []
			}),
			core_group_get_course_user_groups: () => ({
				groups: [{ id: 9, name: 'Gruppe A', courseid: 100 }],
				warnings: []
			}),
			core_calendar_get_action_events_by_timesort: () => ({
				events: [
					{
						id: 500,
						name: 'Hausübung ist fällig',
						modulename: 'assign',
						eventtype: 'due',
						timestart: now + 5 * DAY,
						timeduration: 0,
						timesort: now + 5 * DAY,
						url: `${this.url}/mod/assign/view.php?id=4`,
						course: { id: 100, fullname: 'Statistik I' },
						action: { name: 'Abgabe hinzufügen', url: '', actionable: true }
					}
				],
				firstid: 500,
				lastid: 500
			}),
			core_calendar_get_calendar_events: () => ({
				events: [
					{
						id: 500,
						name: 'Hausübung ist fällig',
						courseid: 100,
						modulename: 'assign',
						eventtype: 'due',
						timestart: now + 5 * DAY,
						timeduration: 0
					},
					{
						id: 501,
						name: 'Vorlesung',
						description: '<p>HS 1</p>',
						courseid: 100,
						modulename: null,
						eventtype: 'course',
						timestart: now + DAY,
						timeduration: 5400
					}
				],
				warnings: []
			}),
			mod_assign_get_assignments: () => ({
				courses: [
					{
						id: 100,
						assignments: [
							{
								id: 40,
								cmid: 4,
								course: 100,
								name: 'Hausübung',
								nosubmissions: 0,
								duedate: now + 5 * DAY,
								allowsubmissionsfromdate: 0,
								cutoffdate: 0,
								teamsubmission: 0,
								intro: '<p>Rechne \\(x^2\\)</p>',
								introattachments: [
									this.#file('/4/mod_assign/introattachment/0/task.json'),
									this.#file('/4/mod_assign/introattachment/0/long.txt')
								]
							},
							{
								id: 41,
								cmid: 44,
								course: 100,
								name: 'Schon abgegeben',
								nosubmissions: 0,
								duedate: now - DAY,
								allowsubmissionsfromdate: 0,
								cutoffdate: 0,
								teamsubmission: 0
							}
						]
					}
				],
				warnings: []
			}),
			mod_assign_get_submission_status: (params) =>
				params.get('assignid') === '40'
					? { lastattempt: { graded: false, locked: false, extensionduedate: null } }
					: {
							lastattempt: {
								submission: { status: 'submitted', timemodified: now - 2 * DAY, plugins: [] },
								graded: true,
								locked: false,
								extensionduedate: null
							},
							feedback: {
								gradefordisplay: '9,00&nbsp;/&nbsp;10,00',
								gradeddate: now - DAY,
								plugins: []
							}
						},
			mod_page_get_pages_by_courses: () => ({
				pages: [
					{
						coursemodule: 7,
						content:
							'<p>Plan</p><table><tr><th>Tag</th></tr><tr><td>Mo</td></tr></table>' +
							'<iframe src="https://video.example/embed/9"></iframe>',
						contentfiles: []
					}
				],
				warnings: []
			}),
			mod_glossary_get_entries_by_letter: () => ({
				count: 1,
				entries: [{ concept: 'Median', definition: '<p>Mitte</p>', attachments: [] }]
			}),
			mod_wiki_get_subwiki_pages: () => ({
				pages: [{ title: 'Start', cachedcontent: '<p>Wiki-Text</p>' }]
			}),
			mod_lesson_get_pages: () => ({
				pages: [{ page: { title: 'Seite 1', contents: '<p>Lerntext</p>', typestring: 'Inhalt' } }]
			}),
			mod_quiz_get_quizzes_by_courses: () => ({
				quizzes: [
					{
						id: 110,
						coursemodule: 11,
						course: 100,
						name: 'Test 1',
						timeopen: now - DAY,
						timeclose: now + DAY,
						timelimit: 1800,
						attempts: 2,
						grade: 10
					}
				]
			}),
			mod_quiz_get_user_quiz_attempts: () => ({
				attempts: [
					{
						id: 900,
						quiz: 110,
						attempt: 1,
						state: 'finished',
						timestart: now - 90,
						timefinish: now
					}
				]
			}),
			mod_quiz_get_user_best_grade: () => ({ hasgrade: true, grade: 8.5, warnings: [] }),
			mod_quiz_get_attempt_review: () => ({
				grade: '8.5',
				attempt: { id: 900, quiz: 110, attempt: 1, state: 'finished', timefinish: now },
				additionaldata: [{ id: 'feedback', title: 'Feedback', content: '<p>Gut!</p>' }],
				questions: [
					{
						slot: 1,
						type: 'multichoice',
						questionnumber: '1',
						status: 'Richtig',
						mark: '1.00',
						maxmark: 1,
						html:
							'<div class="que"><div class="info"><h3>Frage 1</h3></div><div class="content">' +
							'<div class="qtext"><p>Was ist der Median?</p></div><div class="answer">' +
							'<div class="r0"><input type="radio" name="a" value="0" checked="checked" /><div><span>a. </span><div><p>Mitte</p></div></div>' +
							'<i class="icon" title="Richtig"></i></div>' +
							'<div class="r1"><input type="radio" name="a" value="1" /><div><span>b. </span><div><p>Summe</p></div></div></div>' +
							'</div></div></div>'
					}
				]
			}),
			gradereport_overview_get_course_grades: () => ({
				grades: [
					{ courseid: 100, grade: '85,00', rawgrade: '85.0' },
					{ courseid: 101, grade: '-', rawgrade: null }
				]
			}),
			gradereport_user_get_grade_items: () => ({
				usergrades: [
					{
						gradeitems: [
							{
								itemname: 'Hausübung',
								itemtype: 'mod',
								itemmodule: 'assign',
								cmid: 4,
								gradeformatted: '9,00',
								rangeformatted: '0&ndash;10',
								percentageformatted: '90,00 %',
								feedback: '<p>Sehr gut</p>'
							},
							{ itemname: null, itemtype: 'course', itemmodule: null, gradeformatted: '-' }
						]
					}
				]
			}),
			mod_forum_get_forums_by_courses: () => [
				{ id: 120, course: 100, cmid: 12, type: 'news', name: 'Ankündigungen', numdiscussions: 1 }
			],
			mod_forum_get_forum_discussions: () => ({
				discussions: [
					{
						discussion: 700,
						name: post.subject,
						message: post.message,
						userfullname: 'Prof. C',
						created: now - DAY,
						timemodified: now - DAY,
						numreplies: 1,
						numunread: 0,
						pinned: false
					}
				]
			}),
			mod_forum_get_discussion_posts: () => ({
				posts: [
					{
						...post,
						id: 1,
						author: { fullname: 'Prof. C' },
						hasparent: false,
						parentid: null,
						timecreated: now - DAY,
						isdeleted: false,
						attachments: [
							{
								filename: 'plan.pdf',
								filepath: '/',
								filesize: 2048,
								url: `${this.url}/pluginfile.php/9/mod_forum/attachment/1/plan.pdf?forcedownload=1`
							}
						]
					},
					{
						...post,
						id: 2,
						subject: 'Re: Prüfung verschoben',
						message: '<p>Danke</p>',
						author: { fullname: 'Student A' },
						hasparent: true,
						parentid: 1,
						timecreated: now,
						isdeleted: false
					}
				]
			}),
			message_popup_get_popup_notifications: () => ({
				notifications: [
					{
						subject: 'Aufgabe bewertet',
						fullmessage: 'Deine Aufgabe wurde bewertet',
						smallmessage: '',
						contexturl: `${this.url}/mod/assign/view.php?id=44`,
						timecreated: now,
						read: false
					}
				],
				unreadcount: 1
			}),
			core_message_get_conversations: () => ({
				conversations: [
					{
						id: 300,
						name: '',
						unreadcount: 1,
						members: [{ id: 50, fullname: 'Kollegin D' }],
						messages: [{ id: 1, useridfrom: 50, text: '<p>Hallo</p>', timecreated: now }]
					}
				]
			}),
			core_message_get_conversation_messages: () => ({
				id: 300,
				members: [{ id: 50, fullname: 'Kollegin D' }],
				messages: [
					{ id: 2, useridfrom: 42, text: '<p>Hi!</p>', timecreated: now },
					{ id: 1, useridfrom: 50, text: '<p>Hallo</p>', timecreated: now - 60 }
				]
			})
		};
	}
}
