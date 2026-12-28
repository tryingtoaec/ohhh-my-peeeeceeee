import { beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gate } from "../src/cloud";
import cloudAgents from "../src/index";
import { Screen } from "../src/screen";

const path = process.env.PATH;
const sleep = Bun.sleep;
let home: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "peeee-test-"));
	writeFileSync(join(home, "calls"), "");
	Object.assign(process.env, {
		PATH: `${join(import.meta.dir, "bin")}:${path}`,
		FAKE_HOME: home,
		FAKE_CLAUDE: "",
		FAKE_CODEX: "",
		CLAUDE_CONFIG_DIR: join(home, "config"),
	});
});

function omp() {
	const schema: unknown = new Proxy(() => schema, { get: () => schema, apply: () => schema });
	const seen = { ended: Promise.resolve(""), closed: false, transcript: "", agents: 0, shutdown: false, write: async (_message: { text: string }) => {} };
	const entries: object[] = [];
	let cancel = new AbortController();
	let tool!: { execute(...args: unknown[]): Promise<{ content: { text: string }[] }> };
	let opened!: (event: object, ctx: object) => Promise<void>;
	cloudAgents({
		zod: schema,
		setLabel() {},
		registerTool: (made: typeof tool) => (tool = made),
		on: (_event: string, handler: typeof opened) => (opened = handler),
		appendEntry: (customType: string, data: object) => entries.push({ type: "custom", customType, data }),
	} as never);
	const ctx = {
		cwd: home,
		agent: { kind: "main" },
		sessionManager: { getBranch: () => [...entries] },
		async startAgent(spec: { onMessage: typeof seen.write }, run: (agent: object) => Promise<string>) {
			seen.write = spec.onMessage;
			const append = (said: unknown) => (seen.transcript += JSON.stringify(said));
			seen.agents++;
			seen.ended = run({ id: "Fake", signal: cancel.signal, append, setActivity() {}, isShutdown: () => seen.shutdown });
			seen.ended.catch(() => {});
			return { id: "Fake", close: async () => void (seen.closed = true) };
		},
	};
	const call = async (request: object) => {
		const { content } = await tool.execute("1", { text: "Fix the roof", ...request }, undefined, undefined, ctx);
		return content[0]!.text;
	};
	const start = (service: string, cwd = home) => call({ op: "start", service, cwd });
	const send = (service: string, session: string) => call({ op: "send", service, session });
	const reopen = () => {
		seen.shutdown = false;
		cancel = new AbortController();
		return opened({}, ctx);
	};
	const close = async () => {
		seen.shutdown = true;
		cancel.abort();
		await seen.ended.catch(() => {});
	};
	return { seen, call, start, send, reopen, close };
}

function conversation(stop: string, at: number) {
	const message = { id: "m1", model: "opus", stop_reason: stop, content: [{ type: "text", text: "Roof fixed." }] };
	const line = { type: "assistant", remoteSourced: true, timestamp: new Date(at).toISOString(), message };
	writeFileSync(join(home, "conversation.jsonl"), JSON.stringify(line));
}

test("following a session shows it as an agent, writes nothing to it, and is over once it rests", async () => {
	conversation("end_turn", Date.now() - 60 * 60_000);
	const { seen, call, reopen } = omp();
	expect(await call({ op: "follow", service: "claude", session: "session_0123456789" })).toStartWith("Following Claude session");
	expect(await seen.ended).toBe("Roof fixed.");
	expect(readFileSync(join(home, "calls"), "utf8")).not.toContain("say ");
	await reopen();
	expect(seen.agents).toBe(1);
});

test("the session someone writes to is read before the ones that were waiting", async () => {
	const through = gate(1);
	const first = Promise.withResolvers<void>();
	const alert = Promise.withResolvers<void>();
	const order: string[] = [];
	const read = (name: string, urgent?: Promise<void>) => through(async () => void order.push(name), urgent);
	const all = [through(() => first.promise), read("a"), read("b"), read("written to", alert.promise)];
	alert.resolve();
	await sleep(1);
	first.resolve();
	await Promise.all(all);
	expect(order).toEqual(["written to", "a", "b"]);
});

