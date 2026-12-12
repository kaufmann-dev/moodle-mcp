import { z } from 'zod';
import { htmlToMarkdown } from '../documents.ts';
import { MoodleError } from '../moodle/errors.ts';
import type { Discussion, EnrolledCourse, Forum, ForumPost } from '../moodle/types.ts';
import {
	defineTool,
	excerpt,
	fileLine,
	fileOut,
	id,
	json,
	loadEach,
	longText,
	offsetInput,
	optionalCourse,
	selectCourses,
	type Context
} from './shared.ts';

/** Moodle puts pinned and starred discussions first, so a few more are fetched before sorting. */
const PINNED_MARGIN = 20;
const NEWEST_REPLY_FIRST = 1;

const discussionUrl = (context: Context, discussion: number) =>
	`${context.moodle.url}/mod/forum/discuss.php?d=${discussion}`;

/** The latest discussions of several forums, newest activity first. */
export async function latestDiscussions(
	context: Context,
	forums: Forum[],
	courseName: (id: number) => string | undefined,
	offset: number,
	limit: number
) {
	const { moodle, clock } = context;
	const { results, failed } = await loadEach(
		forums.filter((forum) => forum.numdiscussions !== 0),
		(forum) => forum.name,
		async (forum) => {
			const { discussions } = await moodle.call<{ discussions: Discussion[] }>(
				'mod_forum_get_forum_discussions',
				{
					forumid: forum.id,
					sortorder: NEWEST_REPLY_FIRST,
					page: 0,
					perpage: offset + limit + PINNED_MARGIN
				}
			);
			return discussions.map((discussion) => ({ forum, discussion }));
		}
	);
	const all = results
		.flat()
		.toSorted((a, b) => b.discussion.timemodified - a.discussion.timemodified);
	const discussions = await Promise.all(
		all.slice(offset, offset + limit).map(async ({ forum, discussion }) => ({
			discussion_id: discussion.discussion,
			title: discussion.name,
			author: discussion.userfullname,
			course: courseName(forum.course),
			forum: forum.name,
			announcement: forum.type === 'news' || undefined,
			started: clock.moment(discussion.created),
			last_activity: clock.moment(discussion.timemodified),
			replies: discussion.numreplies,
			unread: discussion.numunread || undefined,
			pinned: discussion.pinned || undefined,
			preview: await excerpt(discussion.message),
			attachments: discussion.attachments?.length ? discussion.attachments.map(fileOut) : undefined,
			url: discussionUrl(context, discussion.discussion)
		}))
	);
	const next = offset + limit < all.length ? offset + limit : undefined;
	return { discussions, next_offset: next, failed };
}

export function forumsOf({ moodle }: Context, courses: Pick<EnrolledCourse, 'id'>[]) {
	return moodle.call<Forum[]>('mod_forum_get_forums_by_courses', {
		courseids: courses.map((course) => course.id)
	});
}

export const listDiscussions = defineTool({
	name: 'list_discussions',
	title: 'List forum discussions',
	description:
		'Forum discussions with the latest activity first, across all current courses, one course or one ' +
		'forum. Teachers post news in announcement forums: only_announcements shows just those. The ' +
		'preview is only the start of the first post; read_discussion has the whole thread.',
	input: z.object({
		course_id: optionalCourse,
		forum_cmid: id('Only this forum: its cmid from get_course').optional(),
		only_announcements: z.boolean().default(false).describe('Only announcements by teachers'),
		limit: z.number().int().min(1).max(50).default(20),
		offset: offsetInput
	}),
	async run(context, { course_id, forum_cmid, only_announcements, limit, offset }) {
		const courses = await selectCourses(context, course_id);
		const all = courses.length ? await forumsOf(context, courses) : [];
		const forums = all.filter(
			(forum) =>
				(forum_cmid === undefined || forum.cmid === forum_cmid) &&
				(!only_announcements || forum.type === 'news')
		);
		if (forum_cmid !== undefined && !forums.length) {
			throw new MoodleError(
				`There is no such forum with cmid ${forum_cmid} in these courses.`,
				'Get the cmid from get_course, and pass course_id for a past course.'
			);
		}
		const names = new Map(courses.map((course) => [course.id, course.fullname]));
		const result = await latestDiscussions(
			context,
			forums,
			(course) => names.get(course),
			offset,
			limit
		);
		return json({ searched_forums: forums.length, ...result });
	}
});

export const readDiscussion = defineTool({
	name: 'read_discussion',
	title: 'Read forum discussion',
	description:
		'A whole forum thread with all replies and attachments, oldest post first. As when opening it in ' +
		'a browser, Moodle may then mark the posts as read.',
	input: z.object({
		discussion_id: id('discussion_id from list_discussions, or d= in a link to discuss.php'),
		offset: offsetInput
	}),
	async run(context, { discussion_id, offset }) {
		const { moodle, clock } = context;
		const { posts } = await moodle.call<{ posts: ForumPost[] }>('mod_forum_get_discussion_posts', {
			discussionid: discussion_id,
			sortby: 'created',
			sortdirection: 'ASC'
		});
		const authors = new Map(posts.map((post) => [post.id, post.author.fullname]));
		const parts = await Promise.all(
			posts.map(async (post) => {
				if (post.isdeleted) return `## Deleted post (post ${post.id})`;
				const replyTo = post.parentid && authors.get(post.parentid);
				const by = [
					post.author.fullname ?? 'Unknown author',
					clock.moment(post.timecreated),
					`post ${post.id}`,
					...(replyTo ? [`reply to ${replyTo}, post ${post.parentid}`] : [])
				];
				const files = post.attachments?.map(fileLine) ?? [];
				return [
					`## ${post.subject}`,
					by.filter(Boolean).join(', '),
					await htmlToMarkdown(post.message),
					...(files.length ? [`Attachments:\n${files.join('\n')}`] : [])
				].join('\n\n');
			})
		);
		const heading = `Posts: ${posts.length}, ${discussionUrl(context, discussion_id)}`;
		return longText(parts.join('\n\n'), offset, heading);
	}
});
