import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { readToken } from '../src/credential.ts';
import { fileKind, htmlToMarkdown } from '../src/documents.ts';
import { safeName, zipPaths } from '../src/downloads.ts';
import { MoodleClient } from '../src/moodle/client.ts';
import { plainName } from '../src/moodle/names.ts';
import { assertReadFunction, READ_FUNCTIONS } from '../src/moodle/functions.ts';
import { Clock } from '../src/time.ts';
import { questionText } from '../src/tools/work.ts';
import { TOKEN } from './fake-moodle.ts';

test('the token is read from the copied link, a forced scheme, or as it is', () => {
	const link = (value: string, scheme = 'moodlemobile') =>
		`Bearer ${scheme}://token=${Buffer.from(value).toString('base64')}`;
	assert.equal(readToken(`Bearer ${TOKEN}`), TOKEN);
	assert.equal(readToken(link(`0cc175b9:::${TOKEN}:::privatesecret`)), TOKEN);
	assert.equal(readToken(link(`0cc175b9:::${TOKEN}`, 'com.example.app')), TOKEN);
	// Pasted together with the word Bearer.
	assert.equal(readToken(`Bearer Bearer ${TOKEN}`), TOKEN);
	for (const bad of [undefined, '', 'Bearer ', 'Basic abc', 'Bearer short', link('nonsense')]) {
		assert.equal(readToken(bad), null);
	}
});

test('configuration is checked at start', () => {
	const env = { MOODLE_URL: 'https://m.example/moodle/', ORIGIN: 'https://mcp.example/' };
	assert.deepEqual(loadConfig(env), {
		moodleUrl: 'https://m.example/moodle',
		origin: 'https://mcp.example',
		timeZone: 'Europe/Vienna',
		port: 3000
	});
	assert.throws(() => loadConfig({ ...env, MOODLE_URL: '' }), /MOODLE_URL is not set/);
	assert.throws(() => loadConfig({ ...env, MOODLE_URL: 'http://m.example' }), /https/);
	assert.throws(() => loadConfig({ ...env, TIMEZONE: 'Vienna' }), /time zone/);
});

test('only reading functions can be called', () => {
	for (const name of READ_FUNCTIONS) {
		assert.match(name, /_get_/);
		assertReadFunction(name);
	}
	for (const name of ['mod_assign_save_submission', 'core_user_get_users', 'constructor']) {
		assert.throws(() => assertReadFunction(name), /read-only list/);
	}
});

test('files are only fetched from the configured Moodle', () => {
	const client = new MoodleClient('https://m.example/moodle', TOKEN);
	const good = 'https://m.example/moodle/webservice/pluginfile.php/1/mod_x/content/a%20b.pdf';
	assert.equal(client.fileAddress(`${good}?forcedownload=1`), good);
	assert.equal(client.fileAddress(good.replace('/webservice', '')), good);
	for (const bad of [
		'https://evil.example/moodle/pluginfile.php/1/a.pdf',
		'https://m.example.evil.example/moodle/pluginfile.php/1/a.pdf',
		'https://m.example/pluginfile.php/1/a.pdf',
		'https://m.example/moodle/login/token.php',
		'https://m.example/moodle/pluginfile.php/../login/index.php',
		'http://m.example/moodle/pluginfile.php/1/a.pdf',
		'file:///etc/passwd',
		'nonsense'
	]) {
		assert.throws(() => client.fileAddress(bad), /not a file of this Moodle/, bad);
	}
});

