import { z } from 'zod';
import { htmlToMarkdown } from '../documents.ts';
import type { Conversation, Message, Notification } from '../moodle/types.ts';
import { defineTool, excerpt, id, json, offsetInput } from './shared.ts';

const limitInput = z.number().int().min(1).max(50).default(20);

export const getNotifications = defineTool({
	name: 'get_notifications',
	title: 'Get notifications',
	description:
		'The notifications behind the bell in Moodle, newest first: grades, feedback, forum posts, ' +
		'reminders. They stay unread. Long ones are shortened; the link leads to the item.',
	input: z.object({ limit: limitInput, offset: offsetInput }),
	async run({ moodle, clock }, { limit, offset }) {
		const { notifications, unreadcount } = await moodle.call<{
			notifications: Notification[];
			unreadcount: number;
		}>('message_popup_get_popup_notifications', { useridto: 0, newestfirst: true, limit, offset });
		return json({
			unread_total: unreadcount,
			notifications: await Promise.all(
				notifications.map(async (item) => ({
					when: clock.moment(item.timecreated),
					subject: item.subject,
					text: await excerpt(item.smallmessage || item.fullmessage, 500),
					unread: !item.read || undefined,
					url: item.contexturl
				}))
			),
			next_offset: notifications.length === limit ? offset + limit : undefined
		});
	}
});

export const getMessages = defineTool({
	name: 'get_messages',
	title: 'Get messages',
	description:
		'Private messages in Moodle. Without conversation_id: the conversations, latest first, each with ' +
		'its last message. With conversation_id: its messages, newest first. Messages stay unread. ' +
		'Announcements by teachers are usually in list_discussions instead.',
	input: z.object({
		conversation_id: id('conversation_id from a call without it').optional(),
		limit: limitInput,
		offset: offsetInput
	}),
	async run({ moodle, clock }, { conversation_id, limit, offset }) {
		const { userid } = await moodle.site();
		const render = (messages: Message[], members: Conversation['members']) => {
			const names = new Map(members.map((member) => [member.id, member.fullname]));
			return Promise.all(
				messages.map(async (message) => ({
					from: message.useridfrom === userid ? 'the user' : names.get(message.useridfrom),
					when: clock.moment(message.timecreated),
					text: await htmlToMarkdown(message.text)
				}))
			);
		};
		const next = (count: number) => (count === limit ? offset + limit : undefined);
		if (conversation_id !== undefined) {
			const { members, messages } = await moodle.call<Pick<Conversation, 'members' | 'messages'>>(
				'core_message_get_conversation_messages',
				{
					currentuserid: userid,
					convid: conversation_id,
					limitfrom: offset,
					limitnum: limit,
					newest: true
				}
			);
			return json({
				messages: await render(messages, members),
				next_offset: next(messages.length)
			});
		}
		const { conversations } = await moodle.call<{ conversations: Conversation[] }>(
			'core_message_get_conversations',
			{ userid, limitfrom: offset, limitnum: limit }
		);
		return json({
			conversations: await Promise.all(
				conversations.map(async (conversation) => ({
					conversation_id: conversation.id,
					with:
						(conversation.type === 3 && 'the user (personal notes)') ||
						conversation.name ||
						conversation.members
							.filter((member) => member.id !== userid)
							.map((member) => member.fullname)
							.join(', '),
					unread: conversation.unreadcount || undefined,
					last_message: (await render(conversation.messages.slice(0, 1), conversation.members))[0]
				}))
			),
			next_offset: next(conversations.length)
		});
	}
});
