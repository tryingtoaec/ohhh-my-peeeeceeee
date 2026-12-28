import { tmpdir } from "node:os";
import { type Cloud, type Conversation, environmentWithout, follow, type Listed, type Message, tail, type Turn } from "./cloud";
import { KEYS, Screen } from "./screen";

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
const WORKING = /esc to interrupt/;
const EXPAND = "\x05";
const STATUS = /^ {2}(\S.*?) (default|minimal|low|medium|high|xhigh|max|ultra|persistent) · /m;

interface Item {
	type: string;
	text?: string;
	command?: string;
	message?: string;
	changes?: { path: string }[];
}

interface Event {
	type: string;
	thread_id?: string;
	item?: Item;
	message?: string;
	error?: { message?: string };
}

export function environment(): Record<string, string> {
	return environmentWithout(/^(OPENAI_|CODEX_(?!HOME$)|CI$)/);
}

export function messageOf(item: Item): Message | undefined {
	const message = (text: string, tools: string[]): Message => ({ from: "agent", text, tools, at: Date.now(), ended: false });
	if (item.type === "agent_message" && item.text) return message(item.text, []);
	if (item.type === "command_execution") return message("", [`shell: ${item.command?.split("\n")[0]?.slice(0, 120) ?? ""}`]);
	if (item.type === "file_change") return message("", [`edit: ${item.changes?.map(({ path }) => path).join(", ") ?? ""}`]);
	return undefined;
}

function blocksOf(body: string[]): Message[] {
	const messages: Message[] = [];
	let open = false;
	for (const line of body) {
		if (/^[›•] /.test(line)) {
			open = !/^• Model changed to /.test(line);
			if (open) messages.push({ from: line[0] === "›" ? "person" : "agent", text: line.slice(2), tools: [], at: 0, ended: false });
		} else if (line && !line.startsWith("  ")) open = false;
		else if (/^ {2}Worked for /.test(line)) open = false;
		else if (open) messages.at(-1)!.text += `\n${line.slice(2)}`;
	}
	return messages.map(message => ({ ...message, text: message.text.trim() }));
}

export function parseScreen(screen: string): Omit<Conversation, "session"> {
	const lines = screen.split("\n").map(line => line.trimEnd());
	const composer = lines.findLastIndex(line => line.startsWith("› "));
	const first = lines.findIndex(line => /^[›•■] /.test(line));
	const body = first < composer ? lines.slice(first, composer).filter(line => !WORKING.test(line)) : [];
	const start = body.findLastIndex(line => line.startsWith("• "));
	const answer: string[] = [];
	if (start >= 0) {
		answer.push(body[start]!.slice(2));
		for (const line of body.slice(start + 1)) {
			if (line && !line.startsWith("  ")) break;
			if (/^ {2}Worked for /.test(line)) break;
			answer.push(line.slice(2));
		}
	}
	const status = lines.slice(composer + 1).join("\n").match(STATUS);
	const model = status?.[1];
	const effort = status?.[2] === "default" ? undefined : status?.[2];
	const messages = blocksOf(body).map(message => ({ ...message, model, effort }));
	return {
		effort,
		messages,
		doing: messages.findLast(({ from }) => from === "agent")?.text.split("\n")[0],
		working: WORKING.test(lines.slice(Math.max(0, composer - 8)).join("\n")),
		answer: answer.join("\n").trim(),
		full: body.join("\n").replace(/\n{3,}/g, "\n\n").trim(),
	};
}

export function parseList(screen: string): Listed[] {
	const lines = screen.split("\n");
	const listed: Listed[] = [];
	for (const [index, line] of lines.entries()) {
		const row = line.match(/^\s*[›⌄❯]?\s*(\d+\w+ ago|(?:just )?now)?\s*☁\uFE0F?\s+(.+?)\s*$/u);
		if (!row) continue;
		const below = lines[index + 1]?.match(/^\s*(\d+\w+ ago|(?:just )?now)\s/)?.[1];
		listed.push({ updated: row[1] ?? below ?? "", title: row[2]! });
	}
	return listed;
}

async function open(args: string[], ready: (text: string) => boolean, signal?: AbortSignal): Promise<Screen> {
	const screen = new Screen(["codex", ...args], { cwd: tmpdir(), env: environment(), signal });
	try {
		let skipped = false;
		const shown = await screen.until(text => {
			if (!skipped && /Update available[\s\S]*esc skip/.test(text)) {
				skipped = true;
				screen.type(KEYS.escape);
				return undefined;
			}
			return ready(text);
		}, 60);
		signal?.throwIfAborted();
		if (!shown) throw new Error(`Codex did not open its cloud:\n${tail(screen.text())}`);
		return screen;
	} catch (error) {
		screen.close();
		throw error;
	}
}

