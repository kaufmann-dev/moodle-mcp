/** Keeps results in memory for a short time; simultaneous requests for a key share one load. */
export class TtlCache {
	readonly #entries = new Map<string, { expires: number; value: Promise<unknown> }>();
	readonly #max: number;

	constructor(max: number) {
		this.#max = max;
	}

	get<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
		const now = Date.now();
		const hit = this.#entries.get(key);
		if (hit && hit.expires > now) return hit.value as Promise<T>;
		for (const [name, entry] of this.#entries) {
			if (entry.expires <= now) this.#entries.delete(name);
		}
		const oldest = this.#entries.keys().next();
		if (this.#entries.size >= this.#max && !oldest.done) this.#entries.delete(oldest.value);
		const value = load();
		const entry = { expires: now + ttlMs, value };
		this.#entries.set(key, entry);
		value.catch(() => {
			if (this.#entries.get(key) === entry) this.#entries.delete(key);
		});
		return value;
	}
}
