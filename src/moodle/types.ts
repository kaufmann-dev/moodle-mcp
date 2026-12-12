/** The parts of Moodle's answers this server reads. Times are Unix seconds; 0 means "not set". */

export interface SiteInfo {
	sitename: string;
	fullname: string;
	userid: number;
	release?: string;
	functions: { name: string }[];
}

export interface EnrolledCourse {
	id: number;
	fullname: string;
	shortname: string;
	startdate?: number;
	enddate?: number;
	progress?: number | null;
	hidden?: boolean;
}

export interface MoodleFile {
	filename: string;
	filepath?: string;
	filesize?: number;
	fileurl?: string;
	timemodified?: number;
	mimetype?: string;
}

export interface ModuleContent extends MoodleFile {
	type: 'file' | 'url' | 'content';
	content?: string;
}

export interface CourseModule {
	id: number;
	name: string;
	modname: string;
	instance?: number;
	url?: string;
	description?: string;
	uservisible?: boolean;
	availabilityinfo?: string;
	completion?: number;
	completiondata?: { state: number };
	dates?: { label: string; timestamp: number }[];
	contents?: ModuleContent[];
}

export interface CourseSection {
	id: number;
	name: string;
	section?: number;
	summary: string;
	uservisible?: boolean;
	availabilityinfo?: string;
	/** `mod_subsection` for sections nested in another one, whose `itemid` is that activity. */
	component?: string | null;
	itemid?: number | null;
	modules: CourseModule[];
}

export interface ActionEvent {
	id: number;
	name: string;
	activityname?: string;
	description?: string;
	location?: string;
	modulename?: string;
	instance?: number;
	eventtype: string;
	timestart: number;
	timeduration: number;
	timesort: number;
	url?: string;
	course?: { id: number; fullname: string };
	action?: { name: string; url: string; actionable: boolean };
}

export interface CalendarEvent {
	id: number;
	name: string;
	description?: string | null;
	location?: string;
	courseid: number;
	modulename?: string | null;
	eventtype: string;
	timestart: number;
	timeduration: number;
}

export interface Assignment {
	id: number;
	cmid: number;
	course: number;
	name: string;
	nosubmissions: number;
	duedate: number;
	allowsubmissionsfromdate: number;
	cutoffdate: number;
	timelimit?: number;
	teamsubmission: number;
	intro?: string;
	introattachments?: MoodleFile[];
	activity?: string;
	activityattachments?: MoodleFile[];
}

export interface SubmissionPlugin {
	type: string;
	name: string;
	fileareas?: { area: string; files?: MoodleFile[] }[];
	editorfields?: { name: string; description: string; text: string }[];
}

export interface Submission {
	status: string;
	timemodified: number;
	plugins?: SubmissionPlugin[];
}

export interface SubmissionStatus {
	lastattempt?: {
		submission?: Submission;
		teamsubmission?: Submission;
		graded: boolean;
		locked: boolean;
		extensionduedate: number | null;
	};
	feedback?: {
		gradefordisplay: string;
		gradeddate: number;
		plugins?: SubmissionPlugin[];
	};
}

export interface Quiz {
	id: number;
	coursemodule: number;
	course: number;
	name: string;
	intro?: string;
	timeopen?: number;
	timeclose?: number;
	timelimit?: number;
	attempts?: number;
	grade?: number;
}

export interface QuizAttempt {
	id: number;
	quiz: number;
	attempt: number;
	state: string;
	timestart: number;
	timefinish: number;
}

export interface AttemptReview {
	grade: string | null;
	attempt: QuizAttempt;
	additionaldata: { id: string; title: string; content: string }[];
	questions: {
		slot: number;
		type: string;
		questionnumber?: string;
		html: string;
		status?: string;
		mark?: string;
		maxmark?: number;
	}[];
}

export interface GradeItem {
	itemname: string | null;
	itemtype: string;
	itemmodule: string | null;
	cmid?: number | null;
	weightformatted?: string;
	gradeformatted?: string;
	gradedategraded?: number | null;
	rangeformatted?: string;
	percentageformatted?: string;
	feedback?: string;
}

export interface Forum {
	id: number;
	course: number;
	cmid: number;
	type: string;
	name: string;
	numdiscussions?: number;
}

export interface Discussion {
	discussion: number;
	name: string;
	message: string;
	userfullname: string;
	created: number;
	timemodified: number;
	numreplies: number;
	numunread?: number;
	pinned: boolean;
	attachments?: MoodleFile[];
}

export interface ForumPost {
	id: number;
	subject: string;
	message: string;
	author: { fullname?: string | null };
	hasparent: boolean;
	parentid?: number | null;
	timecreated: number | null;
	timemodified?: number | null;
	isdeleted: boolean;
	attachments?: (Partial<MoodleFile> & { url?: string })[];
}

export interface Notification {
	subject: string;
	fullmessage: string;
	smallmessage?: string;
	contexturl?: string;
	timecreated: number;
	read: boolean;
}

export interface Conversation {
	id: number;
	/** 1 between two people, 2 a group, 3 notes to oneself */
	type: number;
	name?: string | null;
	unreadcount: number | null;
	members: { id: number; fullname: string }[];
	messages: Message[];
}

export interface Message {
	id: number;
	useridfrom: number;
	text: string;
	timecreated: number;
}
