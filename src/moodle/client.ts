import { createHash } from 'node:crypto';
import { TtlCache } from '../cache.ts';
import { assertReadFunction, type ReadFunction } from './functions.ts';
import { plainName } from './names.ts';
import { fromMoodle, MoodleError, TemporaryError, tokenRejected } from './errors.ts';
import type { Assignment, CourseSection, EnrolledCourse, MoodleFile, SiteInfo } from './types.ts';

const TIMEOUT_MS = 20_000;
const MAX_PARALLEL = 6;
const LIST_TTL_MS = 5 * 60_000;
const DOCUMENT_TTL_MS = 10 * 60_000;

type Param = string | number | boolean | undefined | Param[] | { [key: string]: Param };
export type Params = Record<string, Param>;

const lists = new TtlCache(300);
const documents = new TtlCache(20);

/** Flattens nested parameters into Moodle's `courseids[0]=1` form. */
function encode(params: Params): URLSearchParams {
	const body = new URLSearchParams();
	const add = (name: string, value: Param) => {
		if (value === undefined) return;
		if (typeof value === 'object') {
			for (const [key, item] of Object.entries(value)) add(name ? `${name}[${key}]` : key, item);
		} else {
			body.append(name, typeof value === 'boolean' ? String(Number(value)) : String(value));
		}
	};
	add('', params);
	return body;
}

const unreachable = (detail: string) =>
	new TemporaryError(`Moodle is not reachable (${detail}).`, 'Try again in a few minutes.');

/**
 * The only place that talks to Moodle: reading functions and files, for one user's token. The token
 * is always sent in the request body, so it stays out of URLs and access logs.
 */
export class MoodleClient {
	readonly url: string;
	readonly #token: string;
	readonly #user: string;
	#running = 0;
	readonly #waiting: (() => void)[] = [];

	constructor(moodleUrl: string, token: string) {
		this.url = moodleUrl;
		this.#token = token;
		this.#user = createHash('sha256').update(`${moodleUrl}\n${token}`).digest('base64url');
	}

	async call<T>(name: ReadFunction, params: Params = {}): Promise<T> {
		assertReadFunction(name);
		const body = encode(params);
		body.set('wstoken', this.#token);
		body.set('wsfunction', name);
		body.set('moodlewsrestformat', 'json');
		body.set('moodlewssettingfilter', 'true');
		body.set('moodlewssettingfileurl', 'true');
		const response = await this.#post(`${this.url}/webservice/rest/server.php`, body);
		const text = await response.text().catch(() => {
			throw unreachable('the answer broke off');
		});
		let result: unknown;
		try {
			result = JSON.parse(text, plainName);
		} catch {
			throw unreachable('it did not answer with data; the site may be down for maintenance');
		}
		if (result && typeof result === 'object' && 'exception' in result) {
			throw fromMoodle(result as Record<string, unknown>, name, this.url);
		}
		if (result === null) throw unreachable(`${name} returned nothing`);
		return result as T;
	}

	/** Opens a file of this Moodle. `signal` stops the transfer, also after this has returned. */
	async openFile(fileUrl: string, signal?: AbortSignal): Promise<Response> {
		const url = this.fileAddress(fileUrl);
		const body = new URLSearchParams({ token: this.#token });
		// Uncompressed, so the length Moodle announces is the length of the file.
		const response = await this.#post(url, body, signal, { 'accept-encoding': 'identity' });
		const type = response.headers.get('content-type') ?? '';
		if (!type.startsWith('application/json')) return response;
		// Moodle reports a refused token or file as JSON with HTTP 200.
		const text = await response.text();
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			parsed = null;
		}
		if (parsed && typeof parsed === 'object' && 'errorcode' in parsed) {
			throw fromMoodle(parsed as Record<string, unknown>, 'this file', this.url);
		}
		return new Response(text, { headers: { 'content-type': type } });
	}

	/**
	 * The address a file is fetched from. Only files of the configured Moodle are accepted, so the
	 * token never goes anywhere else.
	 */
	fileAddress(fileUrl: string): string {
		const path = this.isFile(fileUrl) && new URL(fileUrl).pathname.slice(this.#root.length);
		if (!path) {
			throw new MoodleError(
				'This is not a file of this Moodle.',
				'Pass a file_url exactly as another tool returned it. Open external links in a browser.'
			);
		}
		return `${this.url}/webservice${path.replace(/^\/webservice/, '')}`;
	}

	isFile(fileUrl: string | undefined): fileUrl is string {
		if (!fileUrl || !URL.canParse(fileUrl)) return false;
		const url = new URL(fileUrl);
		return (
			url.origin === new URL(this.url).origin &&
			url.pathname.startsWith(`${this.#root}/`) &&
			/^(\/webservice)?\/pluginfile\.php\/./.test(url.pathname.slice(this.#root.length)) &&
			!/%2f|%5c|%00/i.test(url.pathname)
		);
	}

	get #root(): string {
		return new URL(this.url).pathname.replace(/\/$/, '');
	}

	site(): Promise<SiteInfo> {
		return this.#cached('site', () => this.call<SiteInfo>('core_webservice_get_site_info'));
	}

	courses(): Promise<EnrolledCourse[]> {
		return this.#cached('courses', async () =>
			this.call<EnrolledCourse[]>('core_enrol_get_users_courses', {
				userid: (await this.site()).userid,
				returnusercount: false
			})
		);
	}

	contents(courseId: number): Promise<CourseSection[]> {
		return this.#cached(`contents:${courseId}`, () =>
			this.call<CourseSection[]>('core_course_get_contents', { courseid: courseId })
		);
	}

	/** Files attached to the assignments of a course, by cmid; `contents` leaves them out. */
	attachments(courseId: number): Promise<Map<number, MoodleFile[]>> {
		return this.#cached(`attachments:${courseId}`, async () => {
			const { courses } = await this.call<{ courses: { assignments: Assignment[] }[] }>(
				'mod_assign_get_assignments',
				{ courseids: [courseId] }
			);
			return new Map(
				courses
					.flatMap((course) => course.assignments)
					.map((item) => [
						item.cmid,
						[...(item.introattachments ?? []), ...(item.activityattachments ?? [])]
					])
			);
		});
	}

