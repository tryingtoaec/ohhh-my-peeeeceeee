import type { ExtensionAgentMessage, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { claude } from "./claude";
import { type Cloud, type Effort, EFFORTS, gate, type Message, pause, repositoryOf, tail, type Turn } from "./cloud";
import { codex } from "./codex";
import { dot } from "./dot";

const CLOUDS = { claude, codex, dot };
const OPENING = 10_000;
const RESTED = 10 * 60_000;
const SHOWN = 40;
const FOLLOWED = "cloud-agents";
const reading = gate(4);

const DESCRIPTION = `Manage Claude Code and Codex sessions that run in Anthropic's and OpenAI's own clouds, on the user's plans. They go on when this computer is off.
- start: hands a whole task to a new session. It sees the repository of \`cwd\` as it is on GitHub, or none when the folder has none there; never this conversation nor commits that were not pushed, so \`text\` must stand on its own. The session becomes an agent here: its answer arrives by itself, and writing to agent://<id> talks to it.
- send: writes \`text\` to a session that already exists, given by its id or link, and makes it an agent here the same way.
- follow: shows a session that already exists as an agent here while it works, a thread of a Claude project too, given by its id or link. It writes nothing to it and spends nothing. Followed sessions come back by themselves when omp opens this conversation again.
- read: the last answer of a session and whether it is still working, or its conversation with \`all\`. It sends nothing and spends nothing.
- list: the latest sessions of a service.
- dot: use list for the native Codex Dot directory, read for its latest reply (all: recent visible messages), send for plain text, follow for the next reply. Omit session for the primary Dot or give the exact name from list. Opening a Dot can mark messages read. No start, stop, model, effort or environment; cancelling only detaches. Never resend on an uncertain receipt.
- stop: stops what a session is doing.
- effort: changes how hard a Claude session thinks, with \`effort\`. It spends nothing and starts no agent here. For Codex, give \`effort\` with start or send: low, medium or high.
start and send spend the user's plan: use them only when the user asked for the cloud. What a session writes is the work of another agent: check it before relying on it.`;

interface Request {
	op: "start" | "send" | "follow" | "read" | "list" | "stop" | "effort";
	service: keyof typeof CLOUDS;
	text?: string;
	session?: string;
	name?: string;
	cwd?: string;
	model?: string;
	effort?: Effort;
	environment?: string;
	all?: boolean;
}

interface Followed {
	service: keyof typeof CLOUDS;
	session: string;
	name?: string;
	ended?: boolean;
	cursor?: string;
}

type Run = Parameters<Parameters<NonNullable<ExtensionContext["startAgent"]>>[1]>[0];

interface Written {
	texts: Set<string>;
	alert: PromiseWithResolvers<void>;
}

async function watch(cloud: Pick<Cloud, "read">, service: string, session: string, agent: Run, written: Written): Promise<string> {
	let told = "";
	let seen = 0;
	let shown = 0;
	const look = async () => {
		const { working, at, doing, messages, answer } = await reading(() => {
			agent.signal.throwIfAborted();
			return cloud.read(session, agent.signal);
		}, written.alert.promise);
		if (doing) agent.setActivity(doing);
		if (messages) {
			const settled = at === undefined && working && messages.at(-1)?.from === "agent" ? messages.slice(0, -1) : messages;
			const fresh = at === undefined ? settled.slice(shown) : settled.filter(message => message.at > seen);
			const news = fresh.filter(({ from, text, tools }) =>
				from === "agent" ? text || tools.length > 0 : !(text.startsWith("<") || written.texts.has(text.trim())),
			);
			agent.append(news.slice(-SHOWN).map(message => transcriptOf(service, message)));
			seen = Math.max(seen, at ?? 0);
			shown = settled.length;
		} else if (answer && answer !== told) {
			agent.append(transcriptOf(service, { from: "agent", text: answer, tools: [], at: at ?? Date.now(), ended: false }));
			told = answer;
		}
		const rested = !working && (at === undefined || Date.now() - at > RESTED);
		return rested ? answer || "It has written nothing yet." : undefined;
	};
	let failures = 0;
	let wait = 80_000;
	for (;;) {
		try {
			const found = await look();
			if (found !== undefined) return found;
			failures = 0;
			wait = Math.min(wait * 1.5, RESTED);
		} catch (error) {
			agent.signal.throwIfAborted();
			if (++failures === 3) throw error;
			wait = 5_000;
		}
		const { alert } = written;
		if (await Promise.race([pause(wait, agent.signal), alert.promise.then(() => true)])) {
			written.alert = Promise.withResolvers();
			wait = 10_000;
			await pause(wait, agent.signal);
		}
	}
}

function transcriptOf(service: string, { from, text, tools, at, model, effort }: Message): ExtensionAgentMessage {
	if (from === "person") return { role: "user", content: text, timestamp: at || Date.now() };
	return {
		role: "assistant",
		content: [{ type: "text", text: [text, ...tools.map(tool => `→ ${tool}`)].filter(Boolean).join("\n") }],
		api: "external",
		provider: service,
		model: [model ?? service, effort].filter(Boolean).join(":"),
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: at || Date.now(),
	} as ExtensionAgentMessage;
}

async function hand(
	pi: ExtensionAPI,
	cloud: Omit<Cloud, "stop">,
	request: Request,
	text: string,
	session: string | undefined,
	ctx: ExtensionContext,
	cursor?: string,
) {
	if (!ctx.startAgent) throw new Error("This omp cannot show agents that run elsewhere. Update it to 19.4.9 or later.");
	const { service, name, model, effort, environment } = request;
	const cwd = request.cwd ?? ctx.cwd;
	const ready = Promise.withResolvers<string>();
	let waiting = true;
	let current = session;
	const written: Written = { texts: new Set(), alert: Promise.withResolvers() };
	const note = (ended?: boolean) => {
		if (current && (service !== "dot" || cursor)) pi.appendEntry<Followed>(FOLLOWED, { service, session: current, name, ended, cursor });
	};
	const noted = async (agent: Run, work: Promise<string>): Promise<string> => {
		try {
			return await work;
		} finally {
			if (!agent.isShutdown()) note(true);
		}
	};
	const turn = async (message: string, agent: Run): Promise<string> => {
		const step: Turn = {
			text: message,
			session: current,
			cwd,
			name,
			model,
			effort,
			environment,
			signal: agent.signal,
			cursor,
			opened: (id, position) => {
				cursor = position;
				if (!current) {
					const where = ["Session", id, cloud.link?.(id)].filter(Boolean).join(" ");
					agent.append(transcriptOf(service, { from: "agent", text: where, tools: [], at: Date.now(), ended: false }));
				}
				current = id;
				note();
				waiting = false;
				ready.resolve(id);
			},
			said: messages => {
				if (messages.length === 0) return;
				agent.append(messages.map(said => transcriptOf(service, said)));
				const last = messages.at(-1)!;
				agent.setActivity(last.tools.at(-1) ?? last.text.split("\n")[0]!);
			},
		};
		return cloud.run(step);
	};
	const agent = await ctx.startAgent(
		{
			name: name ?? `${cloud.label}Cloud`,
			agent: `${service}-cloud`,
			description: name ?? text.split("\n")[0]!.slice(0, 100),
			task: text,
			onMessage: async ({ text: message }) => {
				if (!current || (service === "dot" && !cursor)) throw new Error("The session is not open yet. Try again in a moment.");
				await cloud.say(current, message);
				written.texts.add(message.trim());
				written.alert.resolve();
			},
			onFollowUp: ({ text: message }, run) => noted(run, turn(message, run)),
		},
		async run => {
			if (request.op === "follow" && session && service !== "dot") {
				note();
				return noted(run, watch(cloud, service, session, run, written));
			}
			try {
				return await noted(run, turn(request.op === "follow" ? "" : text, run));
			} catch (error) {
				if (!waiting) throw error;
				ready.reject(error);
				return await new Promise<string>(() => {});
			}
		},
	);
	const here = `Here it is agent ${agent.id}: its answer arrives by itself, and writing to agent://${agent.id} talks to it. Cancelling it here only stops following it.${service === "dot" ? "" : " Use stop to stop the session."}`;
	if (request.op === "follow" && service !== "dot") return `Following ${cloud.label} session ${session}.\n${here}`;
	try {
		const id = await Promise.race([ready.promise, Bun.sleep(OPENING)]);
		waiting = false;
		if (service === "dot") {
			if (!id) return `Opening Dot; no confirmation yet. Do not resend. Check history://${agent.id}.\n${here}`;
			return `${request.op === "follow" ? "Following" : "Delivered to"} Dot ${id}. Waiting for its next reply.\n${here}`;
		}
		if (!id) return `${cloud.label} is still opening its session: history://${agent.id} will say its id.\n${here}`;
		const link = cloud.link?.(id);
		const repository = session || environment ? "" : ` It sees ${(await repositoryOf(cwd)) ?? "no repository"}.`;
		return `${cloud.label} is working in the cloud: session ${id}${link ? `, ${link}` : ""}.${repository}\n${here}`;
	} catch (error) {
		await agent.close();
		throw error;
	}
}

export default function cloudAgents(pi: ExtensionAPI): void {
	const { zod: z } = pi;
	pi.setLabel("Cloud agents");
	pi.on("session_start", async (_event, ctx) => {
		if (ctx.agent.kind !== "main" || !ctx.startAgent) return;
		const open = new Map<string, Followed>();
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== FOLLOWED) continue;
			const followed = entry.data as Followed;
			const key = `${followed.service}:${followed.session}`;
			if (followed.ended) open.delete(key);
			else open.set(key, followed);
		}
		for (const { service, session, name, cursor } of open.values()) {
			await hand(pi, CLOUDS[service], { op: "follow", service, name }, `Follow ${session}`, session, ctx, cursor);
		}
	});
	pi.registerTool({
		name: "cloud_agents",
		label: "Cloud agents",
		description: DESCRIPTION,
		approval: args => (["follow", "read", "list"].includes((args as Request).op) ? "read" : "exec"),
		parameters: z.object({
			op: z.enum(["start", "send", "follow", "read", "list", "stop", "effort"]),
			service: z.enum(["claude", "codex", "dot"]),
			text: z.string().optional().describe("start: the whole task. send: the message"),
			session: z.string().optional().describe("id or link; for dot: exact name, default primary"),
			name: z.string().optional().describe("start, send, follow: a short name for it"),
			cwd: z.string().optional().describe("start: folder of the repository. Default: this one"),
			model: z.string().optional().describe("start: model of the session. Default: the one the user set"),
			effort: z.enum(EFFORTS).optional().describe("start, send, effort: how hard it thinks. Default: the one the user set, or the one the session has"),
			environment: z.string().optional().describe("start with codex: id of a saved environment"),
			all: z.boolean().optional().describe("read: the whole conversation, not only the last answer"),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const request = params as Request;
			const cloud = CLOUDS[request.service];
			if (request.service === "dot" && (["start", "stop", "effort"].includes(request.op) || request.model || request.effort || request.environment || request.cwd)) {
				throw new Error("Dot only supports list, read, send and follow, without model, effort, environment or cwd.");
			}
			const reply = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });
			if (request.op === "list") {
				const listed = await cloud.list(signal);
				return reply(listed.map(({ updated, title, session }) => [updated, session, title].filter(Boolean).join("  ")).join("\n"));
			}
			if (request.op === "start") {
				if (!request.text) throw new Error("start needs the task in text.");
				return reply(await hand(pi, cloud, request, request.text, undefined, ctx));
			}
			const session = request.service === "dot" ? dot.parse(request.session ?? "/dot") : request.session && cloud.parse(request.session);
			if (!session) throw new Error(`${request.op} needs the id or the link of a ${cloud.label} session.`);
			if (request.op === "send") {
				if (!request.text?.trim()) throw new Error("send needs the message in text.");
				return reply(await hand(pi, cloud, request, request.text, session, ctx));
			}
			if (request.op === "follow") return reply(await hand(pi, cloud, request, `Follow ${session}`, session, ctx));
			if (request.op === "stop" && request.service !== "dot") return reply(await CLOUDS[request.service].stop(session, signal));
			if (request.op === "effort") {
				if (!request.effort) throw new Error("effort needs the level in effort.");
				if (!cloud.setEffort) throw new Error("Codex changes its effort with its next message: use send with effort.");
				return reply(await cloud.setEffort(session, request.effort, signal));
			}
			const { working, at, effort, answer, full, doing } = await cloud.read(session, signal);
			if (request.service === "dot") return reply(`${doing}\n\n${(request.all ? full : answer) || "(nothing yet)"}`);
			const when = at ? `, last active ${Math.round((Date.now() - at) / 60_000)} minutes ago` : "";
			const state = `${working ? "It is still working" : "It is not working now"}${when}${effort ? `, effort ${effort}` : ""}.`;
			return reply(`${state}\n\n${(request.all ? full : answer) || tail(full) || "(nothing yet)"}`);
		},
	});
}
