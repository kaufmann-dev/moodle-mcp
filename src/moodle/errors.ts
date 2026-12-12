import { launchUrl } from '../credential.ts';

/** A failure the model should explain to the user: what happened and what to do about it. */
export class MoodleError extends Error {
	readonly hint: string;
	/** Moodle's own error code, when it sent one. */
	readonly code: string | undefined;

	constructor(message: string, hint: string, code?: string) {
		super(message);
		this.name = 'MoodleError';
		this.hint = hint;
		this.code = code;
	}
}

/** A failure that may go away by itself; the client retries once. */
export class TemporaryError extends MoodleError {}

export function tokenRejected(moodleUrl: string): MoodleError {
	return new MoodleError(
		'Moodle rejected the token: it is wrong, expired or was reset.',
		'Guide the user through renewing it: (1) sign in to Moodle in a browser; (2) open ' +
			`${launchUrl(moodleUrl)} ; (3) right-click the link that launches the app, copy its address ` +
			'(moodlemobile://token=…); (4) replace the API key of this connector in the Claude settings ' +
			'with the copied link. They must not paste it into the chat. The "RSS" key on the Moodle page ' +
			'"Security keys" does not work here.',
		'invalidtoken'
	);
}

const NO_ACCESS = new Set([
	'requireloginerror',
	'nopermissions',
	'notingroup',
	'noviewdiscussionspermission',
	'errorcoursecontextnotvalid',
	'noreview',
	'noreviewattempt'
]);

/** Translates the `{ exception, errorcode, message }` body Moodle sends, often with HTTP 200. */
export function fromMoodle(
	body: { errorcode?: unknown; message?: unknown; error?: unknown },
	what: string,
	moodleUrl: string
): MoodleError {
	const code = String(body.errorcode ?? '');
	const message = String(body.message ?? body.error ?? '').slice(0, 300);
	if (code === 'invalidtoken' || (code === 'accessexception' && /token|expired/i.test(message))) {
		return tokenRejected(moodleUrl);
	}
	if (code === 'sitemaintenance') {
		return new MoodleError('Moodle is in maintenance mode.', 'Try again later.', code);
	}
	if (code === 'accessexception') {
		return new MoodleError(
			`This Moodle does not offer ${what} to its app.`,
			'The site has switched this feature off; the user can look it up on the website.',
			code
		);
	}
	if (NO_ACCESS.has(code)) {
		return new MoodleError(
			`Moodle refused access: ${message || code}`,
			'It may be hidden, not yet open, or in a course the user is not enrolled in.',
			code
		);
	}
	if (/^invalid.*(record|id|module)|notfound|cannotfind/i.test(code)) {
		return new MoodleError(
			`Moodle has no such item: ${message || code}`,
			'Get a current ID from the list tools; the item may have been deleted.',
			code
		);
	}
	return new MoodleError(
		`Moodle answered ${what} with an error: ${message || code || 'no details'}`,
		'Check the arguments; if they are right, try again later or open the page on the website.',
		code
	);
}