test('times are local, with midnight deadlines explained', () => {
	const clock = new Clock('Europe/Vienna');
	const unix = (iso: string) => Date.parse(iso) / 1000;
	assert.equal(clock.moment(0), undefined);
	assert.equal(clock.deadline(null), undefined);
	assert.equal(clock.moment(unix('2026-07-01T12:00Z')), 'Wed 2026-07-01 14:00 +02:00');
	assert.equal(clock.deadline(unix('2026-12-14T22:59Z')), 'Mon 2026-12-14 23:59 +01:00');
	assert.equal(
		clock.deadline(unix('2026-12-13T23:00Z')),
		'Mon 2026-12-14 00:00 +01:00 (= end of Sun 2026-12-13)'
	);
	assert.equal(clock.parse('2026-12-14'), unix('2026-12-13T23:00Z'));
	assert.equal(clock.parse('2026-12-14', 'end'), unix('2026-12-14T22:59:59Z'));
	// 23 hours long: the clocks go forward.
	assert.equal(clock.parse('2026-03-29', 'end'), unix('2026-03-29T21:59:59Z'));
	assert.equal(clock.parse('2026-07-01T08:00'), unix('2026-07-01T06:00Z'));
	assert.equal(clock.parse('2026-07-01T08:00Z'), unix('2026-07-01T08:00Z'));
	for (const bad of ['2026-02-31', '14.12.2026', 'tomorrow', '2026-12-14T25:00']) {
		assert.equal(clock.parse(bad), null, bad);
	}
});

test('file types are recognised by extension, then by type', () => {
	assert.equal(fileKind('a.PDF', 'application/octet-stream'), 'pdf');
	assert.equal(fileKind('slides', 'application/pdf; charset=binary'), 'pdf');
	assert.equal(fileKind('code.py', 'application/octet-stream'), 'plain');
	assert.equal(fileKind('photo.jpeg', ''), 'image');
	assert.equal(fileKind('video.mp4', 'video/mp4'), null);
	assert.equal(fileKind('archive.zip', 'application/zip'), null);
});

test('HTML becomes readable Markdown', async () => {
	assert.equal(await htmlToMarkdown('A &amp; B'), 'A & B');
	assert.equal(await htmlToMarkdown('<p></p>'), '');
	assert.equal(await htmlToMarkdown(null), '');
	assert.equal(await htmlToMarkdown('<h3>Ziel</h3><p>\\(x^2\\)</p>'), '### Ziel\n\n\\(x^2\\)');
	assert.match(
		await htmlToMarkdown('<iframe src="https://video.example/1"></iframe>'),
		/\(https:\/\/video\.example\/1\)/
	);
	const answers = await questionText(
		'<p>Q</p><input type="checkbox" checked="checked"><label>yes</label>' +
			'<input type="checkbox"><label>no</label><input type="text" value="42">' +
			'<select><option value="1">a</option><option selected="selected">b</option></select>' +
			'<input type="hidden" value="secret"><i class="icon" title="Richtig"></i>'
	);
	assert.match(answers, /- ☒ yes\n- ☐ no 【42】\s+【b】 \(Richtig\)/);
	assert.doesNotMatch(answers, /secret/);
});

test('layout markup disappears and names are decoded', async () => {
	assert.equal(
		await htmlToMarkdown(
			'<h3></h3><div style="text-align: center"><p style="text-align: center">Hallo <u>du</u></p></div>' +
				'<p><br></p><p>Ende</p>'
		),
		'Hallo du\n\nEnde'
	);
	const parsed = JSON.parse('{"name":"R&amp;D &#39;26 ","intro":"<p>a &lt; b</p>"}', plainName);
	assert.deepEqual(parsed, { name: "R&D '26", intro: '<p>a &lt; b</p>' });
});

test('names in a ZIP are safe and unique', () => {
	assert.equal(safeName('Woche 1: "Intro" <a/b>?.pdf'), 'Woche 1 Intro a b .pdf');
	assert.equal(safeName('..'), '_');
	assert.equal(safeName('CON.txt'), '_CON.txt');
	assert.equal(safeName('Übung\u0000 '), 'Übung');
	assert.match(safeName(`${'x'.repeat(200)}.pdf`), /^x{66}\.pdf$/);
	const url = '';
	assert.deepEqual(
		zipPaths([
			{ path: ['K', '..', 'a.pdf'], url },
			{ path: ['K', '..', 'A.pdf'], url },
			{ path: ['K.1', 'a'], url },
			{ path: ['K.1', 'a'], url }
		]),
		['K/_/a.pdf', 'K/_/A (2).pdf', 'K.1/a', 'K.1/a (2)']
	);
});
