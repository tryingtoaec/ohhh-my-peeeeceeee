import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
	type Cloud,
	type Conversation,
	environmentWithout,
	follow,
	type Listed,
	type Message,
	repositoryOf,
	tail,
	type Turn,
} from "./cloud";
import { KEYS, Screen } from "./screen";

const APP = "https://github.com/apps/claude/installations/new";
const LONGEST_TASK = 100_000;
const QUIET = 60 * 60_000;
const EXPORTED = "exported-conversation.txt";

interface Block {
	type: string;
	text?: string;
	name?: string;
	input?: Record<string, unknown>;
}

interface Entry {
	type: string;
	remoteSourced?: boolean;
	isMeta?: boolean;
	timestamp?: string;
	perTurnEffort?: string;
	message?: { id?: string; model?: string; stop_reason?: string | null; content: string | Block[] };
}

function environment(): Record<string, string> {
	return environmentWithout(/^(ANTHROPIC_|CLAUDE_CODE_(?!OAUTH_TOKEN$)|CLAUDECODE$|CI$)/);
}

function toolLine({ name = "tool", input = {} }: Block): string {
	const detail = [input.description, input.command, input.file_path, input.pattern, input.prompt, input.text].find(
		value => typeof value === "string",
	) as string | undefined;
	const plain = name.replace(/^mcp__.+?__/, "").replaceAll("_", " ");
	const first = detail?.trim().split("\n")[0] ?? "";
	return first ? `${plain}: ${first.length > 160 ? `${first.slice(0, 160)}…` : first}` : plain;
}

function wordsOf({ type, name = "", text, input }: Block): string | undefined {
	if (type === "text") return text;
	const posted = type === "tool_use" && name.endsWith("__post_message") && input?.text;
	return typeof posted === "string" ? posted : undefined;
}

export function parseTranscript(jsonl: string): Message[] {
	const messages: Message[] = [];
	let lastId: string | undefined;
	for (const line of jsonl.split("\n")) {
		if (!line.trim()) continue;
		const entry = JSON.parse(line) as Entry;
		if (!entry.remoteSourced || entry.isMeta || !entry.message) continue;
		if (entry.type !== "user" && entry.type !== "assistant") continue;
		const { id, model, stop_reason, content } = entry.message;
		if (model === "<synthetic>") continue;
		const blocks: Block[] = typeof content === "string" ? [{ type: "text", text: content }] : content;
		const text = blocks
			.map(wordsOf)
			.filter(words => words !== undefined)
			.join("\n");
		const tools = blocks
			.filter(block => block.type === "tool_use" && wordsOf(block) === undefined && !block.name?.endsWith("__no_reply_needed"))
			.map(toolLine);
		const at = Date.parse(entry.timestamp ?? "") || 0;
		if (entry.type === "user") {
			if (/^<(?:command-name|local-command)/.test(text)) continue;
			lastId = undefined;
			if (text) messages.push({ from: "person", text, tools: [], at, ended: false });
			continue;
		}
		const closed = blocks.some(({ type, name }) => type === "tool_use" && name?.endsWith("__no_reply_needed"));
		const ended = closed || (Boolean(stop_reason) && stop_reason !== "tool_use" && stop_reason !== "pause_turn");
		const last = messages.at(-1);
		if (id !== undefined && id === lastId && last) {
			last.text = [last.text, text].filter(Boolean).join("\n");
			last.tools.push(...tools);
			last.ended = ended;
			last.at = at;
		} else {
			messages.push({ from: "agent", text, tools, at, model, effort: entry.perTurnEffort, ended });
		}
		lastId = id;
	}
	return messages;
}

export function progress(text: string, sentAt: number, messages: Message[], now = Date.now()): { said: Message[]; answer?: string } {
	const asked = messages.findLastIndex(message => message.from === "person" && message.text.includes(text.trim()));
	const since = asked < 0 ? messages.filter(({ at }) => at >= sentAt) : messages.slice(asked + 1);
	const last = since.at(-1);
	const ended = last?.from === "agent" && last.ended;
	const quiet = !ended && now - (last?.at ?? sentAt) > QUIET;
	if (!ended && !quiet) return { said: since.slice(0, -1).filter(({ from }) => from === "agent") };
	const said = since.filter(({ from }) => from === "agent");
	const answer = said.findLast(message => message.text)?.text;
	if (ended) return { said, answer: answer ?? "It ended its turn without writing an answer." };
	return {
		said,
		answer: `${answer ?? "It wrote no answer."}\n\n(It has done nothing for an hour without ending its turn: it may be waiting for something.)`,
	};
}

