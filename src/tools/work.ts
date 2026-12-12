import { z } from 'zod';
import { htmlToMarkdown } from '../documents.ts';
import { MoodleError } from '../moodle/errors.ts';
import type {
	Assignment,
	AttemptReview,
	GradeItem,
	MoodleFile,
	Quiz,
	QuizAttempt,
	SubmissionPlugin,
	SubmissionStatus
} from '../moodle/types.ts';
import {
	courseId,
	courseUrl,
	defineTool,
	fileLine,
	id,
	json,
	loadEach,
	longText,
	moduleUrl,
	offsetInput,
	optionalCourse,
	selectCourses,
	type Context
} from './shared.ts';

export const pluginFiles = (plugins: SubmissionPlugin[] = []): MoodleFile[] =>
	plugins.flatMap((plugin) => (plugin.fileareas ?? []).flatMap((area) => area.files ?? []));

export async function pluginTexts(plugins: SubmissionPlugin[] = []): Promise<string[]> {
	const fields = plugins.flatMap((plugin) => plugin.editorfields ?? []);
	return (await Promise.all(fields.map((field) => htmlToMarkdown(field.text)))).filter(Boolean);
}

export async function assignmentsOf(
	{ moodle }: Context,
	courseIds: number[]
): Promise<Assignment[]> {
	const { courses } = await moodle.call<{ courses: { assignments: Assignment[] }[] }>(
		'mod_assign_get_assignments',
		{ courseids: courseIds }
	);
	return courses.flatMap((course) => course.assignments);
}

/** Dates, submission and grade of an assignment for the user. */
export async function assignmentState(context: Context, assignment: Assignment) {
	const { moodle, clock } = context;
	const status = await moodle.call<SubmissionStatus>('mod_assign_get_submission_status', {
		assignid: assignment.id
	});
	const { lastattempt, feedback } = status;
	const submission = lastattempt?.teamsubmission ?? lastattempt?.submission;
	const submitted = submission?.status === 'submitted';
	const now = clock.now();
	const extension = lastattempt?.extensionduedate || 0;
	const due = Math.max(assignment.duedate, extension);
	const closed =
		Boolean(lastattempt?.locked) ||
		(assignment.cutoffdate > 0 && Math.max(assignment.cutoffdate, extension) < now);
	const online = !assignment.nosubmissions;
	return {
		submission,
		feedback,
		open: !submitted && !lastattempt?.graded && (online ? !closed : due > now),
		summary: {
			status: !online
				? 'nothing to submit in Moodle'
				: submitted
					? 'submitted'
					: submission?.status === 'draft'
						? 'draft, not submitted yet'
						: 'not submitted',
			due: clock.deadline(due),
			extension_granted: extension > 0 || undefined,
			overdue: (online && !submitted && due > 0 && due < now) || undefined,
			opens:
				assignment.allowsubmissionsfromdate > now
					? clock.moment(assignment.allowsubmissionsfromdate)
					: undefined,
			late_submission_until: clock.deadline(assignment.cutoffdate),
			closed: (online && !submitted && closed) || undefined,
			time_limit_minutes: assignment.timelimit ? Math.round(assignment.timelimit / 60) : undefined,
			team: Boolean(assignment.teamsubmission) || undefined,
			submitted_at: submitted ? clock.moment(submission.timemodified) : undefined,
			graded: lastattempt?.graded || undefined,
			grade: feedback ? await htmlToMarkdown(feedback.gradefordisplay) : undefined,
			graded_at: clock.moment(feedback?.gradeddate)
		},
		due
	};
}

