import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import cloudAgents from "../src/index";

const path = process.env.PATH;
const sleep = Bun.sleep;
let home: string;
let quick: ReturnType<typeof spyOn>;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "peeee-test-"));
	writeFileSync(join(home, "calls"), "");
	Object.assign(process.env, { PATH: `${join(import.meta.dir, "bin")}:${path}`, FAKE_HOME: home, FAKE_CLAUDE: "", FAKE_CODEX: "" });
	quick = spyOn(Bun, "sleep").mockImplementation(time => sleep(Number(time) / 40));
});

afterEach(() => quick.mockRestore());

function omp() {
	const schema: unknown = new Proxy(() => schema, { get: () => schema, apply: () => schema });
	const seen = { ended: Promise.resolve(""), closed: false, transcript: "" };
	let tool!: { execute(...args: unknown[]): Promise<{ content: { text: string }[] }> };
	cloudAgents({ zod: schema, setLabel() {}, registerTool: (made: typeof tool) => (tool = made) } as never);
	const ctx = {
		cwd: home,
		async startAgent(_spec: unknown, run: (agent: object) => Promise<string>) {
			const append = (said: unknown) => (seen.transcript += JSON.stringify(said));
			seen.ended = run({ id: "Fake", signal: new AbortController().signal, append, setActivity() {} });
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
	return { seen, start, send };
}

test("a session that is slow to open does not hold the caller, and its answer still arrives", async () => {
	process.env.FAKE_CODEX = "slow";
	const { seen, start } = omp();
	expect(await start("codex")).toStartWith("Codex is still opening its session");
	expect(await seen.ended).toBe("All 12 tests pass.");
	expect(seen.transcript).toContain("Session 0a1b2c3d-1111-4222-8333-444455556666");
});

test("a session that fails after the caller went on fails its agent", async () => {
	process.env.FAKE_CODEX = "slow and signed out";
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