test("a followed session shows its conversation, and a message to it is not shown twice", async () => {
	const now = Date.now();
	const line = (type: string, ago: number, message: object) =>
		JSON.stringify({ type, remoteSourced: true, timestamp: new Date(now - ago).toISOString(), perTurnEffort: "medium", message });
	const said = (id: string, ...content: object[]) => ({ id, model: "opus", stop_reason: "tool_use", content });
	const before = [
		line("user", 9000, { content: "Fix the roof" }),
		line("assistant", 8000, said("m1", { type: "text", text: "Climbing up." })),
		line("assistant", 7000, said("m2", { type: "tool_use", name: "Bash", input: { command: "ls" } })),
	];
	writeFileSync(join(home, "conversation.jsonl"), before.join("\n"));
	const { seen, call, close } = omp();
	await call({ op: "follow", service: "claude", session: "session_0123456789" });
	while (!seen.transcript.includes("Climbing up.")) await sleep(20);
	expect(seen.transcript).toContain('"role":"user","content":"Fix the roof"');
	expect(seen.transcript).toContain('"model":"opus:medium"');

	const after = [
		line("user", 100, { content: "And the door" }),
		line("assistant", 50, said("m3", { type: "tool_use", name: "mcp__hub__post_message", input: { text: "Door done." } })),
	];
	writeFileSync(join(home, "conversation.jsonl"), [...before, ...after].join("\n"));
	await seen.write({ text: "And the door" });
	while (!seen.transcript.includes("Door done.")) await sleep(20);
	expect(seen.transcript).not.toContain("And the door");
	expect(seen.transcript.split("Climbing up.")).toHaveLength(2);
	await close();
}, 30_000);

test("a session that was still working when omp closed is followed again when it opens", async () => {
	conversation("tool_use", Date.now());
	const { seen, call, reopen, close } = omp();
	await call({ op: "follow", service: "claude", session: "session_0123456789" });
	await close();
	await reopen();
	expect(seen.agents).toBe(2);
	await close();
});

test("the effort of a Claude session is changed with its own command, and starts no agent", async () => {
	const { seen, call } = omp();
	await call({ op: "effort", service: "claude", session: "session_0123456789", effort: "medium" });
	expect(readFileSync(join(home, "calls"), "utf8")).toBe("say --cloud=session_0123456789 /effort medium\n");
	expect(seen.transcript).toBe("");
});

test("Dot lists names without previews, and separates the last answer from the visible chat", async () => {
	const { call } = omp();
	const list = await call({ service: "dot", op: "list" });
	expect(list).toBe("Available  Atlas  /dot (primary)\nWorking  Review");
	expect(await call({ service: "dot", op: "read" })).toBe("Atlas · idle\n\nEarlier answer\nContinued.");
	const all = await call({ service: "dot", op: "read", session: "Review", all: true });
	expect(all).toBe("Review · idle\n\n08:30 you: First [Read 08:31]\n\n08:32 dot: Earlier answer\nContinued.");
	expect(readFileSync(join(home, "calls"), "utf8")).toBe("");
});

test("a terminal preserves a dash split after its second UTF-8 byte", async () => {
	const command = `
		process.stdin.setRawMode(true);
		process.stdin.once("data", () => process.stdout.write(Buffer.from([0x94, 0x20, 0x42])));
		process.stdout.write(Buffer.from([0x41, 0x20, 0xe2, 0x80]));
	`;
	const screen = new Screen([process.execPath, "-e", command], { cwd: home, env: {} });
	try {
		expect(await screen.until(text => text === "A", 2)).toBe(true);
		screen.type("x");
		expect(await screen.until(text => text.endsWith("B") && text, 2)).toBe("A — B");
	} finally {
		screen.close();
	}
});

test("a Dot send needs a new receipt, ignores the old answer and sends a long paste once", async () => {
	const { seen, call } = omp();
	const text = Array.from({ length: 450 }, (_, i) => `Línea ${i} — ${"entrega completa ".repeat(9)}fin`).join("\n");
	expect(await call({ service: "dot", op: "send", text })).toStartWith("Delivered to Dot Atlas.");
	expect(await seen.ended).toBe("Reply to your message");
	expect(seen.transcript).not.toContain("Earlier answer");
	expect(readFileSync(join(home, "calls"), "utf8")).toBe(`sent to Atlas ${JSON.stringify(text)}\n`);
}, 20_000);

test("a Dot that loses its receipt is never sent the same message again", async () => {
	process.env.FAKE_CODEX = "uncertain";
	const { send } = omp();
	await expect(send("dot", "Atlas")).rejects.toThrow("delivery unconfirmed");
	expect(readFileSync(join(home, "calls"), "utf8")).toBe('sent to Atlas "Fix the roof"\n');
});