export const listAssignments = defineTool({
	name: 'list_assignments',
	title: 'List assignments',
	description:
		'Assignments with due date, whether the user has submitted, and grade, by due date. only_open ' +
		'keeps those that can still be submitted. For the task itself, the own submission and the ' +
		'feedback, call open_activity with the cmid. Quizzes are in list_quizzes.',
	input: z.object({
		course_id: optionalCourse,
		only_open: z.boolean().default(false).describe('Only what the user can still submit')
	}),
	async run(context, { course_id, only_open }) {
		const courses = await selectCourses(context, course_id);
		const names = new Map(courses.map((course) => [course.id, course.fullname]));
		const assignments = courses.length ? await assignmentsOf(context, [...names.keys()]) : [];
		const { results, failed } = await loadEach(
			assignments,
			(assignment) => assignment.name,
			async (assignment) => ({ assignment, state: await assignmentState(context, assignment) })
		);
		const shown = only_open ? results.filter(({ state }) => state.open) : results;
		return json({
			now: context.clock.moment(context.clock.now()),
			assignments: shown
				.toSorted((a, b) => (a.state.due || Infinity) - (b.state.due || Infinity))
				.map(({ assignment, state }) => ({
					name: assignment.name,
					course: names.get(assignment.course),
					cmid: assignment.cmid,
					...state.summary,
					url: moduleUrl(context.moodle, 'assign', assignment.cmid)
				})),
			checked: assignments.length,
			failed
		});
	}
});

const ATTEMPT_STATES: Record<string, string> = {
	inprogress: 'in progress',
	overdue: 'time is up, not submitted',
	finished: 'finished',
	abandoned: 'never submitted'
};

export async function quizzesOf({ moodle }: Context, courseIds: number[]): Promise<Quiz[]> {
	const { quizzes } = await moodle.call<{ quizzes: Quiz[] }>('mod_quiz_get_quizzes_by_courses', {
		courseids: courseIds
	});
	return quizzes;
}

/** Times, own attempts and best grade of a quiz. */
export async function quizState({ moodle, clock }: Context, quiz: Quiz) {
	const now = clock.now();
	const { functions } = await moodle.site();
	// Moodle 5 renamed this function; older versions only have the second one.
	const current = functions.some(({ name }) => name === 'mod_quiz_get_user_quiz_attempts');
	const [{ attempts }, best] = await Promise.all([
		moodle.call<{ attempts: QuizAttempt[] }>(
			current ? 'mod_quiz_get_user_quiz_attempts' : 'mod_quiz_get_user_attempts',
			{ quizid: quiz.id, status: 'all' }
		),
		moodle.call<{ hasgrade: boolean; grade?: number; gradetopass?: number }>(
			'mod_quiz_get_user_best_grade',
			{ quizid: quiz.id }
		)
	]);
	const { timeopen = 0, timeclose = 0 } = quiz;
	return {
		status: timeopen > now ? 'not open yet' : timeclose && timeclose < now ? 'closed' : 'open',
		opens: clock.moment(timeopen),
		closes: clock.deadline(timeclose),
		time_limit_minutes: quiz.timelimit ? Math.round(quiz.timelimit / 60) : undefined,
		attempts_allowed: quiz.attempts || 'unlimited',
		best_grade: best.hasgrade ? best.grade : undefined,
		max_grade: quiz.grade,
		grade_to_pass: best.gradetopass || undefined,
		attempts: attempts.map((attempt) => ({
			attempt_id: attempt.id,
			number: attempt.attempt,
			state: ATTEMPT_STATES[attempt.state] ?? attempt.state,
			started: clock.moment(attempt.timestart),
			finished: clock.moment(attempt.timefinish)
		}))
	};
}

export const listQuizzes = defineTool({
	name: 'list_quizzes',
	title: 'List quizzes',
	description:
		'Quizzes with opening times, time limit, the own attempts and the best grade. Pass an ' +
		'attempt_id to get_quiz_attempt to go through the questions and feedback. Quizzes can only be ' +
		'taken on the website.',
	input: z.object({ course_id: optionalCourse }),
	async run(context, { course_id }) {
		const courses = await selectCourses(context, course_id);
		const names = new Map(courses.map((course) => [course.id, course.fullname]));
		const quizzes = courses.length ? await quizzesOf(context, [...names.keys()]) : [];
		const { results, failed } = await loadEach(
			quizzes.toSorted((a, b) => (a.timeclose || Infinity) - (b.timeclose || Infinity)),
			(quiz) => quiz.name,
			async (quiz) => ({
				name: quiz.name,
				course: names.get(quiz.course),
				cmid: quiz.coursemodule,
				...(await quizState(context, quiz)),
				url: moduleUrl(context.moodle, 'quiz', quiz.coursemodule)
			})
		);
		return json({ now: context.clock.moment(context.clock.now()), quizzes: results, failed });
	}
});