export function parseList(screen: string): Listed[] {
	const lines = screen.split("\n");
	const header = lines.findLastIndex(line => /Updated\s+Origin\s+Session title/.test(line));
	if (header < 0) return [];
	const origin = lines[header]!.indexOf("Origin");
	const title = lines[header]!.indexOf("Session title");
	const listed: Listed[] = [];
	for (const line of lines.slice(header + 1)) {
		const row = line.match(/^\s*(?:❯\s*)?\d+\.\s+/);
		if (!row) {
			if (listed.length > 0) break;
			continue;
		}
		if (line.slice(origin, title).trim()) continue;
		listed.push({ title: line.slice(title).trim(), updated: line.slice(row[0].length, origin).trim() });
	}
	return listed;
}

export function describe(messages: Message[]): string {
	return messages
		.map(({ from, text, tools }) =>
			from === "person" ? `> ${text.replaceAll("\n", "\n> ")}` : [text, ...tools.map(tool => `[${tool}]`)].join("\n").trim(),
		)
		.filter(Boolean)
		.join("\n\n");
}

async function trust(screen: Screen): Promise<void> {
	for (let attempt = 0; attempt < 5; attempt++) {
		screen.type(KEYS.down);
		if (await screen.until(text => /❯ Yes, I trust/.test(text), 1.5)) {
			screen.type(KEYS.enter);
			return;
		}
	}
	throw new Error("Claude Code did not take the answer about its empty folder.");
}

async function inEmptyFolder<T>(use: (folder: string) => Promise<T>, repository?: string): Promise<T> {
	const folder = await mkdtemp(join(tmpdir(), "ohhh-my-peeeeceeee-"));
	try {
		if (repository) {
			await Bun.$`git init -q && git remote add origin https://github.com/${repository}.git`.cwd(folder).quiet();
		}
		return await use(folder);
	} finally {
		await Bun.$`claude purge ${folder} --yes`.env(environment()).quiet().nothrow();
		await rm(folder, { recursive: true, force: true });
	}
}

async function savedTranscript(folder: string): Promise<string> {
	const projects = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");
	for (let attempt = 0; attempt < 80; attempt++) {
		const saves = existsSync(projects) ? await readdir(projects) : [];
		const project = saves.find(name => name.endsWith(basename(folder)));
		const file = project && (await readdir(join(projects, project))).find(name => name.endsWith(".jsonl"));
		const saved = project && file ? await readFile(join(projects, project, file), "utf8") : "";
		if (saved.slice(-4000).includes(EXPORTED)) return saved;
		await Bun.sleep(250);
	}
	throw new Error("Claude Code did not save the conversation it opened.");
}

async function readMessages(session: string, signal?: AbortSignal, repository?: string): Promise<Message[]> {
	const opened = await inEmptyFolder(async folder => {
		const screen = new Screen(["claude", "--safe-mode", "--teleport", session], { cwd: folder, env: environment(), signal });
		try {
			let trusted = false;
			for (;;) {
				const step = await screen.until(text => {
					if (/Session resumed/.test(text)) return "resumed";
					const other = text.match(/(?:Open Claude Code in|checkout of) ([\w.-]+\/[\w.-]+?)[:.]?\s/)?.[1];
					if (other && other !== repository) return { repository: other };
					return !trusted && /Trust this folder\?[\s\S]*enter to confirm/.test(text) ? "trust" : undefined;
				}, 90);
				signal?.throwIfAborted();
				if (step === undefined) throw new Error(`Claude Code did not open ${session}:\n${tail(screen.text())}`);
				if (step === "resumed") break;
				if (step !== "trust") return step;
				trusted = true;
				await trust(screen);
			}
			screen.type(`/export ${join(folder, EXPORTED)}`);
			await screen.until(text => text.includes(EXPORTED), 3);
			screen.type(KEYS.enter);
			return { jsonl: await savedTranscript(folder) };
		} finally {
			screen.close();
		}
	}, repository);
	return "jsonl" in opened ? parseTranscript(opened.jsonl) : readMessages(session, signal, opened.repository);
}

