/** Fields Moodle fills with plain text but still encodes for HTML, such as `R&amp;D`. */
const PLAIN = new Set([
	'activityname',
	'concept',
	'fullname',
	'grade',
	'gradeformatted',
	'itemname',
	'label',
	'location',
	'name',
	'percentageformatted',
	'rangeformatted',
	'shortname',
	'subject',
	'title',
	'userfullname',
	'weightformatted'
]);

const ENTITIES: Record<string, string> = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
	nbsp: ' ',
	ndash: '–',
	mdash: '—',
	hellip: '…'
};

/** A `JSON.parse` reviver that decodes these fields, so that names read and compare as shown. */
export function plainName(key: string, value: unknown): unknown {
	if (typeof value !== 'string' || !PLAIN.has(key)) return value;
	return value
		.replace(/&(?:#(\d{1,6})|([a-z]+));/gi, (entity, code: string, name: string) =>
			code ? String.fromCodePoint(Number(code)) : (ENTITIES[name] ?? entity)
		)
		.trim();
}