const attribute = (tag: string, name: string) =>
	tag.match(new RegExp(`\\s${name}=(["'])(.*?)\\1`, 'is'))?.[2] ?? '';

/** Form fields and icons carry the answers and their marking, so they are written out as text. */
export function questionHtml(html: string): string {
	return (
		html
			// The box next to the question repeats its number, state and marks.
			.replace(/^[\s\S]*?(?=<div class="content">)/, '')
			.replace(/<div class="questionflag[^>]*>[\s\S]*?<\/div>/gi, '')
			.replace(/<select\b[^>]*>([\s\S]*?)<\/select>/gi, (_, options: string) => {
				const selected = options.match(/<option\b[^>]*\sselected\b[^>]*>([\s\S]*?)<\/option>/i);
				return ` 【${selected?.[1] ?? ''}】 `;
			})
			.replace(/<input\b[^>]*>/gi, (tag) => {
				const type = attribute(tag, 'type').toLowerCase() || 'text';
				if (type === 'radio' || type === 'checkbox')
					return /\schecked\b/i.test(tag) ? ' ☒ ' : ' ☐ ';
				if (type === 'text' || type === 'number') return ` 【${attribute(tag, 'value')}】 `;
				return '';
			})
			.replace(/<i\b[^>]*>(?=\s*<\/i>)/gi, (tag) => {
				const label = attribute(tag, 'title') || attribute(tag, 'aria-label');
				return label ? `⟨${label}⟩${tag}` : tag;
			})
	);
}

/** A question with each option, its text and its marking on one line. */
export async function questionText(html: string): Promise<string> {
	return (await htmlToMarkdown(questionHtml(html)))
		.replace(
			/\s*([☐☒])\s*(?:(\w{1,4}\.)\s+)?/g,
			(_, box: string, number?: string) => `\n- ${box} ${number ? `${number} ` : ''}`
		)
		.replace(/\s*⟨([^⟩]*)⟩/g, ' ($1)');
}

export const getQuizAttempt = defineTool({
	name: 'get_quiz_attempt',
	title: 'Review quiz attempt',
	description:
		'A finished quiz attempt with questions, the own answers, marks and feedback, as far as the ' +
		'teacher has released them. ☒ marks chosen options and 【】 holds typed or selected answers. ' +
		'Pictures in questions are not included; the link shows them.',
	input: z.object({ attempt_id: id('attempt_id from list_quizzes'), offset: offsetInput }),
	async run({ moodle, clock }, { attempt_id, offset }) {
		const review = await moodle.call<AttemptReview>('mod_quiz_get_attempt_review', {
			attemptid: attempt_id
		});
		const facts = await Promise.all(
			review.additionaldata.map(
				async ({ title, content }) => `${title}: ${await htmlToMarkdown(content)}`
			)
		);
		const questions = await Promise.all(
			review.questions.map(async (question) => {
				const marks = question.mark
					? `${question.mark}${question.maxmark == null ? '' : ` of ${question.maxmark}`} marks`
					: '';
				const state = [question.status, marks].filter(Boolean).join(', ');
				return [
					`## Question ${question.questionnumber ?? question.slot}${state ? ` (${state})` : ''}`,
					await questionText(question.html)
				].join('\n\n');
			})
		);
		const heading = [
			`# Attempt ${review.attempt.attempt}`,
			[
				review.grade ? `Grade: ${review.grade}` : '',
				`Finished: ${clock.moment(review.attempt.timefinish) ?? 'no'}`,
				...facts,
				`${moodle.url}/mod/quiz/review.php?attempt=${attempt_id}`
			]
				.filter(Boolean)
				.join('\n')
		].join('\n\n');
		return longText(questions.join('\n\n'), offset, heading);
	}
});

const TOTALS: Record<string, string> = { course: 'Course total', category: 'Category total' };

export const getGrades = defineTool({
	name: 'get_grades',
	title: 'Get grades',
	description:
		'The total grade of every course, or with course_id all graded items of one course with weight, ' +
		'range and feedback. A missing grade means that none has been entered or released.',
	input: z.object({ course_id: courseId.optional() }),
	async run(context, { course_id }) {
		const { moodle, clock } = context;
		const { userid } = await moodle.site();
		if (course_id === undefined) {
			const [{ grades }, courses] = await Promise.all([
				moodle.call<{ grades: { courseid: number; grade: string }[] }>(
					'gradereport_overview_get_course_grades',
					{ userid }
				),
				moodle.courses()
			]);
			const names = new Map(courses.map((course) => [course.id, course.fullname]));
			return json({
				courses: grades.map(({ courseid, grade }) => ({
					course_id: courseid,
					course: names.get(courseid),
					grade: /^\s*-?\s*$/.test(grade) ? 'none yet' : grade,
					url: `${moodle.url}/grade/report/user/index.php?id=${courseid}`
				}))
			});
		}
		const [course] = await selectCourses(context, course_id);
		const { usergrades } = await moodle.call<{ usergrades: { gradeitems: GradeItem[] }[] }>(
			'gradereport_user_get_grade_items',
			{ courseid: course_id, userid }
		);
		const items = usergrades[0]?.gradeitems;
		if (!items) {
			throw new MoodleError(
				'Moodle returned no grade report for this course.',
				`The course may hide grades; see ${courseUrl(moodle, course_id)}`
			);
		}
		const dash = (value: string | undefined) => (value === '-' ? undefined : value);
		return json({
			course: course!.fullname,
			items: await Promise.all(
				items.map(async (item) => ({
					name: item.itemname || TOTALS[item.itemtype],
					type: item.itemmodule ?? item.itemtype,
					cmid: item.cmid,
					grade: dash(item.gradeformatted) ?? 'none yet',
					range: item.rangeformatted,
					percentage: dash(item.percentageformatted),
					weight: dash(item.weightformatted),
					graded_at: clock.moment(item.gradedategraded),
					feedback: await htmlToMarkdown(item.feedback)
				}))
			),
			url: `${moodle.url}/grade/report/user/index.php?id=${course_id}`
		});
	}
});

/** An assignment in full: task, files, own submission and feedback. */
export async function describeAssignment(
	context: Context,
	assignment: Assignment
): Promise<string> {
	const { summary, submission, feedback } = await assignmentState(context, assignment);
	const files = (title: string, list: MoodleFile[] = []) =>
		list.length ? [`${title}:\n${list.map(fileLine).join('\n')}`] : [];
	const ownTexts = await pluginTexts(submission?.plugins);
	const feedbackTexts = await pluginTexts(feedback?.plugins);
	const own = [...ownTexts, ...files('Files', pluginFiles(submission?.plugins))];
	const comments = [...feedbackTexts, ...files('Files', pluginFiles(feedback?.plugins))];
	return [
		Object.entries(summary)
			.filter(([, value]) => value !== undefined && value !== '')
			.map(([key, value]) => `- ${key.replaceAll('_', ' ')}: ${value === true ? 'yes' : value}`)
			.join('\n'),
		'## Task',
		(await htmlToMarkdown(assignment.intro)) || 'No description.',
		await htmlToMarkdown(assignment.activity),
		...files('Attachments', [
			...(assignment.introattachments ?? []),
			...(assignment.activityattachments ?? [])
		]),
		...(own.length ? ['## Own submission', ...own] : []),
		...(comments.length ? ['## Feedback', ...comments] : [])
	]
		.filter(Boolean)
		.join('\n\n');
}
