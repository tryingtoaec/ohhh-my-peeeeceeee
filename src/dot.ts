import { tmpdir } from "node:os";
import { type Cloud, pause } from "./cloud";
import { environment } from "./codex";
import { KEYS, Screen } from "./screen";

interface Bubble {
	who: "you" | "dot";
	clock: string;
	text: string;
	receipt?: string;
}

function directory(text: string) {
	if (!text.includes("Agent command center")) return [];
	const row = /^ +(›?) *◈ +([^│\n]+?) {2,}(?:(\/dot) +)?(Available|Idle|Working|Needs you|Failed|Disabled|Paused|Unknown) +/gm;
	return Array.from(text.matchAll(row), ([, selected, name, primary, status]) => ({
		session: name!.trim(), title: primary ? "/dot (primary)" : "", updated: status!, selected: !!selected,
	}));
}

async function center<T>(signal: AbortSignal | undefined, use: (screen: Screen, rows: ReturnType<typeof directory>) => Promise<T>): Promise<T> {
	signal?.throwIfAborted();
	const screen = new Screen(["codex", "--no-daemon", "--enable", "tui_dots", "--no-alt-screen"], {
		cwd: tmpdir(), env: environment(), signal, cols: 240, rows: 126,
	});
	try {
		let skipped = false;
		const ready = await screen.until(text => {
			if (!skipped && /Update available[\s\S]*esc skip/.test(text)) {
				skipped = true;
				screen.type(KEYS.escape);
			}
			return text.includes("← for agents") && text.includes("OpenAI Codex");
		}, 30);
		if (!ready) throw new Error("Codex did not open. Check the local ChatGPT sign-in and Codex version.");
		screen.type("\x1b[D");
		const dots = await screen.until(text => {
			const rows = directory(text);
			return rows.length > 0 && rows;
		}, 20);
		if (!dots) throw new Error("No Dots found in the Codex agent command center.");
		return await use(screen, dots);
	} finally {
		screen.close();
	}
}

function room(text: string, name: string) {
	const lines = text.split("\n");
	const footer = lines.at(-1)!;
	if (!footer.includes("^c to close") || lines.at(-2)?.trim() !== name) return;
	const state = footer.match(/Dot · (idle|working|waiting on you|failed) ·/)?.[1];
	const first = lines.findLastIndex(line => line === `● ${name}` || line.startsWith(`● ${name} · `));
	const prompt = lines.findLastIndex(line => line.startsWith("› "));
	if (first < 0 || prompt < first) return;
	const messages: Bubble[] = [];
	for (let i = first + 1; i < prompt; i++) {
		const line = lines[i]!;
		const row = line.match(/^.{0,4}(\d\d:\d\d) (you|dot) │ ?(.*)$/u);
		if (row) messages.push({ clock: row[1]!, who: row[2] as Bubble["who"], text: row[3]! });
		else if (line.startsWith("              │")) {
			const last = messages.at(-1);
			if (!last) continue;
			const part = line.slice(16);
			if (last.who === "you" && /^(Delivered|Read(?: \d\d:\d\d)?|Sending…)$/.test(part)) last.receipt = part;
			else last.text += `\n${part}`;
		}
	}
	const draft = lines.slice(prompt, -2).map(line => line.slice(2)).join("\n").trim();
	return { messages, state, draft };
}

type Room = NonNullable<ReturnType<typeof room>>;

async function visit<T>(target: string, signal: AbortSignal | undefined, use: (screen: Screen, name: string, chat: Room) => Promise<T>): Promise<T> {
	return center(signal, async (screen, rows) => {
		const found = rows.filter(row => target === "/dot" ? row.title : row.session === target);
		const name = found[0]?.session;
		if (!name || name.includes("…") || found.length !== 1 || rows.filter(row => row.session === name).length !== 1) {
			throw new Error("Missing or ambiguous Dot. List Dots and use an exact, unique name.");
		}
		screen.type("\x1b[H" + KEYS.down.repeat(rows.indexOf(found[0]!)));
		const selected = await screen.until(text => text.includes("enter open Dot") && directory(text).some(row => row.selected && row.session === name), 5);
		if (!selected) throw new Error("Cannot verify the selected Dot. Nothing sent.");
		screen.type(KEYS.enter);
		const chat = await screen.until(text => {
			if (/^• Wait for the coding thread|^■ Could not open/m.test(text)) throw new Error("Codex could not open the Dot. Nothing sent.");
			const current = room(text, name);
			return current?.state && current;
		}, 30);
		if (!chat) throw new Error("Could not verify the Dot conversation. Nothing sent.");
		return use(screen, name, chat);
	});
}

