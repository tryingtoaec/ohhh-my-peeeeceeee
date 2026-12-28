<h1 align="center"><img src="assets/cover.webp" alt="ohhh my peeeeceeee. Claude/Codex cloud agents support for omp. No VPS. No game engine. Your agents, on the cloud. O algo."></h1>

**YES. Claude Slopus 6.7 made this. No 3D engine. No code. Just a plugin.**

This is a plugin for [omp](https://github.com/can1357/oh-my-pi) that lets your agents run Claude Code and Codex sessions in Anthropic's and OpenAI's own clouds. You type something like this and go to bed:

> clanker spin up agents on the cloud o algo im turning my pc off lets burn quota.

```sh
omp plugin install github:tryingtoaec/ohhh-my-peeeeceeee
```

ONE COMMAND. Then you restart omp.

## Questions from the replies

**Is this AGI?** There are things worse than that.

**So there is NO GAME ENGINE?** Correct. There is no game either.

**What does "O algo" mean?** Cannot disclose.

**Does it work on Windows?** Idk.

**Are developers cooked?** Everyone got killed and is cooked.

## Functionality fr

|                                                         | Claude Code                             | Codex |
| ------------------------------------------------------- | --------------------------------------- | ----- |
| Start a session                                         | yes                                     | yes   |
| Answer it, also one you started on the web or the phone | yes                                     | yes   |
| Write to it while it works                              | yes, it reads it after its current step | yes   |
| Read all of it without spending anything                | yes                                     | yes   |
| Follow one that already runs as an agent in omp         | yes                                     | yes   |
| List the latest ones                                    | yes, without their ids                  | yes   |
| Stop it                                                 | it is asked to stop                     | yes   |
| Choose its effort                                       | yes, also while it works                | yes, when it starts or with a message |

It can also read and follow the threads of a Claude project, and its coordinator, when you give their session id.

### Talk to your Dot

With Codex 0.180.0 signed in to ChatGPT, ask omp to list your Dots, read one, send a message or follow it. `cloud_agents` takes `service: "dot"` and `op: "list"`, `"read"`, `"send"` or `"follow"`. Omit `session` for the primary Dot or use an exact, unique name from the list.

- `read` shows the latest reply. `all: true` shows the recent messages Codex displayed, not the full archive. Opening a conversation can mark it read.
- `send` takes plain `text`. It checks the recipient and waits for a delivery receipt. If the receipt is missing, **read before trying again**. It never retries a send.
- `follow` waits for the next reply without sending anything. Reopening omp resumes listening, not sending. Cancelling detaches; it doesn't stop work already handed off.

This uses the experimental Dot view in a separate local Codex terminal. No browser, change to your shared server, or model or effort switch. A message is not proof that a cloud task started.

### What you need

omp 19.4.9 or later, `git`, and the programs of the clouds you want, signed in with your plan:

- **Claude Code.** Install [its GitHub app](https://github.com/apps/claude/installations/new) on the repositories it will work on, and run `claude` once in their folder so that it knows them.
- **Codex** 0.175 or later, with [GitHub connected](https://chatgpt.com/codex). To choose its effort, 0.180 or later.

Tried on Linux with omp 19.8, Claude Code 2.1.358 and Codex 0.180.0. On macOS the tests pass and nobody has tried the real thing yet. Windows does not work.

### Good to know

- **It spends your plan.** Each start and each message count like one you typed. Reading, following, listing, changing the effort and stopping Codex do not.
- **A session sees what is on GitHub.** Not your conversation, and not what you did not push. In a folder without a repository there, it starts empty.
- **Nothing of yours is uploaded.** When Claude Code offers to upload the folder instead of cloning it, the plugin says no and tells you what is missing.
- **Where to see it.** omp lists a session above the prompt while it works. When it has answered it leaves that list, and `Alt+A` still shows it. `agent://<id>` talks to it.
- **Cancelling an agent in omp only stops following it.** The session goes on. Ask to stop it.
- **After closing omp**, the sessions go on. The ones that were working come back as agents when you open the same conversation with `omp -c`. For any other, give its id and ask to follow it.

### How it works

It runs the `claude` and `codex` programs that you already have, with your own sign-in. It never reads a password or a token, and it calls no private API.

Neither program has a command to read a cloud session, so the plugin opens it in a hidden terminal, the way you would, and takes the conversation from there. Claude Code does it in an empty folder that is deleted at the end, so your checkout is never touched.

That also means that a new version of either program can change a screen and break something. If it does, please open an issue with the version.

Both companies write their rules for people who use their own plan in an ordinary way. Keep it to your own account and your own work, and read the terms of [Anthropic](https://code.claude.com/docs/en/legal-and-compliance) and [OpenAI](https://openai.com/policies) before you leave many sessions running alone.

### Develop

```sh
bun install
bun run check
bun test
omp plugin link .
```

The tests use fake programs in `test/bin`: they start nothing in any cloud.

This project is not made, endorsed or sponsored by Anthropic, OpenAI or the authors of omp.

[MIT](LICENSE)