	/** The user's groups; their calendar events are only returned when asked for by ID. */
	groups(): Promise<{ groups: { id: number; courseid?: number }[] }> {
		return this.#cached('groups', () => this.call('core_group_get_course_user_groups'));
	}

	/** Remembers text extracted from a file, so reading on does not fetch and parse it again. */
	document<T>(key: string, load: () => Promise<T>): Promise<T> {
		return documents.get(`${this.#user}:${key}`, DOCUMENT_TTL_MS, load);
	}

	#cached<T>(key: string, load: () => Promise<T>): Promise<T> {
		return lists.get(`${this.#user}:${key}`, LIST_TTL_MS, load);
	}

	async #post(
		url: string,
		body: URLSearchParams,
		signal?: AbortSignal,
		headers: Record<string, string> = {}
	): Promise<Response> {
		if (this.#running >= MAX_PARALLEL) {
			await new Promise<void>((resolve) => this.#waiting.push(resolve));
		}
		this.#running++;
		try {
			return await this.#send(url, body, headers, signal).catch((error) => {
				if (signal?.aborted || !(error instanceof TemporaryError)) throw error;
				return new Promise((resolve) => setTimeout(resolve, 1000)).then(() =>
					this.#send(url, body, headers, signal)
				);
			});
		} finally {
			this.#running--;
			this.#waiting.shift()?.();
		}
	}

	async #send(
		url: string,
		body: URLSearchParams,
		headers: Record<string, string>,
		signal?: AbortSignal
	): Promise<Response> {
		// The timeout covers the wait for an answer, not the transfer of a large file.
		const controller = new AbortController();
		const abort = () => controller.abort();
		const timer = setTimeout(abort, TIMEOUT_MS);
		signal?.addEventListener('abort', abort);
		let response: Response;
		try {
			response = await fetch(url, {
				method: 'POST',
				body,
				headers,
				redirect: 'manual',
				signal: controller.signal
			});
		} catch {
			throw unreachable('no answer');
		} finally {
			clearTimeout(timer);
		}
		if (response.ok) return response;
		await response.body?.cancel();
		const { status } = response;
		if (status === 404) {
			throw new MoodleError(
				'Moodle has no file at this address.',
				'It may have been replaced; get its current file_url from get_course or open_activity.'
			);
		}
		if (status === 401) throw tokenRejected(this.url);
		if (status === 403) {
			throw new MoodleError('Moodle refused access.', 'It may be hidden or not open yet.');
		}
		if (status === 429 || status >= 500) throw unreachable(`HTTP ${status}`);
		throw new MoodleError(
			`Moodle answered with HTTP ${status}.`,
			'Open the page on the website instead.'
		);
	}
}