function cursor(message?: Bubble): string {
	return message ? Bun.hash(`${message.clock} ${message.who} ${message.text}`).toString(16) : "empty";
}

const compact = (text: string) => text.replace(/\s+/g, "");

async function send(screen: Screen, name: string, before: Room, input: string): Promise<string> {
	const text = input.replaceAll("\r\n", "\n").trim();
	if (!text || /^[!/]/.test(text) || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(text)) throw new Error("Dot needs a plain text message, not a command or control sequence.");
	if (before.draft !== "Ask Codex to do anything") throw new Error("The Dot composer is not empty. Nothing sent.");
	let count = 0;
	for (const _ of text) count++;
	if (count > 1_048_576) throw new Error("Message exceeds the Codex input limit. Nothing sent.");
	const expected = compact(text);
	const paste = Buffer.from(`\x1b[200~${text}\x1b[201~`);
	const chunk = 1022;
	for (let offset = 0; offset < paste.length; offset += chunk) {
		if (offset) await Bun.sleep(2);
		if (screen.ended) throw new Error("Codex closed during paste. Nothing sent.");
		screen.type(paste.subarray(offset, offset + chunk));
	}
	const pasted = await screen.until(view => {
		const current = room(view, name);
		if (!current) throw new Error("The Dot conversation changed. Nothing sent.");
		return count > 1000 ? current.draft === `[Pasted Content ${count} chars]` : compact(current.draft) === expected;
	}, 5);
	if (!pasted) throw new Error("Could not verify the Dot and pasted text. Nothing sent.");
	const previous = cursor(before.messages.findLast(m => m.who === "you"));
	screen.type(KEYS.enter);
	const sent = await screen.until(view => {
		if (/^■ |^ *Delivery unconfirmed\\./m.test(view)) return "";
		const last = room(view, name)?.messages.findLast(m => m.who === "you");
		if (!last?.receipt || last.receipt === "Sending…" || cursor(last) === previous || compact(last.text) !== expected) return;
		return cursor(last);
	}, 45);
	if (!sent) throw new Error("Dot delivery unconfirmed. Check read with all before sending anything else. Not retried.");
	return sent;
}

export const dot: Omit<Cloud, "stop"> = {
	label: "Dot",
	parse: target => target.trim(),
	list: signal => center(signal, async (_, rows) => rows),
	read: (target, signal) => visit(target, signal, async (_, session, { messages, state }) => {
		const last = messages.at(-1);
		return {
			session, working: state === "working", doing: `${session} · ${state}`,
			answer: last?.who === "dot" ? last.text : last ? "No Dot reply to the latest message yet." : "(nothing yet)",
			full: messages.map(m => `${m.clock} ${m.who}: ${m.text}${m.receipt ? ` [${m.receipt}]` : ""}`).join("\n\n"),
		};
	}),
	say: (target, text, signal) => visit(target, signal, async (screen, name, chat) => { await send(screen, name, chat, text); }),
	run: turn => visit(turn.session!, turn.signal, async (screen, name, chat) => {
		const after = turn.text ? await send(screen, name, chat, turn.text) : turn.cursor ?? cursor(chat.messages.at(-1));
		turn.opened(name, after);
		while (!screen.ended) {
			turn.signal.throwIfAborted();
			const current = room(screen.text(), name);
			if (current?.state === "failed") throw new Error("Dot reported a failure. Check its conversation.");
			if (current?.state && current.state !== "working") {
				const { messages } = current;
				const start = after === "empty" ? 0 : messages.findLastIndex(m => cursor(m) === after) + 1;
				if (!start && after !== "empty") throw new Error("The last Dot message is no longer visible. Read the conversation before resuming.");
				if (start < messages.length && messages.at(-1)?.who === "dot") {
					const answers = messages.slice(start).filter(m => m.who === "dot");
					turn.said(answers.map(({ text }) => ({ from: "agent", text, at: Date.now(), tools: [], ended: true })));
					return answers.at(-1)!.text;
				}
			}
			await pause(1000, turn.signal);
		}
		throw new Error("Codex closed while listening to Dot. No message was retried.");
	}),
};