async function openThread(session: string, signal?: AbortSignal): Promise<Screen> {
	const loaded = (text: string) => !/Resuming session/.test(text) && parseScreen(text).full !== "";
	const screen = await open(["resume", "--cloud", "--no-alt-screen", session], loaded, signal);
	let before = "";
	await screen.until(text => {
		const same = text === before;
		before = text;
		return same || WORKING.test(text);
	}, 5);
	return screen;
}

async function execute({ text, session, cwd, model, effort, environment: saved, signal, opened, said }: Turn): Promise<string> {
	const command = ["codex", "exec"];
	if (session) command.push("resume");
	command.push("--cloud", "--skip-git-repo-check", "--json");
	if (!session && saved) command.push("--env", saved);
	if (!session && model) command.push("--model", model);
	if (effort) command.push("--effort", effort);
	if (session) command.push(session);
	command.push("-");
	const running = Bun.spawn(command, {
		cwd,
		env: environment(),
		signal,
		killSignal: "SIGKILL",
		stdin: new Blob([text]),
		stdout: "pipe",
		stderr: "pipe",
	});
	const problems = new Response(running.stderr).text();
	let answer: string | undefined;
	let problem: string | undefined;
	let rest = "";
	for await (const chunk of running.stdout.pipeThrough(new TextDecoderStream())) {
		const lines = (rest + chunk).split("\n");
		rest = lines.pop() ?? "";
		for (const line of lines) {
			if (!line.startsWith("{")) continue;
			const event = JSON.parse(line) as Event;
			if (event.thread_id) opened(event.thread_id);
			problem = event.error?.message ?? (event.type === "error" ? event.message : undefined) ?? problem;
			const message = event.type === "item.completed" && event.item ? messageOf(event.item) : undefined;
			if (!message) continue;
			said([message]);
			if (message.text) answer = message.text;
		}
	}
	const code = await running.exited;
	signal.throwIfAborted();
	if (code !== 0) throw new Error(problem ?? tail(await problems));
	return answer ?? "It ended its turn without writing an answer.";
}

export const codex: Cloud = {
	label: "Codex",

	parse(target) {
		return target.match(UUID)?.[0];
	},

	async run(turn) {
		let session = turn.session;
		try {
			return await execute({
				...turn,
				opened: id => {
					session = id;
					turn.opened(id);
				},
			});
		} catch (error) {
			turn.signal.throwIfAborted();
			const busy = error instanceof Error && /already has an active turn/.test(error.message);
			if (!session || !busy) throw error;
			if (turn.effort) throw new Error("Codex is working, and its effort only changes with a message sent once it ends. Nothing was sent.");
			await codex.say(session, turn.text, turn.signal);
			turn.opened(session);
			const thread = session;
			return follow(async () => {
				const { working, answer } = await codex.read(thread, turn.signal);
				return working ? undefined : answer;
			}, turn.signal);
		}
	},

	async say(session, text, signal) {
		const screen = await openThread(session, signal);
		try {
			screen.type(`\x1b[200~${text}\x1b[201~`);
			await Bun.sleep(400);
			screen.type(KEYS.enter);
			const start = text.trim().split("\n")[0]!.slice(0, 40);
			const sent = await screen.until(shown => {
				const composer = shown.split("\n").findLast(line => line.startsWith("› "));
				return shown.includes(start) && !composer?.includes(start);
			}, 15);
			if (!sent) throw new Error(`Codex did not take the message:\n${tail(screen.text())}`);
			await Bun.sleep(1500);
		} finally {
			screen.close();
		}
	},

	async read(session, signal) {
		const screen = await openThread(session, signal);
		try {
			return { session, ...parseScreen(screen.text()) };
		} finally {
			screen.close();
		}
	},

	async list(signal) {
		const screen = await open(["resume", "--cloud", "--all"], text => parseList(text).length > 0 && /enter resume/.test(text), signal);
		try {
			const listed = parseList(screen.text());
			for (const entry of listed.slice(0, 20)) {
				screen.type(EXPAND);
				entry.session = await screen.until(text => {
					const line = text.split("\n").find(shown => /│ Session:/.test(shown));
					return line?.includes(entry.title) && line.match(UUID)?.[0];
				}, 3);
				screen.type(KEYS.down);
				await screen.until(text => !/│ Session:/.test(text), 2);
			}
			return listed;
		} finally {
			screen.close();
		}
	},

	async stop(session, signal) {
		const screen = await openThread(session, signal);
		try {
			if (!parseScreen(screen.text()).working) return "It was not doing anything.";
			await Bun.sleep(1000);
			screen.type(KEYS.escape);
			const stopped = await screen.until(text => !parseScreen(text).working, 30);
			if (!stopped) throw new Error(`Codex did not stop:\n${tail(screen.text())}`);
			return "Stopped.";
		} finally {
			screen.close();
		}
	},
};
