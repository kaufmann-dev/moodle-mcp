export interface Config {
	/** Moodle's address without a trailing slash; may include a path such as `/moodle`. */
	moodleUrl: string;
	/** This server's public origin; download links start with it. */
	origin: string;
	timeZone: string;
	port: number;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The token travels with every request, so plain http is only accepted for local testing. */
function address(name: string, value: string | undefined): URL {
	if (!value?.trim()) throw new Error(`${name} is not set`);
	let url: URL;
	try {
		url = new URL(value.trim());
	} catch {
		throw new Error(`${name} is not a valid URL`);
	}
	if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
		throw new Error(`${name} must start with https://`);
	}
	return url;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
	const moodle = address('MOODLE_URL', env.MOODLE_URL);
	const timeZone = env.TIMEZONE?.trim() || 'Europe/Vienna';
	try {
		new Intl.DateTimeFormat('en', { timeZone });
	} catch {
		throw new Error(`TIMEZONE "${timeZone}" is not a valid IANA time zone`);
	}
	const port = Number(env.PORT?.trim() || 3000);
	if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT is not valid');
	return {
		moodleUrl: moodle.origin + moodle.pathname.replace(/\/+$/, ''),
		origin: address('ORIGIN', env.ORIGIN).origin,
		timeZone,
		port
	};
}
