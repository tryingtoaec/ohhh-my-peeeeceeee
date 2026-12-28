import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as claude from "../src/claude";
import type { Message } from "../src/cloud";
import * as codex from "../src/codex";

let home: string;
const calls = () => readFileSync(join(home, "calls"), "utf8").trim().split("\n");
const path = process.env.PATH;

const remote = (type: "user" | "assistant", at: string, message: object, extra: object = {}) =>
	JSON.stringify({ type, remoteSourced: true, timestamp: `2026-12-27T10:${at}.000Z`, message, ...extra });
const agent = (id: string, stop: string | null, ...content: object[]) => ({ id, model: "opus", stop_reason: stop, content });

const CONVERSATION = [
	remote("user", "00:00", { content: "Measure the plot" }),
	remote("assistant", "00:05", agent("m1", "tool_use", { type: "text", text: "Measuring." })),
	remote("assistant", "00:06", agent("m1", "tool_use", { type: "tool_use", name: "Bash", input: { command: "ls\npwd" } })),
	remote("user", "00:07", { content: [{ type: "tool_result", content: "plot.xyz" }] }),
	remote("user", "00:08", { content: "a reminder of the program" }, { isMeta: true }),
	remote("assistant", "00:09", agent("m2", "end_turn", { type: "text", text: "It is 196 m2." })),
	remote("assistant", "00:10", { id: "s", model: "<synthetic>", stop_reason: "stop_sequence", content: [{ type: "text", text: "No response requested." }] }),
	JSON.stringify({ type: "user", timestamp: "2026-12-27T12:00:00.000Z", message: { content: "continued on another machine" } }),
].join("\n");

beforeEach(() => {
	home = realpathSync(mkdtempSync(join(tmpdir(), "peeee-test-")));
	writeFileSync(join(home, "calls"), "");
	writeFileSync(join(home, "conversation.jsonl"), CONVERSATION);
	Object.assign(process.env, {
		PATH: `${join(import.meta.dir, "bin")}:${path}`,
		FAKE_HOME: home,
		FAKE_CLAUDE: "",
		FAKE_CODEX: "",
		CLAUDE_CONFIG_DIR: join(home, "config"),
	});
});

const turn = (text: string, extra: object = {}) => ({
	text,
	cwd: home,
	signal: new AbortController().signal,
	opened: () => {},
	said: () => {},
	...extra,
});

function repository(origin: string): string {
	const folder = mkdtempSync(join(home, "repo-"));
	Bun.spawnSync(["git", "init", "-q"], { cwd: folder });
	Bun.spawnSync(["git", "remote", "add", "origin", origin], { cwd: folder });
	return folder;
}

test("a Claude conversation keeps what the session said and drops what the program added", () => {
	const messages = claude.parseTranscript(CONVERSATION);
	expect(messages.map(({ from, text, tools, ended }) => ({ from, text, tools, ended }))).toEqual([
		{ from: "person", text: "Measure the plot", tools: [], ended: false },
		{ from: "agent", text: "Measuring.", tools: ["Bash: ls"], ended: false },
		{ from: "agent", text: "It is 196 m2.", tools: [], ended: true },
	]);
});

test("what a thread of a Claude project posts to the person is something it said", () => {
	const use = (name: string, text: string) => ({ type: "tool_use", name, input: { text } });
	const step = [use("mcp__project__message_thread", "Merge it.\nThen rest."), use("mcp__project__post_message", "It is 196 m2.\nIt slopes.")];
	const [message] = claude.parseTranscript(remote("assistant", "00:01", agent("m1", "tool_use", ...step)));
	expect(message).toMatchObject({ text: "It is 196 m2.\nIt slopes.", tools: ["message thread: Merge it."] });
});

test("the steps of a project thread are told plainly, and closing a turn in silence is not one", () => {
	const [sent, closed] = claude.parseTranscript(
		[
			remote("assistant", "00:01", agent("m1", "tool_use", { type: "tool_use", name: "mcp__hub__message_thread", input: { text: "Go on." } })),
			remote("assistant", "00:02", agent("m2", "tool_use", { type: "tool_use", name: "mcp__hub__no_reply_needed", input: {} })),
		].join("\n"),
	);
	expect(sent).toMatchObject({ tools: ["message thread: Go on."], ended: false });
	expect(closed).toMatchObject({ text: "", tools: [], ended: true });
});

