const DAY = 86_400;

type Parts = { weekday: string; date: string; time: string; seconds: string; offset: string };

/** Moodle's Unix times as local times, and local dates from tool arguments as Unix times. */
export class Clock {
	readonly timeZone: string;
	readonly #format: Intl.DateTimeFormat;

	constructor(timeZone: string) {
		this.timeZone = timeZone;
		this.#format = new Intl.DateTimeFormat('en-GB', {
			timeZone,
			weekday: 'short',
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
			hour: '2-digit',
			minute: '2-digit',
			second: '2-digit',
			hourCycle: 'h23',
			timeZoneName: 'longOffset'
		});
	}

	now(): number {
		return Math.floor(Date.now() / 1000);
	}

	#parts(unix: number): Parts {
		const p = Object.fromEntries(
			this.#format.formatToParts(new Date(unix * 1000)).map((part) => [part.type, part.value])
		);
		return {
			weekday: p.weekday!,
			date: `${p.year}-${p.month}-${p.day}`,
			time: `${p.hour}:${p.minute}`,
			seconds: p.second!,
			offset: p.timeZoneName!.replace('GMT', '') || '+00:00'
		};
	}

	/** `Mon 2026-12-14 23:59 +01:00`, or undefined for Moodle's 0, which means "not set". */
	moment(unix: number | null | undefined): string | undefined {
		if (!unix) return undefined;
		const p = this.#parts(unix);
		return `${p.weekday} ${p.date} ${p.time} ${p.offset}`;
	}

	/** Like `moment`, but spells out that a deadline at 00:00 is the end of the day before. */
	deadline(unix: number | null | undefined): string | undefined {
		if (!unix) return undefined;
		const p = this.#parts(unix);
		const text = this.moment(unix)!;
		if (p.time !== '00:00' || p.seconds !== '00') return text;
		const before = this.#parts(unix - 1);
		return `${text} (= end of ${before.weekday} ${before.date})`;
	}

	/**
	 * Parses `2026-12-14`, `2026-12-14T18:00` or a full ISO time. Without an offset the time is
	 * local; a date alone means the start or the end of that day. Returns null if it is invalid.
	 */
	parse(input: string, edge: 'start' | 'end' = 'start'): number | null {
		const match = input
			.trim()
			.match(
				/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2})?)(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/
			);
		if (!match) return null;
		const [, date, time, offset] = match;
		const utc = Date.parse(`${date}T${time ?? '00:00'}Z`) / 1000;
		// Date.parse rolls 2026-02-31 over into March.
		if (Number.isNaN(utc) || !new Date(utc * 1000).toISOString().startsWith(date!)) return null;
		if (offset) {
			const exact = Date.parse(`${date}T${time}${offset}`) / 1000;
			return Number.isNaN(exact) ? null : exact;
		}
		return (
			this.#fromLocal(time || edge === 'start' ? utc : utc + DAY) -
			(time || edge === 'start' ? 0 : 1)
		);
	}

	/** The Unix time at which the local clock shows the wall time given as if it were UTC. */
	#fromLocal(wall: number): number {
		const first = wall - this.#offset(wall);
		return wall - this.#offset(first);
	}

	#offset(unix: number): number {
		const [, sign, hours, minutes] = this.#parts(unix).offset.match(/([+-])(\d{2}):(\d{2})/)!;
		return (sign === '-' ? -1 : 1) * (Number(hours) * 3600 + Number(minutes) * 60);
	}
}
