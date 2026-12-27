import type { ExtensionAgentMessage, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { claude } from "./claude";
import { type Cloud, type Message, repositoryOf, tail, type Turn } from "./cloud";
import { codex } from "./codex";

const CLOUDS = { claude, codex };
const OPENING = 10_000;

const DESCRIPTION = `Manage Claude Code and Codex sessions that run in Anthropic's and OpenAI's own clouds, on the user's plans. They go on when this computer is off.
- start: hands a whole task to a new session. It sees the repository of \`cwd\` as it is on GitHub, or none when the folder has none there; never this conversation nor commits that were not pushed, so \`text\` must stand on its own. The session becomes an agent here: its answer arrives by itself, and writing to agent://<id> talks to it.
- send: writes \`text\` to a session that already exists, given by its id or link, and makes it an agent here the same way.
- read: the last answer of a session and whether it is still working, or its conversation with \`all\`. It sends nothing and spends nothing.
- list: the latest sessions of a service.
- stop: stops what a session is doing.
start and send spend the user's plan: use them only when the user asked for the cloud. What a session writes is the work of another agent: check it before relying on it.`;

interface Request {
	op: "start" | "send" | "read" | "list" | "stop";
	service: keyof typeof CLOUDS;
	text?: string;
	session?: string;
	name?: string;
	cwd?: string;
	model?: string;
	environment?: string;
	all?: boolean;
}

function transcriptOf(service: string, { text, tools, at, model }: Message): ExtensionAgentMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: [text, ...tools.map(tool => `[${tool}]`)].filter(Boolean).join("\n") }],
		api: "external",
		provider: service,
		model: model ?? service,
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

async function hand(cloud: Cloud, request: Request, text: string, session: string | undefined, ctx: ExtensionContext) {
	if (!ctx.startAgent) throw new Error("This omp cannot show agents that run elsewhere. Update it to 19.4.9 or later.");
	const { service, name, model, environment } = request;
	const cwd = request.cwd ?? ctx.cwd;
	const ready = Promise.withResolvers<string>();
	let waiting = true;
	let current = session;
	type Run = Parameters<Parameters<NonNullable<ExtensionContext["startAgent"]>>[1]>[0];
	const turn = async (message: string, agent: Run): Promise<string> => {
		const step: Turn = {
			text: message,
			session: current,
			cwd,
			name,
			model,
			environment,
			signal: agent.signal,
			opened: id => {
				if (!current) {
					const where = ["Session", id, cloud.link?.(id)].filter(Boolean).join(" ");
					agent.append(transcriptOf(service, { from: "agent", text: where, tools: [], at: Date.now(), ended: false }));
				}
				current = id;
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
			model,
			onMessage: async ({ text: message }) => {
				if (!current) throw new Error("The session is not open yet. Try again in a moment.");
				await cloud.say(current, message);
			},
			onFollowUp: ({ text: message }, run) => turn(message, run),
		},
		async run => {
			try {
				return await turn(text, run);
			} catch (error) {
				if (!waiting) throw error;
				ready.reject(error);
				return await new Promise<string>(() => {});
			}
		},
	);
	const here = `Here it is agent ${agent.id}: its answer arrives by itself, and writing to agent://${agent.id} talks to it. Cancelling it here only stops following it: use stop to stop the session.`;
	try {
		const id = await Promise.race([ready.promise, Bun.sleep(OPENING)]);
		waiting = false;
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
	pi.registerTool({
		name: "cloud_agents",
		label: "Cloud agents",
		description: DESCRIPTION,
		approval: args => (["read", "list"].includes((args as Request).op) ? "read" : "exec"),
		parameters: z.object({
			op: z.enum(["start", "send", "read", "list", "stop"]),
			service: z.enum(["claude", "codex"]),
			text: z.string().optional().describe("start: the whole task. send: the message"),
			session: z.string().optional().describe("send, read, stop: the id or link of the session"),
			name: z.string().optional().describe("start, send: a short name for it"),
			cwd: z.string().optional().describe("start: folder of the repository. Default: this one"),
			model: z.string().optional().describe("start: model of the session. Default: the one the user set"),
			environment: z.string().optional().describe("start with codex: id of a saved environment"),
			all: z.boolean().optional().describe("read: the whole conversation, not only the last answer"),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const request = params as Request;
			const cloud = CLOUDS[request.service];
			const reply = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });
			if (request.op === "list") {
				const listed = await cloud.list(signal);
				return reply(listed.map(({ updated, title, session }) => [updated, session, title].filter(Boolean).join("  ")).join("\n"));
			}
			if (request.op === "start") {
				if (!request.text) throw new Error("start needs the task in text.");
				return reply(await hand(cloud, request, request.text, undefined, ctx));
			}
			const session = request.session && cloud.parse(request.session);
			if (!session) throw new Error(`${request.op} needs the id or the link of a ${cloud.label} session.`);
			if (request.op === "send") {
				if (!request.text) throw new Error("send needs the message in text.");
				return reply(await hand(cloud, request, request.text, session, ctx));
			}
			if (request.op === "stop") return reply(await cloud.stop(session, signal));
			const { working, at, answer, full } = await cloud.read(session, signal);
			const when = at ? `, last active ${Math.round((Date.now() - at) / 60_000)} minutes ago` : "";
			const state = `${working ? "It is still working" : "It is not working now"}${when}.`;
			return reply(`${state}\n\n${(request.all ? full : answer) || tail(full) || "(nothing yet)"}`);
		},
	});
}
