import { z } from 'zod';
import { MoodleError } from '../moodle/errors.ts';
import type { ActionEvent, CalendarEvent } from '../moodle/types.ts';
import { defineTool, excerpt, json, optionalCourse, selectCourses } from './shared.ts';

const DAY = 86_400;
const PAGE = 50;
const MAX_PAGES = 6;
const DEADLINES = new Set(['due', 'close', 'closeattempt', 'gradingdue', 'expectcompletionon']);

export const getCalendar = defineTool({
	name: 'get_calendar',
	title: 'Get calendar and deadlines',
	description:
		'What is coming up: deadlines, quiz dates, classes and personal events across courses, oldest ' +
		'first. Entries with an action still need something from the user; overdue ones from the 14 ' +
		'days before are included when no from is given. Teachers may announce dates only in forums ' +
		'or on the course page, so check those before saying that there is nothing.',
	input: z.object({
		from: z.string().optional().describe('First local day, such as 2026-12-14. Default: now.'),
		to: z.string().optional().describe('Last local day, included. Default: 30 days after from.'),
		course_id: optionalCourse
	}),
	async run(context, { from, to, course_id }) {
		const { moodle, clock } = context;
		const now = clock.now();
		const start = from ? clock.parse(from) : now;
		if (start === null) throw new MoodleError('from is not a valid date.', 'Use 2026-12-14.');
		const end = to ? clock.parse(to, 'end') : start + 30 * DAY;
		if (end === null) throw new MoodleError('to is not a valid date.', 'Use 2026-12-14.');
		if (end <= start || end - start > 400 * DAY) {
			throw new MoodleError('The period is not valid.', 'to must follow from within 400 days.');
		}
		const courses = await selectCourses(context, course_id);
		const names = new Map(courses.map((course) => [course.id, course.fullname]));
		const ids = [...names.keys()];

		const loadActions = async () => {
			const events: ActionEvent[] = [];
			let complete = false;
			for (let page = 0; page < MAX_PAGES && !complete; page++) {
				const batch = await moodle.call<{ events: ActionEvent[] }>(
					'core_calendar_get_action_events_by_timesort',
					{
						timesortfrom: from ? start : start - 14 * DAY,
						timesortto: end,
						aftereventid: events.at(-1)?.id ?? 0,
						limitnum: PAGE
					}
				);
				events.push(...batch.events);
				complete = batch.events.length < PAGE;
			}
			return { events, complete };
		};
		const loadCalendar = async () => {
			const { groups } = await moodle.groups();
			const inCourse = (group: { courseid?: number }) =>
				course_id === undefined || group.courseid === course_id;
			return moodle.call<{ events: CalendarEvent[] }>('core_calendar_get_calendar_events', {
				events: { courseids: ids, groupids: groups.filter(inCourse).map((group) => group.id) },
				options: {
					userevents: course_id === undefined,
					siteevents: course_id === undefined,
					timestart: start,
					timeend: end
				}
			});
		};
		const [actions, calendar] = await Promise.all([loadActions(), loadCalendar()]);

		const entries = new Map<number, { time: number; entry: object }>();
		for (const event of calendar.events) {
			const when = DEADLINES.has(event.eventtype) ? 'deadline' : 'moment';
			entries.set(event.id, {
				time: event.timestart,
				entry: {
					when: clock[when](event.timestart),
					until: event.timeduration
						? clock.moment(event.timestart + event.timeduration)
						: undefined,
					title: event.name,
					course: names.get(event.courseid),
					kind: event.modulename ? `${event.modulename}: ${event.eventtype}` : event.eventtype,
					location: event.location,
					details: event.modulename ? undefined : await excerpt(event.description)
				}
			});
		}
		for (const event of actions.events) {
			if (course_id !== undefined && event.course?.id !== course_id) continue;
			entries.set(event.id, {
				time: event.timesort,
				entry: {
					when: clock.deadline(event.timesort),
					title: event.name,
					course: event.course?.fullname,
					kind: `${event.modulename ?? 'event'}: ${event.eventtype}`,
					action: event.action?.name,
					possible_now: event.action?.actionable,
					overdue: event.timesort < now || undefined,
					url: event.url
				}
			});
		}
		return json({
			now: clock.moment(now),
			from: clock.moment(start),
			to: clock.moment(end),
			events: [...entries.values()].toSorted((a, b) => a.time - b.time).map(({ entry }) => entry),
			incomplete: actions.complete ? undefined : 'Too many events: ask for a shorter period.'
		});
	}
});
