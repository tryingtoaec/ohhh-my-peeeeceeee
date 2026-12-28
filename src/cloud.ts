export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export interface Message {
	from: "person" | "agent";
	text: string;
	tools: string[];
	at: number;
	model?: string;
	effort?: string;
	ended: boolean;
}

export interface Conversation {
	session: string;
	working: boolean;
	at?: number;
	effort?: string;
	doing?: string;
	messages?: Message[];
	answer: string;
	full: string;
}

export interface Listed {
	title: string;
	updated: string;
	session?: string;
}

export interface Turn {
	text: string;
	session?: string;
	cwd: string;
	name?: string;
	model?: string;
	effort?: Effort;
	environment?: string;
	signal: AbortSignal;
	cursor?: string;
	opened(session: string, cursor?: string): void;
	said(messages: Message[]): void;
}

export interface Cloud {
	label: string;
	parse(target: string): string | undefined;
	link?(session: string): string;
	run(turn: Turn): Promise<string>;
	say(session: string, text: string, signal?: AbortSignal): Promise<void>;
	read(session: string, signal?: AbortSignal): Promise<Conversation>;
	list(signal?: AbortSignal): Promise<Listed[]>;
	stop(session: string, signal?: AbortSignal): Promise<string>;
	setEffort?(session: string, effort: Effort, signal?: AbortSignal): Promise<string>;
}

export function environmentWithout(pattern: RegExp): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(process.env)) {
		if (value !== undefined && !pattern.test(name)) env[name] = value;
	}
	return env;
}

export async function repositoryOf(cwd: string): Promise<string | undefined> {
	const origin = await Bun.$`git remote get-url origin`.cwd(cwd).quiet().nothrow().text();
	return origin.trim().match(/github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/)?.[1];
}

export function tail(text: string, lines = 12): string {
	return text
		.split("\n")
		.map(line => line.trimEnd())
		.filter(line => /[\p{L}\p{N}]/u.test(line))
		.slice(-lines)
		.join("\n");
}

export async function pause(milliseconds: number, signal?: AbortSignal): Promise<void> {
	signal?.throwIfAborted();
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const abort = () => reject(signal?.reason);
	const timer = setTimeout(resolve, milliseconds);
	signal?.addEventListener("abort", abort, { once: true });
	try {
		await promise;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", abort);
	}
}

export function gate(places: number): <T>(use: () => Promise<T>, urgent?: Promise<void>) => Promise<T> {
	const waiting: (() => void)[] = [];
	return async (use, urgent) => {
		if (places > 0) places--;
		else {
			const { promise, resolve } = Promise.withResolvers<void>();
			waiting.push(resolve);
			urgent?.then(() => {
				const place = waiting.indexOf(resolve);
				if (place > 0) waiting.unshift(...waiting.splice(place, 1));
			});
			await promise;
		}
		try {
			return await use();
		} finally {
			const next = waiting.shift();
			if (next) next();
			else places++;
		}
	};
}

export async function follow<T>(look: () => Promise<T | undefined>, signal: AbortSignal, first = 10_000): Promise<T> {
	let failures = 0;
	for (let wait = first; ; wait = Math.min(wait * 1.5, 180_000)) {
		await pause(wait, signal);
		try {
			const found = await look();
			if (found !== undefined) return found;
			failures = 0;
		} catch (error) {
			signal.throwIfAborted();
			if (++failures === 3) throw error;
		}
	}
}