test("Dot fails closed on a changed or ambiguous recipient, terminal input and unsupported operations", async () => {
	const { call, send } = omp();
	await expect(send("dot", "At")).rejects.toThrow("exact, unique name");
	process.env.FAKE_CODEX = "duplicate";
	await expect(send("dot", "Atlas")).rejects.toThrow("ambiguous");
	process.env.FAKE_CODEX = "wrong room";
	await expect(call({ service: "dot", op: "send", text: "Hello\x1b[201~\r" })).rejects.toThrow("control sequence");
	await expect(call({ service: "dot", op: "send", text: "/quit" })).rejects.toThrow("plain text");
	await expect(call({ service: "dot", op: "send", model: "other" })).rejects.toThrow("only supports");
	for (const op of ["start", "stop", "effort"]) await expect(call({ service: "dot", op })).rejects.toThrow("only supports");
	await expect(send("dot", "Atlas")).rejects.toThrow("Nothing sent");
	expect(readFileSync(join(home, "calls"), "utf8")).toBe("");
}, 10_000);

test("Dot follow waits for a new answer without replaying private history or sending", async () => {
	process.env.FAKE_CODEX = "follow";
	const { call, seen } = omp();
	expect(await call({ service: "dot", op: "follow" })).toStartWith("Following Dot Atlas.");
	writeFileSync(join(home, "reply"), "A new reply");
	expect(await seen.ended).toBe("A new reply");
	expect(seen.transcript).not.toContain("Earlier answer");
	expect(readFileSync(join(home, "calls"), "utf8")).toBe("");
});

test("Dot resumes from its last observed message, including a reply received while omp was closed", async () => {
	const { call, seen, close, reopen } = omp();
	await call({ service: "dot", op: "follow" });
	await close();
	process.env.FAKE_CODEX = "new reply";
	await reopen();
	expect(await seen.ended).toBe("While you were away");
	expect(readFileSync(join(home, "calls"), "utf8")).toBe("");
});

const THREAD = "0a1b2c3d-1111-4222-8333-444455556666";

test("Codex takes its effort when it starts and with a message, and not on its own", async () => {
	const { seen, call } = omp();
	await call({ op: "start", service: "codex", effort: "low" });
	await seen.ended;
	await call({ op: "send", service: "codex", session: THREAD, effort: "high" });
	await seen.ended;
	await expect(call({ op: "effort", service: "codex", session: THREAD, effort: "low" })).rejects.toThrow("use send with effort");
	const [start, send, ...more] = readFileSync(join(home, "calls"), "utf8").trim().split("\n");
	expect(start).toContain("--effort low");
	expect(send).toContain("resume");
	expect(send).toContain("--effort high");
	expect(more).toEqual([]);
});

test("a followed Codex session shows its conversation with its model and effort", async () => {
	const { seen, call, close } = omp();
	await call({ op: "follow", service: "codex", session: THREAD });
	while (!seen.transcript.includes("Fix the roof")) await sleep(20);
	await close();
	expect(seen.transcript).toContain("Looking at the beams.");
	expect(seen.transcript).toContain('"model":"GPT-6 Sol:high"');
	expect(seen.transcript).not.toContain("Working on the roof.");
}, 30_000);

test("a session that is slow to open does not hold the caller, and its answer still arrives", async () => {
	using timeout = spyOn(Bun, "sleep").mockResolvedValueOnce(undefined);
	const { seen, start } = omp();
	expect(await start("codex")).toStartWith("Codex is still opening its session");
	expect(await seen.ended).toBe("All 12 tests pass.");
	expect(seen.transcript).toContain("Session 0a1b2c3d-1111-4222-8333-444455556666");
});

test("a session that fails after the caller went on fails its agent", async () => {
	process.env.FAKE_CODEX = "signed out";
	using timeout = spyOn(Bun, "sleep").mockResolvedValueOnce(undefined);
	const { seen, start } = omp();
	await start("codex");
	await expect(seen.ended).rejects.toThrow("Not signed in");
});

test("a message that a session refuses tells the caller why and leaves no agent", async () => {
	process.env.FAKE_CLAUDE = "archived";
	const { seen, send } = omp();
	await expect(send("claude", "session_0123456789")).rejects.toThrow("The session is archived");
	expect(seen.closed).toBe(true);
});

test("a session that cannot open tells the caller why and leaves no agent", async () => {
	process.env.FAKE_CLAUDE = "upload";
	const repository = mkdtempSync(join(home, "repo-"));
	Bun.spawnSync(["git", "init", "-q"], { cwd: repository });
	Bun.spawnSync(["git", "remote", "add", "origin", "git@github.com:owner/project.git"], { cwd: repository });
	const { seen, start } = omp();
	await expect(start("claude", repository)).rejects.toThrow("Nothing was started");
	expect(seen.closed).toBe(true);
});
