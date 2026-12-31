# pi-claude-bridge

A Pi provider that uses a logged-in Claude Code account through the Claude Agent SDK. You keep Pi's terminal interface and tools while Claude Code handles model requests.

Requires Pi 1.5.0 or later.

This bridge is developed here, on its own. Until December 29, 2026 it was Nico Bailon's fork of the bridge in [w-winter/dot314](https://github.com/w-winter/dot314/tree/main/extensions/pi-claude-bridge), which forks [vanillagreen's `@vanillagreen/pi-claude-bridge`](https://github.com/vanillagreencom/kendex/tree/main/pi-extensions/pi-claude-bridge), itself a fork of [Eli Dickinson's `pi-claude-bridge`](https://github.com/elidickinson/pi-claude-bridge). See [Differences from the dot314 bridge](#differences-from-the-dot314-bridge) for what it adds.

## How it works

Pi keeps the terminal, the tools and the conversation history. Claude Code does the thinking. The bridge sits between them as a Pi model provider: it turns each Pi model request into a Claude Code query, and turns Claude Code's reply back into Pi's text, thinking and tool calls.

### The pieces

```
┌─ Pi ──────────────────────────────────────────────────────────────────┐
│                                                                       │
│   Pi's agent loop                  ┌────────────────────────────────┐ │
│   (TUI, tools, history)            │ pi-claude-bridge               │ │
│                                    │ a Pi model provider            │ │
│        model request ─────────────►│                                │ │
│                                    │ · builds the system prompt     │ │
│        text, tool calls ◄──────────│ · pairs each Pi session with   │ │
│                                    │   a Claude Code session        │ │
│                                    │ · offers Pi's tools to Claude  │ │
│                                    │   Code over MCP                │ │
│                                    └───────────────┬────────────────┘ │
└────────────────────────────────────────────────────┼──────────────────┘
                                                     │ Claude Agent SDK
┌─ claude  (Claude Code, a child process) ───────────▼──────────────────┐
│  signed in with your Claude account · its built-in tools are off      │
│  sees Pi's tools as mcp__custom-tools__read, …__bash, …               │
│  keeps its transcript under ~/.claude/projects/                       │
└────────────────────────────────────────────────────┬──────────────────┘
                                                     ▼
                                               Anthropic API
```

### One turn, with a tool call

```
                  Pi                      bridge                 Claude Code
                  │                         │                         │
 your prompt      ├── prompt ──────────────►│                         │
                  │                         ├── start or resume ─────►│
                  │◄── text, thinking ──────┤◄── streamed reply ──────┤
                  │◄── tool call: bash ─────┤◄── MCP call: bash ──────┤ waits
 Pi runs bash     │                         │                         │   ⋮
 (you may steer)  │                         │                         │   ⋮
                  ├── result (+ steer) ────►├── steer, then result ──►│ goes on
                  │◄── final text ──────────┤◄── rest of the reply ───┤
 reply done       │                         │                         │
```

One Claude Code query spans the whole turn. While Pi runs a tool, Claude Code is waiting on that MCP call, so nothing restarts between tool calls. A steering message you send meanwhile goes into the same query just before the tool result, and Claude's very next response sees both.

### How Pi's tools reach Claude

Claude Code's own tools (its Bash, Read, Edit, web tools and so on) are turned off. Claude sees only the tools active in Pi, which the bridge serves from an MCP server named `custom-tools` inside the Pi process. Pi runs every call, so Claude Code never reads or writes your files itself.

```
 Pi tool             served to Claude as                              back in Pi
 ─────────────────   ──────────────────────────────────────────────   ──────────────
 read                mcp__custom-tools__read                          read
 my_tool             mcp__custom-tools__my_tool                       my_tool
 web/fetch page      mcp__custom-tools__web_fetch_page_1a2b3c4d       web/fetch page
                                         └─ unsafe characters → "_", plus a hash
```

- **Names.** A tool whose name uses only letters, digits, `_` and `-`, and fits the API's 128-character limit for the full name, keeps its name. Any other name is served as a cleaned-up, shortened spelling plus an 8-character hash of the original, because Claude Code would rewrite it and the call could never be traced back. Each call maps back to the exact Pi name. A tool keeps its served name for the whole query.
- **Arguments.** Claude sees each tool's own JSON Schema, not a simplified copy. Pi checks the arguments, and a check failure goes back to Claude as the tool result. Argument names Claude Code habitually uses are mapped to Pi's (`file_path` becomes `path`, `old_string`/`new_string` become `oldText`/`newText`). Nothing is added: a `bash` call without a `timeout` runs without one, as Pi's own providers send it.
- **Results.** Claude Code tags every call with its tool_use id, and the bridge answers each call with that call's result only. A call whose arguments were cut off mid-stream is never run.
- **Tools that change mid-turn.** When an extension turns tools on or off during a tool call, the served list changes with it. The tool result is held until Claude Code has re-read the list (at most 2 seconds), so Claude's next request already sees the new tools. A tool that is turned off disappears from the list but still answers a call Claude made before.
- **Slow tools.** Claude Code's per-call timeout and its moving of long calls to the background are both off for Pi's tools. A Pi tool runs until it finishes, you abort it, or its own timeout fires.
- **Tools Claude Code runs itself.** With connectors on, claude.ai connector tools (`mcp__claude_ai_*`) run inside Claude Code. They are not shown as Pi tool calls and are never offered twice under the `custom-tools` prefix. Each connector call is recorded in the Pi session as an audit entry.

### The next turn: resume or rebuild

```
                          your next prompt
                                 │
                                 ▼
          does Claude Code's copy of the conversation still
          match Pi's history?   (checked with a digest)
                                 │
              ┌────── yes ───────┴─────── no ───────┐
              ▼                                     ▼
   ┌──────────────────────┐        ┌───────────────────────────────┐
   │ RESUME               │        │ REBUILD                       │
   │ send only the new    │        │ write Pi's history out as a   │
   │ messages; the prompt │        │ Claude Code transcript, then  │
   │ cache stays warm     │        │ resume from it                │
   └──────────────────────┘        └───────────────────────────────┘
                                    e.g. after /compact or /tree, or
                                    when another model took turns
```

A rebuild keeps as much of Claude Code's own transcript as it can. When that transcript still holds the start of Pi's history with the same content, as it does after you press Esc, the bridge copies those records as they are into the new session and writes only the rest from Pi's history. Claude Code then sends the same request bytes as before, and the prompt cache still covers that part.

The bridge saves which Claude Code session belongs to the Pi session in the Pi session file, so reopening a Pi session resumes the same Claude Code conversation. Every other Claude Code session the bridge starts is deleted once it is no longer used and the Claude Code process writing it has exited; a deletion still pending when Pi exits is finished by the next Pi process. When Pi compacts or rewrites the history during a Pi tool call, the bridge restarts from Pi's new history with the completed tool results. A query that used one of Claude Code's own connectors finishes first, and the next turn uses Pi's new history.

New conversations that start together share the prompt cache. When several start at once in one Pi process (subagents launched together, an extension's parallel calls, with or without a session id) with the same model, settings, system prompt and tools, the first goes at once. Each of the others starts its Claude Code right away but sends its prompt only once the first one's reply has begun, which takes a few seconds and never more than 10. Claude can read a cache entry only after the reply that wrote it has begun, so without the wait each of them would write the same tools and system prompt to the cache again. Resumed conversations and fork requests never wait, and conversations in different Pi processes (a subagent run as its own `pi` process) do not wait for each other.

When their first prompts also open with the same long text, such as one brief followed by each one's own task, the bridge makes them pay for that text about once. A prompt of at least 4,096 characters (about 1,000 tokens) waits 150 ms for others like it (1 s at most if they keep arriving). The bridge then sends one extra request whose prompt is the part they share, marked for the cache, and a short line after it, and once its reply begins it cuts that request off; nothing of it reaches Pi. Each conversation's prompt then goes in two pieces, the shared part and its own task, and reads the shared part from the cache instead of writing it again. Measured on Haiku with three subagents sharing a 60,000-character brief: without this, each wrote 16,460 tokens to the cache and read none; with it, the extra request wrote 16,452 once, each subagent read 16,452 and wrote 8 or 9, and replies came about half a second later (2.6 to 3.9 s instead of 2.2 to 3.3 s). On Opus 5.5, three subagents sharing a 17,000-character brief each read 7,534 tokens and wrote 448. To get this:

- Put the shared part first in every task, the same in every one, character for character, and end it with a line break.
- Launch the tasks together, with the same agent: same model, thinking level, system prompt and tools.
- Run them in the same Pi process, as subagents running inside it are. Separate `pi` processes do not share this.

A lone long prompt only waits the 150 ms and goes as it is, and shorter prompts never wait for this. Prompts that share less than 4,096 characters, or nothing, go as described above. A conversation that starts later, within five minutes, with the same shared part goes in two pieces at once.

A user message with several text pieces goes to Claude Code as those pieces, each a block of its own, instead of one joined string. So a caller can share a cached opening across parallel requests: give each request the same first piece and its own task as the next, and send one request whose prompt is that first piece alone ahead of them; on Claude 4.x models the others then read the opening from the cache. On Opus, Sonnet and Haiku 5.x they do not: Claude Code marks the cache only on a message it sends after the user's text, so the entry ends with that whole prompt, and the bridge sends no cache mark of a caller's own. There, launch the requests together as new conversations and let the bridge share the opening as described above. A message with one text piece is sent as before.

### Fork requests from extensions

An extension can ask a question about the live conversation without adding to it, for example to write a compaction summary from the prompt cache. It calls the model with the session's own `sessionId`, `cacheRetention: "none"` and the request header `x-claude-bridge-fork: 1`, sending Pi's history plus its own last message. A bridge from before this feature treats such a request as a one-shot and runs it apart from the session, without the cache.

```
request with x-claude-bridge-fork: 1
  └─ copy of the session's Claude Code transcript (the rebuild above)
       └─ prompt: the extension's last message → reply → the copy is deleted
the session's own Claude Code conversation is only read, never resumed
```

The copy sends the same request bytes as the conversation, so the reply reads its prompt cache. Requests without the header are unaffected. The pi-cached-compaction extension uses this for its summaries.

## Install

Let Pi clone the repository and install its dependencies:

```bash
pi install git:github.com/NateMateS/pi-claude-bridge
```

If Pi already has the bridge from another address, remove that one first (`pi remove <its address>`): Pi loads every address it lists, and two copies would register the same provider twice.

To work on the bridge, clone it, run `npm install`, and add the folder's path to `packages` in `~/.pi/agent/settings.json`. Pi loads `src/index.ts` directly, so `/reload` picks up edits. To load it for one run, use `pi -e ./src/index.ts`.

A Claude Code login is required. Make `claude` available on `PATH` (`claude.exe` on Windows) or set its executable path below. A login through `apiKeyHelper` in Claude Code's user `settings.json` also needs `provider.settingSources: ["user"]` (see [Settings](#settings)): by default the bridge's Claude Code loads no settings files and never runs the helper.

Before the first request:

- Decide about Extra Usage, which Anthropic also calls usage credits. It is off until you turn it on in your Claude account (a Team's owner does it for the Team), and the bridge goes by that. With it off, Claude refuses requests once your plan is used up. With it on, requests go on and are charged to it, and Pi shows that once. A request Anthropic treats as a third-party app is then charged to it too, even while your plan has room, instead of failing; so is fast mode. Pi shows that once per process, but the bridge does not prevent it: see [Settings](#settings) for the prompt that causes it, or turn Extra Usage off at claude.ai/settings/usage. An Enterprise seat billed by usage has no plan to use up, and gets no such notice.
- Setting `systemPrompt.replacement` in `claude-bridge.json` is recommended (see [Settings](#settings)). Pi 1.5's default main prompt no longer carries the two clauses Anthropic refuses, but a prompt can still pick them up from a context file or an extension.

Claude Opus 5.6 (`pi-claude/claude-opus-5-6`) and Claude Sonnet 5.6 (`pi-claude/claude-sonnet-5-6`) require [Claude Code 2.1.354 or later](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21354). Claude Sonnet 5.5 (`pi-claude/claude-sonnet-5-5`) requires [Claude Code 2.1.284 or later](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21284). Claude Opus 5.5 (`pi-claude/claude-opus-5-5`) requires [Claude Code 2.1.280 or later](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21280). Fable 5.2 (`pi-claude/claude-fable-5-2`) requires [Claude Code 2.1.321 or later](https://code.claude.com/docs/en/model-config#work-with-fable), and Fable 5.1 requires 2.1.255 or later. These requirements apply to an executable chosen through `provider.pathToClaudeCodeExecutable` or found on `PATH`, which takes precedence over the SDK's bundled CLI. Account access and usage-credit requirements still apply.

## Features

- Select Claude models from Pi's model menu, including `pi-claude/claude-opus-5-6`, `pi-claude/claude-sonnet-5-6`, `pi-claude/claude-opus-5-5` and `pi-claude/claude-fable-5-2`.
- Run Pi tool calls during Claude conversations.
- Steer Claude while a Pi tool runs.
- Resume the Claude conversation across Pi turns.
- Configure model effort and forwarded prompt context.
- Follow a Claude login that an outside switcher such as magpie moves between your accounts (see [Using with magpie](#using-with-magpie)).
- Optionally use the Claude account's connectors.

## Settings

The bridge reads `claude-bridge.json` from `~/.pi/agent` and from a trusted project's `.pi/` directory. `PI_CODING_AGENT_DIR` changes the user directory. Run `/pi-claude` to show the provider's current status.

The bridge's `systemPrompt` configuration is independent of `anthropic-oauth-compat`, which continues to read `anthropicOAuthCompat` from `settings.json`.

- `enabled`: register the `pi-claude/*` models; reload required.
- `agentNotices`: `true` tells the agent about each kind of bridge anomaly (an error the bridge wrote, or a problem it recovered from), once per kind per session. The bridge adds the notice to the conversation as a message with your next prompt, and the TUI shows it. Only a session you type into is told: subagents never are, and what a subagent in the same Pi process hit goes to your session, marked as a subagent's. Off by default, and only the user `claude-bridge.json` can turn it on; a project's file cannot. The details are in the bridge logs only when `CLAUDE_BRIDGE_DEBUG=1` is set too.
- `systemPrompt.replacement`: replace Pi's default base instructions in Pi's main agent prompt while retaining Pi's rules and guidelines (Pi's own rules, the selected tools' guidelines and extensions' `promptGuidelines`) and Pi-managed project context and skills. Pi's opening sentence, tool list and documentation pointers are dropped; Claude gets the tools as MCP definitions. When the session supplies its own base (`SYSTEM.md`, `--system-prompt`, an SDK `systemPrompt`, or a pi-subagents agent with `systemPromptMode: replace`), that base is kept: Claude receives the replacement, a blank line, then the complete prompt Pi built. Pi's default base is recognized by Pi 1.5's fixed opening sentence ("You are a coding assistant running inside pi, …"); a `before_agent_start` prompt that puts its own text before Pi's prompt (pi-subagents does, for a child) still has Pi's default base replaced, with the hook's text after the replacement, and one without that sentence at a paragraph start followed by Pi's tool list and documentation section is kept whole the same way. Other system prompts reach Claude unchanged, including those of Pi's compaction and branch summaries and extensions' own model calls, except one that carries Pi's complete default base (an in-process subagent the bridge never saw start, or side chat's copy of Pi's prompt): that base is replaced and the rest of the prompt kept, whatever `preservePiContext` says.
- `systemPrompt.includeModelLine`: prepend `Active model: provider/modelId` to the replacement.
- `systemPrompt.preservePiContext`: retain Pi-managed context after the replacement; defaults to `true`. `false` sends only the replacement in place of Pi's main agent prompt when that prompt has Pi's default base. A session's own base is never dropped, so with `false` it still arrives after the replacement together with its context.
- `provider.fastMode`, `provider.pathToClaudeCodeExecutable`: control how the Claude Code subprocess is launched.
- `provider.forceEffort`, `provider.modelEffortOverrides`: pin a Claude effort for every request or per model. Override keys are bare ids (`claude-opus-4-8`), `pi-claude/<id>` or `*`; values are `low`, `medium`, `high`, `xhigh` or `max`; a per-model entry beats the global force.
- `provider.settingSources`: explicitly load selected filesystem settings from Claude Code. By default, no settings load when connectors are disabled. When connectors are enabled, the bridge loads the user's settings.
- `provider.inheritAnthropicEnv`: `true` passes `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` from the environment to Claude Code, for an intentional gateway or API-key setup. By default the bridge removes them, so an exported variable cannot route subscription requests through another endpoint or credential, and it does not count them as credentials when deciding whether the provider is connected. The same three set in the `env` of Claude Code's user `settings.json`, which a child loads with connectors on or `provider.settingSources` naming `"user"`, are blanked in the child's own settings too, since Claude Code would otherwise apply them over the bridge's environment. Only the user `claude-bridge.json` can set it.
- `provider.accounts` and `provider.accountMode` are no longer read: the bridge uses one Claude login, and a config that still sets them shows one warning. To switch between several Claude subscriptions, see [Using with magpie](#using-with-magpie).
- `provider.switchModelsOnFlag`: what happens when a model's safety classifiers flag a request and Claude Code would move it to a fallback model (Fable or Opus 5.6/5.5 to Opus 4.8 or Opus 5, Sonnet 5.6/5.5 to an earlier Sonnet). By default a Pi session with a UI asks you each time: answer with the fallback model for that turn, switch the chat to it, or stop with the refusal; a session without one (print mode) switches on its own. A host that draws the question itself (Tangent does, in the thread) claims it on Pi's event bus: the bridge emits `pi-claude:refusal-question` with `{ version: 1, sessionId, originalModel, fallbackModel, category, canSwitchChat, signal, claim() }`; calling `claim()` while handling the event returns a function the host later calls with `"answer"`, `"switch-chat"` or `"decline"`, and Pi's own select is not opened. `false` asks, and ends the turn with the refusal where nobody can answer; `true` always switches without asking, as the bridge did before.

Anthropic's check treats a subscription request whose system prompt contains both `custom providers (docs/custom-provider.md)` and `pi packages (docs/packages.md)` as a third-party app: with Extra Usage off, it rejects the request with HTTP 400; with Extra Usage on, it bills the request to Extra Usage. Either clause alone passes, and so do both paths in other wording. Pi's documentation line carried both clauses before Pi 1.5. Pi 1.5's line names `packages (docs/packages.md)` instead, and a request with Pi 1.5's default main prompt and no replacement was accepted. A prompt can still carry both, for example from an `AGENTS.md` or an extension's prompt text. The bridge sends such a request unchanged, and adds a hint to Anthropic's error that names the clauses and the fix. A replacement drops Pi's documentation section from the main prompt.

Example `claude-bridge.json`:

```json
{
  "systemPrompt": {
    "replacement": "You are Claude Code, Anthropic's official CLI for Claude.",
    "includeModelLine": true,
    "preservePiContext": true
  }
}
```

Environment variables:

- `CLAUDE_BRIDGE_STREAM_IDLE_TIMEOUT` (default 90s): how long Claude Code may stay silent during a turn, before or after its first output, while no Pi tool call is outstanding; bare numbers are seconds, `ms`, `s` and `m` suffixes are accepted, `0` disables.
- `CLAUDE_BRIDGE_DEBUG=1`: write the bridge log, the integrity diagnostics and per-query Claude Code CLI logs under the Pi agent directory; `CLAUDE_BRIDGE_DEBUG_PATH` and `CLAUDE_BRIDGE_DIAG_PATH` move the two log files. The bridge log ends each request with one `timing:` JSON line: where the request spent its time, and why it rebuilt the Claude session when it did. Without it, the bridge writes no log and measures nothing. It still writes what it needs to run: the Claude Code session files it builds from Pi history, its own entries in the Pi session file, the Claude Code sessions it has yet to delete in `claude-bridge-retiring/` in the Pi agent directory, and, with connectors on, the connector inventory cache there.

Tool-result integrity problems add a metadata-only `claude-bridge-integrity` entry to the Pi session file, so a lost tool result can be analysed from the session alone. Only some also show a TUI warning: a repaired or interrupted tool result, a tool call Claude Code stopped waiting for, and a failed answer to a mid-turn message.

Maintainer notes and the test suites are in [DEVELOPMENT.md](DEVELOPMENT.md).

## Several Claude accounts, one per session

The bridge uses the login folder `CLAUDE_CONFIG_DIR` names, or Claude Code's default one without it. It reads the variable for each request, so a program that runs Pi can give each session an account of its own, and move a running session to another one between two prompts. The conversation goes along.

A folder alone does not decide which account pays: it can be signed in to another account meanwhile, and Claude Code prefers a token, a key or a cloud provider it finds over the folder's sign-in. To keep a session to one account, also set `CLAUDE_BRIDGE_ACCOUNT` to `<accountUuid>/<organizationUuid>`, from `oauthAccount` in the folder's `.claude.json` (in `~/.claude.json` for the default folder). While it is set:

- Before each prompt the bridge asks Claude Code whose sign-in it is using, and sends only when it is that account's. Otherwise the request ends with an error that says what Claude Code would have used, and nothing is sent. Pi gets the reason as a `claude_account_refused` diagnostic: `other`, `nobody`, `not-the-sign-in`, `unreadable` or `no-answer`.
- Requests go to Anthropic: `ANTHROPIC_BASE_URL` and `ANTHROPIC_CUSTOM_HEADERS` are kept from Claude Code, wherever they are set, and `provider.inheritAnthropicEnv` is not applied. Only settings an organization manages can still change that. Pi's own environment is not touched.

Processes the session starts inherit both variables, so a subagent in a process of its own keeps to the same account.

On Pi's event bus, for the program's own extension:

- `pi-claude:account-check` asks about a folder without sending a prompt. Emit `{ folder, identity? }` (`folder: null` for the default one). The bridge sets `supported: true` on that object before `emit` returns, and `answer`, a promise of `{ ok: true, account: { identity, email, organization } }` or `{ ok: false, reason, message }`. An object without `folder` only asks whether the bridge can do this.
- `pi-claude:usage` reports what Claude says about the plan: `{ provider, model, windows: [{ type, used, resetsAt }] }` with a reply, where `used` is a share from 0 to 1, and `{ provider, model, limitReached: { type, resetsAt } }` when a limit left a request unanswered, before that request ends in Pi.

## Using with magpie

[magpie](https://usemagpie.ai) is a local app and gateway that rewrites coding agents' model settings and can switch Claude Code's login between accounts. It can run next to the bridge.

- **Connect moves Pi off the bridge.** Connecting Pi in magpie's Agents page sets Pi's default model to magpie's own copy of the same Claude model (`magpie/claude/claude-opus-5-5` for `pi-claude/claude-opus-5-5`). New Pi sessions then run Claude through magpie's Claude bridge, without this bridge's sessions, cache handling or `systemPrompt.replacement`. A Pi session that starts on a `magpie/claude/*` model while this bridge has a login shows one notice per Pi process with the `/model` that switches back.
- **To keep Pi on the bridge,** leave Pi disconnected in magpie, or pick a `pi-claude` model again with `/model` after connecting. magpie then leaves Pi's default model alone.
- **Disconnect is the clean exit.** Disconnecting Pi in magpie removes its `magpie` provider and extension from Pi's settings and puts back the default model Pi had before Connect. Picking `pi-claude` again without disconnecting leaves magpie's models in Pi's model list.
- **magpie can move the bridge's Claude login between your accounts.** With more than one Claude account in magpie, it signs Claude Code's own login in to another of them when the one in use is spent. It looks every 5 minutes, every minute while the account in use is near its limit, and on its next one-minute look after a usage-limit refusal shows up in Claude Code's session files (the bridge's included). The bridge starts Claude Code for each request, so the next request runs on the new account. The claude.ai connector list the bridge keeps for a login folder, in memory and on disk, belongs to the account it was read for: once Claude Code's state file names another account, or a request's Claude Code reports one, the bridge stops using the old list and reads the new account's. When a request's Claude Code reports a new account, the bridge also forgets the limit notices it showed for the old one and shows "Pi Claude: the Claude login in ~/.claude is now <email>." once. Conversations go on in the same Claude Code sessions; the first request on the new account reads no prompt cache. A request that hits a usage limit after the switch, before any of its reply showed, is sent again once on the new account.
- **Recommended setup:** leave Pi disconnected in magpie, and tick "Only switch Claude Code's sign-in" under magpie's Claude accounts in its Providers page. magpie then only moves Claude Code's login to the account with room, and its gateway serves no requests on those accounts.
- **Connecting Claude Code in magpie does not reroute the bridge.** Connect writes `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` into the `env` of Claude Code's `settings.json`. The bridge's Claude Code loads that file only with connectors on or `provider.settingSources` naming `"user"`, and then the bridge blanks those keys for its own child, so its requests still go to Anthropic on your login. Set `provider.inheritAnthropicEnv: true` to let them through on purpose.

## Differences from the dot314 bridge

Everything below is what this bridge does and the one in dot314 does not.

**Tool calls**
- Each MCP tool call is claimed by the tool_use id Claude Code tags it with, so a call can never receive another call's result, including across Claude Code's stream retries.
- A tool call cut off mid-stream no longer ends Pi's turn with nothing to run: Claude Code's re-issued call runs in the same turn. A call whose arguments never finished is never executed.
- A stalled stream attempt is replaced by Claude Code's retry instead of mixing into it.
- Every Pi tool is served under a name Claude can call, with its real JSON Schema, and tools an extension activates mid-turn are served too.
- Claude Code does not background or give up on a slow Pi tool call.

**Keeping Claude's session in sync with Pi**
- Before reusing Claude's session, the bridge checks with a digest that it still matches Pi's history, and rebuilds it when Pi rewrote history Claude already holds.
- A rebuild replays redacted thinking correctly, and imports a latest Claude turn whose thinking cannot be replayed as a note of what it said and did.
- Claude Code never resumes a rebuilt session as an interrupted turn, so no "Continue from where you left off." prompt is injected.
- After you press Esc, Claude never sees a "No response requested." reply it did not write. Claude Code adds one when it resumes a session that ends on your message or a tool result, and a rebuilt session never ends that way.
- When `CLAUDE_CONFIG_DIR` names another login folder than before, the conversation goes on there, in a new Claude session if that folder does not have its own.

**System prompt**
- When Anthropic rejects a request as a third-party app (its system prompt carries both `custom providers (docs/custom-provider.md)` and `pi packages (docs/packages.md)`), the error keeps Anthropic's text and adds a hint that names the clauses and the fix (see Settings).
- Under a `systemPrompt.replacement`, Pi's rules and guidelines are kept, and so is a session's own base prompt (`SYSTEM.md`, `--system-prompt`, a pi-subagents agent in replace mode).

**Models**
- Pi's thinking level "off" sends Claude Code disabled thinking; for models that reject it, the option is hidden.
- Opus 5.5 falls back to Opus 4.8 when its safety classifier declines, and every model switch Claude Code makes for safety reasons is announced.

**Operation**
- Pi loads the TypeScript source directly; there is no bundle to rebuild, and `/reload` picks up edits. CI runs the typecheck and unit tests on every push.
- Claude Code children do not inherit `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` unless `provider.inheritAnthropicEnv` is set.
- The debug log rotates, and old Claude Code CLI logs are pruned.
- With `agentNotices` on, the agent is told about bridge anomalies with the next prompt.

The Claude Agent SDK may prepend its own identity text to the system prompt.

## Connectors

Connectors are disabled by default. Set `provider.enableConnectors` in the user `claude-bridge.json`, or set the `CLAUDE_BRIDGE_ENABLE_CONNECTORS` environment variable. Project configuration cannot enable them.

Connector access is read-only by default. For a dedicated process running an approved write, set `CLAUDE_BRIDGE_CONNECTOR_WRITE=allow`; keep `allow` out of persistent `provider.connectorWriteMode` configuration. Use `/pi-claude:connectors` to list the account's connectors.

With connectors enabled, Claude Code loads user settings. An explicit `provider.settingSources` list in `claude-bridge.json` changes that selection. Including project or local settings lets those files affect the subprocess.