test("an earlier answer is never taken for the answer to a new message", () => {
	const earlier = claude.parseTranscript(CONVERSATION);
	const sentAt = Date.parse("2026-12-27T10:05:00Z");
	const soon = sentAt + 60_000;
	expect(claude.progress("Now the slope", sentAt, earlier, soon).answer).toBeUndefined();
	const asked: Message = { from: "person", text: "Now the slope", tools: [], at: sentAt + 1000, ended: false };
	expect(claude.progress("Now the slope", sentAt, [...earlier, asked], soon).answer).toBeUndefined();
	const reply: Message = { from: "agent", text: "8 %", tools: [], at: sentAt + 9000, ended: true };
	expect(claude.progress("Now the slope", sentAt, [...earlier, asked, reply], soon).answer).toBe("8 %");
	expect(claude.progress("Now the slope", sentAt, [reply], soon).answer).toBe("8 %");
});

test("a session that goes quiet without ending is told as such", () => {
	const at = Date.parse("2026-12-27T10:05:00Z");
	const step: Message = { from: "agent", text: "Building", tools: ["Bash: make"], at, ended: false };
	expect(claude.progress("Build", at - 1000, [step], at + 30 * 60_000).answer).toBeUndefined();
	expect(claude.progress("Build", at - 1000, [step], at + 61 * 60_000).answer).toContain("without ending its turn");
});

test("reading a Claude session types nothing but the export and leaves nothing behind", async () => {
	const { answer, working } = await claude.claude.read("session_0123456789");
	expect({ answer, working }).toEqual({ answer: "It is 196 m2.", working: false });
	const [opened, typed, purged] = calls();
	expect(opened).toBe("open session_0123456789 with nothing");
	expect(typed).toBe("typed /export");
	const folder = purged!.slice("purge ".length);
	expect(await Bun.$`test -e ${folder}`.nothrow().quiet().then(({ exitCode }) => exitCode)).toBe(1);
});

test("a session tied to a repository opens in an empty folder that only knows its name", async () => {
	process.env.FAKE_CLAUDE = "bound";
	expect((await claude.claude.read("session_0123456789")).answer).toBe("It is 196 m2.");
	expect(calls().filter(call => call.startsWith("open"))).toEqual([
		"open session_0123456789 with nothing",
		"open session_0123456789 with https://github.com/owner/project.git",
	]);
});

test("Claude never uploads a folder nor trusts one of the user", async () => {
	const folder = repository("git@github.com:owner/project.git");
	process.env.FAKE_CLAUDE = "upload";
	await expect(claude.claude.run(turn("Fix the roof", { cwd: folder }))).rejects.toThrow("Nothing was started");
	process.env.FAKE_CLAUDE = "trust";
	await expect(claude.claude.run(turn("Fix the roof", { cwd: folder }))).rejects.toThrow("has not been allowed");
});

test("without a repository on GitHub Claude starts away from the folder of the user", async () => {
	const cancel = new AbortController();
	const folder = repository("git@example.com:owner/project.git");
	const run = claude.claude.run(turn("Look it up", { cwd: folder, signal: cancel.signal, opened: () => cancel.abort() }));
	await expect(run).rejects.toThrow();
	expect(calls()[0]).toStartWith("create in ");
	expect(calls()[0]).not.toContain(folder);
});

test("a message that Claude refuses is not taken as sent", async () => {
	await claude.claude.say("session_0123456789", "--keep going");
	expect(calls()).toEqual(["say --cloud=session_0123456789 --keep going"]);
	process.env.FAKE_CLAUDE = "archived";
	await expect(claude.claude.say("session_0123456789", "more")).rejects.toThrow("The session is archived");
});

