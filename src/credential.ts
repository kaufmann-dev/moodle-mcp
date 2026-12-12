/** The address that shows the user's Moodle app token after a normal browser sign-in. */
export function launchUrl(moodleUrl: string): string {
	return `${moodleUrl}/admin/tool/mobile/launch.php?service=moodle_mobile_app&passport=1&urlscheme=moodlemobile&confirmed=1`;
}

const TOKEN = /^[a-z0-9]{16,128}$/i;
const LAUNCH_LINK = /^[a-z][a-z0-9+.-]*:\/\/token=(.+)$/i;

/**
 * Reads the Moodle token from an `Authorization` header. The value is the token itself or the link
 * Moodle shows after signing in, `moodlemobile://token=BASE64`, which decodes to
 * `signature:::token[:::privatetoken]`. The private token, which could open a browser session, is
 * dropped. Returns null for anything else.
 */
export function readToken(authorization: string | undefined): string | null {
	const value = authorization?.match(/^(?:Bearer\s+)+(\S+)\s*$/i)?.[1];
	if (!value) return null;
	const encoded = value.match(LAUNCH_LINK)?.[1];
	if (!encoded) return TOKEN.test(value) ? value : null;
	let decoded: string;
	try {
		decoded = Buffer.from(decodeURIComponent(encoded), 'base64').toString('utf8');
	} catch {
		return null;
	}
	const token = decoded.split(':::')[1];
	return token && TOKEN.test(token) ? token : null;
}
