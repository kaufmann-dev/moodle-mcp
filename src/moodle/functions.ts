/**
 * The only Moodle functions this server can call. Moodle declares every one as `type => read`, and
 * all belong to the service of the official app. Never add functions that change something
 * (`view_*`, `mark_*`, `save_*`, `submit_*`, `add_*`, `update_*`, `delete_*`, `send_*`, …).
 *
 * Two of them can still leave a trace, as in the official app: `mod_assign_get_submission_status`
 * may create an empty record with the status "new" (shown as "No submission", as without one), and
 * `mod_forum_get_discussion_posts` may mark posts as read.
 */
export const READ_FUNCTIONS = [
	'core_webservice_get_site_info',
	'core_enrol_get_users_courses',
	'core_course_get_contents',
	'core_course_get_course_module',
	'core_course_get_updates_since',
	'core_group_get_course_user_groups',
	'core_calendar_get_action_events_by_timesort',
	'core_calendar_get_calendar_events',
	'core_message_get_conversations',
	'core_message_get_conversation_messages',
	'message_popup_get_popup_notifications',
	'gradereport_overview_get_course_grades',
	'gradereport_user_get_grade_items',
	'mod_assign_get_assignments',
	'mod_assign_get_submission_status',
	'mod_forum_get_forums_by_courses',
	'mod_forum_get_forum_discussions',
	'mod_forum_get_discussion_posts',
	'mod_glossary_get_entries_by_letter',
	'mod_lesson_get_pages',
	'mod_page_get_pages_by_courses',
	'mod_quiz_get_quizzes_by_courses',
	'mod_quiz_get_user_quiz_attempts',
	'mod_quiz_get_user_attempts',
	'mod_quiz_get_user_best_grade',
	'mod_quiz_get_attempt_review',
	'mod_wiki_get_subwiki_pages'
] as const;

export type ReadFunction = (typeof READ_FUNCTIONS)[number];

const allowed: ReadonlySet<string> = new Set(READ_FUNCTIONS);

export function assertReadFunction(name: string): asserts name is ReadFunction {
	if (!allowed.has(name)) throw new Error(`Moodle function ${name} is not on the read-only list`);
}