async function create({ text, cwd, name, model, effort, signal }: Turn): Promise<string> {
	if (text.length > LONGEST_TASK) {
		throw new Error("The task is too long to hand over. Put the long part in a file of the repository, push it and name the file.");
	}
	const command = ["claude", `--cloud=${text}`];
	if (name) command.push(`--name=${name}`);
	if (model) command.push(`--model=${model}`);
	if (effort) command.push(`--effort=${effort}`);
	const start = async (folder: string): Promise<string> => {
		const screen = new Screen(command, { cwd: folder, env: environment(), signal });
		try {
			let trusted = folder === cwd;
			for (;;) {
				const step = await screen.until(shown => {
					const session = shown.match(/Created cloud session[\s\S]*?(session_\w{10,})/)?.[1];
					if (session) return session;
					if (/Upload this repository/.test(shown)) return "upload";
					if (trusted && folder !== cwd) return undefined;
					return /Trust this folder\?[\s\S]*enter to confirm/.test(shown) ? "trust" : undefined;
				}, 120);
				signal.throwIfAborted();
				if (step === "upload") {
					throw new Error(
						`Claude Code does not see the repository of ${cwd} on GitHub and asked to upload the folder instead, commits that were not pushed included. Nothing was started. Install its GitHub app on the repository and try again: ${APP}`,
					);
				}
				if (step === undefined) throw new Error(`Claude Code did not start a cloud session:\n${tail(screen.text())}`);
				if (step !== "trust") return step;
				if (trusted) {
					throw new Error(`Claude Code has not been allowed in ${cwd} yet. Run \`claude\` there once, accept, and try again.`);
				}
				trusted = true;
				await trust(screen);
			}
		} finally {
			screen.close();
		}
	};
	return (await repositoryOf(cwd)) ? start(cwd) : inEmptyFolder(start);
}

export const claude: Cloud = {
	label: "Claude",

	parse(target) {
		return target.match(/\b(?:session|cse)_\w{10,}/)?.[0]?.replace(/^cse_/, "session_");
	},

	link(session) {
		return `https://claude.ai/code/${session}`;
	},

	async run(turn) {
		const sentAt = Date.now();
		const session = turn.session ?? (await create(turn));
		if (turn.session && turn.effort) await claude.say(session, `/effort ${turn.effort}`, turn.signal);
		if (turn.session) await claude.say(session, turn.text, turn.signal);
		turn.opened(session);
		let told = 0;
		return follow(async () => {
			const { said, answer } = progress(turn.text, sentAt, await readMessages(session, turn.signal));
			turn.said(said.slice(told));
			told = Math.max(told, said.length);
			return answer;
		}, turn.signal);
	},

	async say(session, text, signal) {
		const sent = Bun.spawn(["claude", "-p", `--cloud=${session}`, "--output-format=json"], {
			cwd: tmpdir(),
			env: environment(),
			signal,
			stdin: new Blob([text]),
			stdout: "pipe",
			stderr: "pipe",
		});
		const [out, problem] = await Promise.all([new Response(sent.stdout).text(), new Response(sent.stderr).text()]);
		const reply = out.trim().startsWith("{") ? (JSON.parse(out) as { ok: boolean; error?: string }) : undefined;
		if (!reply?.ok) throw new Error(`Claude Code did not deliver the message: ${reply?.error ?? tail(problem || out)}`);
	},

	async read(session, signal): Promise<Conversation> {
		const messages = await readMessages(session, signal);
		const last = messages.at(-1);
		const step = messages.findLast(({ from }) => from === "agent");
		return {
			session,
			at: last?.at,
			effort: messages.findLast(({ effort }) => effort)?.effort,
			doing: step?.tools.at(-1) ?? step?.text.split("\n")[0],
			messages,
			working: last !== undefined && !last.ended && Date.now() - last.at < QUIET,
			answer: messages.findLast(({ from, text }) => from === "agent" && text)?.text ?? "",
			full: describe(messages),
		};
	},

	async list(signal) {
		return inEmptyFolder(async folder => {
			const screen = new Screen(["claude", "--safe-mode", "--teleport"], { cwd: folder, env: environment(), signal });
			try {
				const step = await screen.until(
					text => (/Session title/.test(text) && "list") || (/Trust this folder\?[\s\S]*enter to confirm/.test(text) && "trust"),
					30,
				);
				if (step === "trust") await trust(screen);
				const shown = await screen.until(text => parseList(text).length > 0 && /to navigate/.test(text) && text, 30);
				if (!shown) throw new Error(`Claude Code did not show its cloud sessions:\n${tail(screen.text())}`);
				return parseList(shown);
			} finally {
				screen.close();
			}
		});
	},

	async stop(session, signal) {
		await claude.say(session, "Stop what you are doing now, start nothing else, and wait for instructions.", signal);
		return "Claude Code has no command to stop a session, so it was asked to stop. It reads that after the step it is in.";
	},

	async setEffort(session, effort, signal) {
		await claude.say(session, `/effort ${effort}`, signal);
		return `Sent /effort ${effort} to the session. If it is working, what it is doing now goes on as it was: read says the effort of its last step.`;
	},
};
