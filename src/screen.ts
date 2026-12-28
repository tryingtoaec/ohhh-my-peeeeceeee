import xterm from "@xterm/headless";

export const KEYS = { enter: "\r", down: "\x1b[B", escape: "\x1b" } as const;

export interface ScreenOptions {
	cwd: string;
	env: Record<string, string>;
	signal?: AbortSignal;
	cols?: number;
	rows?: number;
}

export class Screen {
	readonly #terminal: InstanceType<typeof xterm.Terminal>;
	readonly #process: Bun.Subprocess;
	#ended = false;

	constructor(command: string[], { cwd, env, signal, cols = 200, rows = 60 }: ScreenOptions) {
		this.#terminal = new xterm.Terminal({ cols, rows, scrollback: 100_000, allowProposedApi: true });
		const decoder = new TextDecoder();
		this.#process = Bun.spawn(command, {
			cwd,
			env: { ...env, TERM: "xterm-256color" },
			signal,
			killSignal: "SIGKILL",
			terminal: { cols, rows, data: (_pty, bytes) => this.#terminal.write(decoder.decode(bytes, { stream: true })) },
		});
		this.#terminal.onData(answer => this.type(answer));
		void this.#process.exited.then(() => {
			this.#ended = true;
		});
	}

	get ended(): boolean {
		return this.#ended;
	}

	type(text: string): void {
		if (!this.#ended) this.#process.terminal?.write(text);
	}

	text(): string {
		const buffer = this.#terminal.buffer.active;
		const lines: string[] = [];
		for (let row = 0; row < buffer.length; row++) {
			const line = buffer.getLine(row);
			if (!line) continue;
			const text = line.translateToString(true);
			if (line.isWrapped && lines.length > 0) lines[lines.length - 1] += text;
			else lines.push(text);
		}
		return lines.join("\n").trimEnd();
	}

	async until<T>(find: (text: string) => T | undefined | false, seconds: number): Promise<T | undefined> {
		const deadline = Date.now() + seconds * 1000;
		for (;;) {
			const last = this.#ended || Date.now() >= deadline;
			await Bun.sleep(last ? 50 : 150);
			const found = find(this.text());
			if (found !== undefined && found !== false) return found;
			if (last) return undefined;
		}
	}

	close(): void {
		if (!this.#ended) this.#process.kill("SIGKILL");
		this.#terminal.dispose();
	}
}