test("links and ids name a session, other text does not", () => {
	expect(claude.claude.parse("https://claude.ai/code/session_0a1b2c3d4e5f?from=cli&m=0")).toBe("session_0a1b2c3d4e5f");
	expect(claude.claude.parse("cse_0a1b2c3d4e5f")).toBe("session_0a1b2c3d4e5f");
	expect(claude.claude.parse("the last one")).toBeUndefined();
	expect(codex.codex.parse("https://chatgpt.com/codex/0a1b2c3d-1111-4222-8333-444455556666")).toBe("0a1b2c3d-1111-4222-8333-444455556666");
	expect(codex.codex.parse("session_0a1b2c3d4e5f")).toBeUndefined();
});

test("the list of Claude leaves out the sessions that run on a computer", () => {
	const screen = [
		"  Teleport",
		"        Updated  Origin          Session title",
		"  ❯ 1.  19m ago                  Connection test",
		"    2.  2w ago   Remote Control  Local chat",
		"    10. 2mo ago                  3. Walls (packages/walls)",
		"  ↑/↓ to navigate · enter to resume · esc to cancel",
	].join("\n");
	expect(claude.parseList(screen)).toEqual([
		{ updated: "19m ago", title: "Connection test" },
		{ updated: "2mo ago", title: "3. Walls (packages/walls)" },
	]);
});

test("Codex hands over the task and gives its last words", async () => {
	const said: string[] = [];
	let id = "";
	const run = turn("Fix\n--the roof", {
		model: "astra",
		environment: "env1",
		opened: (session: string) => (id = session),
		said: (messages: Message[]) => said.push(...messages.flatMap(({ text, tools }) => [text, ...tools].filter(Boolean))),
	});
	expect(await codex.codex.run(run)).toBe("All 12 tests pass.");
	expect(id).toBe("0a1b2c3d-1111-4222-8333-444455556666");
	expect(said).toEqual(["Looking at it.", "shell: bun test", "All 12 tests pass."]);
	await codex.codex.run(turn("And the door", { session: id, model: "astra" }));
	expect(calls().join("\n")).toBe(
		`exec --cloud --skip-git-repo-check --json --env env1 --model astra - < Fix\n--the roof\nexec resume --cloud --skip-git-repo-check --json ${id} - < And the door`,
	);
});

test("Codex says why it failed", async () => {
	process.env.FAKE_CODEX = "limit";
	await expect(codex.codex.run(turn("Fix the roof"))).rejects.toThrow("You have hit your usage limit");
});

test("Codex is read, written to and stopped through its screen, without updating it", async () => {
	const thread = "0a1b2c3d-1111-4222-8333-444455556666";
	expect(await codex.codex.read(thread)).toMatchObject({
		session: thread,
		working: true,
		effort: "high",
		answer: "Working on the roof.",
		full: "› Fix the roof\n\n• Looking at the beams.\n\n• Working on the roof.",
	});
	await codex.codex.say(thread, "Use tiles\nnot sheets");
	expect(await codex.codex.stop(thread)).toBe("Stopped.");
	const seen = calls();
	expect(seen.filter(call => call.startsWith("update"))).toEqual(Array(3).fill('update answered "\\u001b"'));
	expect(seen).toContain('message "Use tiles\\nnot sheets"');
}, 20_000);

test("the answer of Codex is its last block, whole", () => {
	const screen = [
		"› Check it",
		"• Ran bun test",
		"  └ 12 pass",
		"",
		"• Ready to merge.",
		"",
		"  • Tests: 12 of 12",
		"  Branch clean.",
		"  Worked for 49m 3s • 12:14",
		"",
		"› Ask Codex to do anything",
		"  astra medium · /workspace",
	].join("\n");
	expect(codex.parseScreen(screen).answer).toBe("Ready to merge.\n\n• Tests: 12 of 12\nBranch clean.");
});

test("the list of Codex reads its two views", () => {
	const dense = "  › 28m ago     ☁️  Roof | Review\n    13h ago     ☁️  Set up";
	const comfortable = "  › ☁️  Roof | Review\n    28m ago       ⌁ /workspace\n    ☁️  Set up\n    13h ago       ⌁ /workspace";
	const listed = [
		{ updated: "28m ago", title: "Roof | Review" },
		{ updated: "13h ago", title: "Set up" },
	];
	expect(codex.parseList(dense)).toEqual(listed);
	expect(codex.parseList(comfortable)).toEqual(listed);
});
