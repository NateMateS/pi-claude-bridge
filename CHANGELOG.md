# Changelog

Notable changes to this bridge, newest first. It has no version numbers yet, so changes are grouped by the date they landed on main (Pacific time). A change that took several days to finish sits under the day it was finished. Each entry says what was wrong or missing, and what the bridge does now. Most entries list the commits behind them. Until December 29, 2026 the bridge lived in another repository, and the numbers `#1` to `#60` in the entries up to that day are that repository's.

## 2026-12-31

### Highlights

- Chats and runs on Claude start on Claude, also when the computer is busy. Before, Pi could start them on another provider you have a key for.

### Fixed

- **On a busy computer Pi could come up on another provider.**
  - **Before:** Pi learned that Claude is signed in from a check that runs beside its own start. When the check ended late, Pi had already picked its model without Claude: the saved default was passed over, and a chat of Claude's that was opened again went on with another provider that has a key, which can cost money. With 16 starts at once, 13 of 192 did.
  - **Now:** the bridge says so with its registration, so Pi knows before it picks a model: none of 576 did. Pi's own check still hides Claude when nobody is signed in, and follows a sign-in or sign-out as before.
  - **Not covered:** a `models.json` with an entry for `pi-claude` that does more than override models, or that holds comments. Pi would end its start over the early word there, so it learns of the login from its own check, as before. Nor a program that makes Pi chats with Pi's SDK and picks their model before the bridge is loaded.

## 2026-12-30

### Highlights

- Claude Opus 5.6 and Claude Sonnet 5.6 are in Pi's model menu.
- The bridge has a home of its own. Install it from `git:github.com/NateMateS/pi-claude-bridge` to keep getting updates.
- A program that runs Pi can keep each session to one Claude account, and nothing is ever sent on another.
- If you turned on extra usage in your Claude account, your chats go on with it once your plan is used up. Pi tells you when Claude starts to charge it.

### Added

- **A session can be kept to one Claude account.**
  - **Before:** a program with several Claude accounts could give a session one of them only by its login folder. If that folder was signed in to somebody else, or a token, a key or a gateway was set, requests went out on whatever Claude Code took, and nothing said so.
  - **Now:** with `CLAUDE_BRIDGE_ACCOUNT` set, the bridge asks Claude Code whose sign-in it is using before each prompt, which takes no request, and sends only when it is that account's. A request it holds back ends with the reason. Other extensions can ask the same about a folder (`pi-claude:account-check`). Without the variable nothing changes. See [Several Claude accounts, one per session](README.md#several-claude-accounts-one-per-session).

- **Other extensions can see how much of the plan is used.**
  - **Before:** Claude Code reports the share used of each usage window with every reply, and the bridge only wrote it to its log. An extension could hear that a limit was hit, but not whether the request was answered all the same.
  - **Now:** `pi-claude:usage` on Pi's event bus carries each window's share and end, and says when a limit left a request unanswered. `pi-claude:rate-limit` is unchanged.

- **Claude Opus 5.6 and Claude Sonnet 5.6 are in Pi's model menu.**
  - **Before:** Anthropic released Claude Opus 5.6 and Claude Sonnet 5.6 on December 21, 2026, and Claude Code 2.1.354 serves them as the default Opus and Sonnet models, but the bridge listed only Opus 5.5 and Sonnet 5.5 as its newest Opus and Sonnet models. Pi's model menu had no `pi-claude/claude-opus-5-6` or `pi-claude/claude-sonnet-5-6`, and the bridge told the user Claude Code offered models it did not list.
  - **Now:** `pi-claude/claude-opus-5-6` is listed ahead of Opus 5.5, and `pi-claude/claude-sonnet-5-6` ahead of Sonnet 5.5, each with a 1M-token context window, 128K maximum output, text and image input, and thinking that cannot be turned off (Pi hides "off" for both, as it does for Opus 5.5 and Sonnet 5.5). Fable moves to Opus 5.6 when overloaded or unavailable, as it did to Opus 5.5 (a refusal's fallback is Claude Code's, per category, and unchanged). The README names Claude Code 2.1.354 as the minimum for both models.

### Changed

- **A limit is named in plain words.**
  - **Before:** the notices and the error of a request a limit stopped used Claude's internal names, and a notice began with a red tag: "[rate-limit] Claude seven_day rate limit hit".
  - **Now:** "Claude's weekly limit is reached. It resets Sat, Jan 2, 2:13 AM." In a session kept to one account, the notice says whose limit it is. The events for other extensions keep Claude's names.

- **The bridge names a reset time the short way.**
  - **Before:** its notices and errors gave the time a limit resets with the year, seconds and a time zone: "Jan 2, 2027, 2:13:34 AM GMT+1".
  - **Now:** they give the day and the time: "Sat, Jan 2, 2:13 AM". Every window ends within a week, and the time is your computer's own.

- **The bridge is developed in a repository of its own.**
  - **Before:** it was a fork that sent its changes to, and took them from, the repository it was forked from. The README's install line named that one.
  - **Now:** the README installs from this repository, and the development docs say that changes are made here and that one from another bridge is taken only on purpose. What the bridge does is unchanged by this. If your Pi lists the bridge under its old address, remove that address and install this one; settings and sessions stay as they are.

- **Extra usage you turned on is used once your plan runs out.**
  - **Before:** the bridge's rule was to end every request charged to extra usage (usage credits) unless `provider.allowUsageCredits` was on. It missed the way Claude Code reports a used-up plan, so such requests were answered with a notice that the limit was hit. For some hours on this day it did end them (#3), and as Claude tells only afterwards, each was paid for and its answer thrown away. Extra usage is off until you turn it on in your Claude account, so the bridge overruled a choice you had made there.
  - **Now:** such a request is answered like any other, and Pi shows once that your plan is used up and when it resets, with the account's email where a session is kept to one of several. `provider.allowUsageCredits` is gone, and one left in a config does nothing. If you want no charges, turn extra usage off at claude.ai/settings/usage: Claude then refuses requests once the plan is used up.
  - **Also:** an error that comes after the plan ran out, such as an overloaded server, is no longer shown as a spent limit, so Pi can send the request again. Other extensions are no longer told to wait (`pi-claude:rate-limit`) for a request that is being answered. And if Claude charges extra usage while your plan still has room, as it does for fast mode or for a prompt it takes for a third-party app's, Pi now shows that once.

## 2026-12-29

### Highlights

- A running conversation can move to another Claude account's login folder without losing a message.

### Fixed

- **The first message after the login folder changed failed.**
  - **Before:** the bridge reads `CLAUDE_CONFIG_DIR` for each request, so a program that runs Pi can give a running conversation another Claude account by naming that account's folder. Claude Code keeps its sessions per folder, though, and the bridge still asked it to resume the session of the old one: the message ended in "No conversation found with session ID". The next message worked, on a conversation written anew.
  - **Now:** when the folder changed and does not have the conversation's session, the bridge writes the conversation there from Pi's history, under a new session id, before the request, and deletes the old folder's session once nothing can still write it. Folders that share one `projects` folder hold the session, and it is resumed as before. While the folder stays the same nothing is checked, so nothing changes for a single login. Thanks to [@NateMateS](https://github.com/NateMateS) for #60.

## 2026-11-10

### Highlights

- Claude Fable 5.2 is in Pi's model menu.
- When Claude's safety check declines a request, Pi asks whether to retry it on another model or stop, and can move the whole chat to that model. A refusal that stands names the model that could answer instead.
- Subagents started together with the same brief use plan usage for that brief about once, instead of once each, on Claude 5 models too and from about 4,096 characters.
- This changelog opens each day with highlights like these and credits the people who contributed a change.
- Typing a file path after `@` no longer quietly sends Claude the whole file, and Claude stops getting "the user hasn't heard from you" nudges in the middle of its work.

### Added

- **A host can draw the flagged-request question itself; Fable falls back to Opus 5.5 when overloaded.**
  - **Before:** the question was always Pi's plain select, which a desktop host shows as a modal over the chat, apart from the failure it is about. Fable's overload fallback was Opus 4.8. A refusal's `claude_refusal` diagnostic could name the fallback model an earlier turn's question offered.
  - **Now:** the bridge first offers the question on Pi's event bus (`pi-claude:refusal-question`); a host that claims it answers it, and the select opens only when none does. Its wording is shorter: "Answer with <fallback>", "Switch chat to <fallback>", "Stop". Fable moves to Opus 5.5 when overloaded or unavailable (a refusal's fallback is Claude Code's, per category, and unchanged). A question belongs to the query that asked it.

- **A refusal that stands says, as data, which model could answer instead.**
  - **Before:** once the user stopped at the question (or nobody could be asked), the turn ended with Claude Code's refusal text alone. A host that wanted to offer the fallback model again had to read it out of that prose, which names no model.
  - **Now:** the error message carries a `claude_refusal` diagnostic with the model that declined, the refusal category and, when Claude Code offered one, the fallback model. A host can then offer "switch the chat to <fallback>" on its failure card. Thanks to [@NateMateS](https://github.com/NateMateS) for #55.

- **The question about a flagged request can keep the chat on the fallback model.**
  - **Before:** the question offered the fallback model for the rest of the turn, or stop. A flagged request stays in the conversation, so the next message to Fable could be declined again, and moving the chat to Opus meant finding it in `/model`.
  - **Now:** a third choice, "Switch this chat to <fallback>", answers the same way and moves Pi's model to the fallback once the turn ends, so the next message reads the cache that answer wrote. The question also says what Stop leaves: editing the message, which takes the flagged request out of the conversation, or retrying. Thanks to [@NateMateS](https://github.com/NateMateS) for #52.

- **A request a safety classifier flags asks before it moves to another model.**
  - **Before:** when Fable, Opus 5.5, Sonnet 5.5 or Opus 5 declined a request twice, Claude Code moved it to a fallback model (Opus 4.8 or Opus 5) on its own, and the bridge only said so afterwards. A refusal that came after part of a reply left that refused text in the reply. A refusal that stood (no fallback model, or `switchModelsOnFlag` off) dropped the Claude session, so the next turn rebuilt it and re-wrote the conversation's prompt cache.
  - **Now:** a Pi session with a UI asks, through Pi's own dialog: continue on the fallback model for this turn, or stop with the refusal. The retry runs inside the same Claude Code request, and the next message goes to the selected model again. A session without a UI still switches on its own, and `provider.switchModelsOnFlag` (`true` always switch, `false` never without asking) chooses otherwise. A refused partial reply Claude Code retracts leaves the Pi reply, and a refusal that stands keeps the session, so the next turn reads the conversation before it from the cache. Thanks to [@NateMateS](https://github.com/NateMateS) for #50.

- **Claude Fable 5.2 is in Pi's model menu.**
  - **Before:** Anthropic released Claude Fable 5.2 today, and Claude Code 2.1.321 serves it, but the bridge listed only Fable 5.1. Pi's model menu had no `pi-claude/claude-fable-5-2`, and the bridge told the user Claude Code offered a model it did not list. The SDK the bridge pins carried Claude Code 2.1.284, so a user without a newer `claude` on `PATH` could not run Fable 5.2 at all.
  - **Now:** `pi-claude/claude-fable-5-2` is listed first and Fable 5.1 second, so a session on 5.1 keeps its model. Fable 5.2 gets the same Opus 4.8 safety fallback as Fable 5.1, Opus 5.5 and Opus 5. The Claude Agent SDK moves from 0.3.284 to 0.3.322, whose bundled CLI is Claude Code 2.1.322. The README names Claude Code 2.1.321 as the minimum for Fable 5.2. Thanks to [@NateMateS](https://github.com/NateMateS) for #49.

- **New conversations whose first prompts open with the same long text pay for that text about once.**
  - **Before:** subagents launched together with one shared brief and their own tasks each wrote the whole brief to the prompt cache and read none of it. The sibling hold only let them share the tools and system prompt, and only when those alone were long enough to cache: through Claude Code on Haiku, three subagents sharing a 60,000-character brief each wrote 16,460 tokens and read 0. Splitting the prompts and sending a warm-up first took an extension, which could not see the bridge's request or the reply's start.
  - **Now:** a new conversation whose prompt holds at least 16,384 characters waits 150 ms (1 s at most) for others of the same group. Those that share an opening of at least that length, cut back to a line break, get one warm-up query of the opening alone, run with exactly their options (same working directory, model, effort, system prompt, tools and environment) under a Claude session of its own that is deleted afterwards. Its first `message_start` releases them with their prompts split into the opening and their own task, and the warm-up is cut off; nothing of it reaches Pi. In the same run the warm-up wrote 16,452 tokens once and each subagent read 16,452 and wrote 8 or 9, with replies about half a second later. A warm-up that fails, ends without a reply, or takes 10 seconds lets them go unsplit. An unrelated prompt among them does not shrink the others' opening. A conversation that starts later with the same opening goes split at once. A rebuild treats the split first prompt in Claude Code's transcript as Pi's single message. Shorter prompts behave as before, with no wait.

### Changed

- **Docs and comments match the flagged-request question as it is.** DEVELOPMENT.md named its third option "Stop here"; it is "Stop". `QueryContext.forgetUserQuestions` sat between `prepareContinuation` and that method's doc comment; it now comes before it. Bridge behavior is unchanged.
- **Prompts that open with the same brief share it from 4,096 characters instead of 16,384.**
  - **Before:** a new conversation's prompt waited for others and shared its opening only from 16,384 characters (about 4,000 tokens), sized as the largest minimum a cached prompt must reach. That minimum applies to the whole prefix the cache entry covers (tools, system prompt, then the opening), and Claude Code's tools and system prompt alone pass it, so subagents sharing a brief of 4,000 to 16,000 characters each wrote it to the cache in full for no reason.
  - **Now:** a prompt of at least 4,096 characters (about 1,000 tokens) waits the 150 ms window, and members that share an opening of that length get the warm-up and read it from the cache. That is about where each extra member's saving outweighs the wait and the warm-up's cost. On Opus 5.5, three subagents sharing a 6,080-character brief each read 4,341 tokens and wrote 446, after a warm-up that wrote 3,430; before, a brief that size was not shared. Shorter prompts still never wait. Nothing else in the sharing changes. Thanks to [@NateMateS](https://github.com/NateMateS) for the suggestion.

- **Changes reach main only through a PR.**
  - **Before:** finished work was fast-forwarded onto main and pushed, so the night's eleven commits showed up with no PR to say what changed or why.
  - **Now:** AGENTS.md says every change goes through a PR that is squash-merged once CI passes, and a local pre-push hook refuses a direct push to main. Bridge behavior is unchanged.

- **Each day in this changelog opens with Highlights, and contributors are credited.**
  - **Before:** a day's section went straight into its Added, Changed, Fixed and Removed entries, so it was hard to see at a glance what a day brought, and nothing said who made a change.
  - **Now:** every day opens with a short `### Highlights` list in plain language, followed by the same per-item sections. An entry for a change made by someone other than the repository's owner ends with `Thanks to [@user](https://github.com/user) for #N.` (or the commit's short hash when there was no PR), and the contributors' existing entries carry it. AGENTS.md describes this format and allows that credit line. Bridge behavior is unchanged.

### Fixed

- **Claude Code no longer adds a mentioned file or a "you've been quiet" reminder to Pi's requests.**
  - **Before:** Claude Code expands a file path after `@` in a prompt itself: it reads the file and adds its contents to the request. A path typed or completed in Pi's editor reached the model as the whole file, which Pi never sent. Through Claude Code 2.1.322 on Haiku 4.5, a codeword planted in a mentioned file came back in the reply. Claude Code also adds "The user hasn't heard from you in a while. As you continue, keep them updated…" to a request after several tool calls with no text, which a server flag turns on for the bridge's requests.
  - **Now:** the bridge sets `CLAUDE_CODE_DISABLE_FILE_MENTIONS=1` and `CLAUDE_CODE_SILENT_TURN_REMINDER=0` for its Claude Code child. With the first, the codeword stayed out. Set to fire after every silent tool call, the reminder appeared with `CLAUDE_CODE_SILENT_TURN_REMINDER=1` and not with `0`. The model still reads a file when it calls Pi's `read` tool.

- **Claude Code's auto memory no longer reaches Pi's requests.**
  - **Before:** the bridge kept Claude Code's `CLAUDE.md` and `AGENTS.md` out, but not its auto memory, which is on by default and loads whatever settings sources a query uses. Every request carried the `MEMORY.md` Claude Code keeps for the checkout (`~/.claude/projects/<project>/memory/`) as a reminder: notes written in Claude Code sessions, for Claude Code, on top of what Pi sends. Through Claude Code 2.1.322 on Haiku 5.5, a codeword planted in that file was in the bridge's request's context.
  - **Now:** the bridge sets `autoMemoryEnabled: false` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` in the child's flag settings, the two switches Claude Code documents. The variable is needed too: Claude Code reads it before the setting, and an inherited `CLAUDE_CODE_DISABLE_AUTO_MEMORY=0` forced auto memory on over the setting alone. With both, the codeword was gone, with or without that inherited value. Only managed (organization) settings can still turn it on. The memory files themselves are left as they are.

- **Subagents that share a brief read it from the cache on Opus, Sonnet and Haiku 5.x too.**
  - **Before:** on 5.x models the warm-up saved nothing. Claude Code moves its cache mark out of the user message there: it sends the environment reminders as a separate message after the user's text and marks only that, so the warm-up's cache entry ended with its whole prompt, and the members, whose brief is followed by their own task, never matched it. Through Claude Code 2.1.322 on Haiku 5.5, three subagents sharing a 20,000-character brief each read only the tools and system prompt (2,276 tokens) and wrote the brief again (6,618); Opus 5.5 sends the same request. Haiku 4.5 was unaffected.
  - **Now:** the warm-up marks the end of the brief itself and adds a short line after it, so its brief ends inside the message as the members' does. Each member then reads it: 8,402 tokens read and 473 written on Haiku 5.5, 7,534 read and 448 written on Opus 5.5 (17,000-character brief), and Haiku 4.5 as before. The members' own prompts carry no mark, so their later turns are unchanged. The mark's lifetime follows the cache Claude Code uses for the members (five minutes under `FORCE_PROMPT_CACHING_5M`, the value of `CLAUDE_CODE_PROMPT_CACHE_TTL` when that is set, else one hour, which the warm-up asks for through `CLAUDE_CODE_PROMPT_CACHE_TTL` so a `promptCacheTtl` setting cannot shorten Claude Code's own marks there), because Anthropic refuses a one-hour mark after a five-minute one. With `DISABLE_PROMPT_CACHING`, or the per-model switch of the members' model family (`DISABLE_PROMPT_CACHING_HAIKU`, `_SONNET`, `_OPUS`, `_FABLE`, `_MYTHOS`), long prompts no longer wait for a warm-up that could not write anything. A warm-up the API refuses lets the members go unsplit as before, and the debug log now names the status and the field.

## 2026-11-09

### Highlights

- Subagents and other requests that start at the same moment share Claude's prompt cache, instead of each paying to write the same text.
- The bridge works alongside magpie: it says when magpie moved a session off the bridge, ignores the gateway magpie writes into Claude Code's settings, and follows a Claude login magpie switches.
- The built-in switching between several Claude accounts is gone; the bridge uses one login, and an outside switcher can move it.
- Compaction and summary requests no longer use the more expensive one-hour cache.

### Added

- **A Pi session that magpie moved off the bridge says so.**
  - **Before:** connecting Pi in [magpie](https://usemagpie.ai) sets Pi's default model to magpie's copy of the same Claude model (`magpie/claude/claude-opus-5-5`). New sessions then ran Claude through magpie's own Claude bridge, without this bridge's sessions, cache handling or `systemPrompt.replacement`, and nothing said so.
  - **Now:** a session that starts on a `magpie/claude/*` model while the bridge has a login shows one notice per Pi process, naming the model and the `/model pi-claude/<id>` that switches back (or `/model` when the bridge does not serve that id). The bridge reads only the model Pi gives it, never magpie's files. The README's new "Using with magpie" section says what Connect does to Pi, how to keep Pi on the bridge, and that Disconnect is the clean exit.
- **A message's text pieces reach Claude Code as separate blocks.**
  - **Before:** the bridge glued every text block of a Pi user message into one string, unless the prompt carried an image. An extension that splits a message into a shared opening and a task of its own, so parallel requests can share the opening's cache, got nothing from it: Anthropic finds an earlier cache entry only at a block boundary, and the glued string has none at the end of the opening. Straight through Claude Code 2.1.322 on Haiku, a warm-up request of the opening alone wrote 46,465 tokens; requests sent as [opening][task] then read all 46,465 and wrote 7-8, while the same text glued into one string read only the 27,432 of the system prompt and wrote 19,040.
  - **Now:** a prompt in which a user message has two or more text blocks with more than whitespace goes as content blocks: each text block its own block with exactly its text, a blank block between the messages of a batch, as image prompts always went. The bridge adds no cache mark; Claude Code marks the last block. Every other prompt goes as the same string as before. Steers and continuations follow the same rule, and a rebuild still keeps the copied prefix of a transcript that holds such a message glued, as an older bridge sent it.

- **New conversations that start together share the prompt cache.**
  - **Before:** several new conversations started at once in one Pi process (pi-subagents children launched together, an extension's parallel calls, with or without a session id) each sent their first request at the same moment. Anthropic makes a cache entry readable only once the reply of the request that wrote it has begun, so each one wrote the same tools and system prompt to the cache in full and read nothing: three children started within 56 ms each wrote about 11,280 tokens and read 0, while a fourth started after them read 6,552.
  - **Now:** the first of a group with the same model, settings, system prompt and tools goes at once. Each later one starts its Claude Code right away but sends its prompt only once the first one's reply has begun, the first one's request has ended, or 10 seconds have passed, so it reads what the first one wrote. Once the first reply has begun, later ones go at once. Resumed and rebuilt conversations, fork requests and requests with `cacheRetention: "none"` never wait, and conversations in different Pi processes do not wait for each other.

### Removed

- **The built-in switching between Claude accounts is gone.**
  - **Before:** `provider.accounts` listed several Claude Code login folders, and `provider.accountMode` chose how a conversation picked one. The bridge kept each conversation on an account, held an account that hit a limit, sent a request that failed before any reply on another account, showed each account's usage in `/pi-claude`, and saved the account with the session. It ran about 800 lines on every request's path, and with accounts configured it switched off Claude Code's own fallback for Claude Fable.
  - **Now:** the bridge uses one Claude login, the folder `CLAUDE_CONFIG_DIR` names or Claude Code's default, exactly as it did without `provider.accounts`. Moving that login between subscriptions is left to an outside switcher such as [magpie](https://usemagpie.ai), which the bridge follows: a usage limit hit just as the login moved is sent again once on the new account. A config that still sets `provider.accounts` or `provider.accountMode` is ignored and shows one warning naming the keys. A session saved with an account resumes from `CLAUDE_CONFIG_DIR`'s folder, or rebuilds if its Claude session is not there. Claude Fable always gets Claude Code's fallback model. The README's "Several Claude accounts" section is gone; "Using with magpie" covers switching accounts.

- **A text block's own cache mark (added earlier the same day) is gone.**
  - **Before:** an extension could put `cacheControl` on a Pi text block, and the bridge sent it as that block's `cache_control`. Claude Code stores the mark with the prompt in its transcript and sends it again, with its original lifetime, in every later request of the session. When Claude Code's cache lifetime changed (usage credits, a model or account switch, a server-side setting), or a later prompt carried a mark too, the API refused every later request of that session (#47).
  - **Now:** the bridge sends text prompts as before the mark existed, and a block's `cacheControl` is ignored. Nothing in Pi or its known extensions set it.

### Fixed

- **A gateway in Claude Code's user settings no longer reroutes the bridge.**
  - **Before:** the bridge removes `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` from its Claude Code child's environment unless `provider.inheritAnthropicEnv` is set. But a child that loads user settings (connectors on, or `provider.settingSources` naming `"user"`) also applies the `env` of Claude Code's `settings.json`, and Claude Code puts that over the environment the bridge passes (checked with Claude Code 2.1.322 and a local fake API). Connecting Claude Code in [magpie](https://usemagpie.ai) writes a gateway URL and key there, so the bridge's requests went through magpie's gateway.
  - **Now:** when user settings load and the variables are not inherited, the bridge reads `settings.json` in the child's own config folder and sets each of those keys it finds to `""` in the child's flag settings, which outrank user settings and which Claude Code reads as unset. The child then talks to Anthropic on its login. A settings file without those keys changes nothing, and `provider.inheritAnthropicEnv: true` still lets them through.

- **The bridge follows a Claude login switched under it.**
  - **Before:** an account switcher outside Pi, such as [magpie](https://usemagpie.ai)'s switch of a spent account, can sign Claude Code's login in to another account between requests or during one. The bridge kept the old account's connector list for the folder, in memory and in its on-disk cache, and declared those claude.ai connectors to the new account's Claude Code, which holds its start for each one. It also kept the rate-limit notices it had shown and said nothing. A request that hit the spent account's usage limit just as the switch happened failed, though the next request would have run on the new account.
  - **Now:** each request reads which account its Claude Code child runs as. The connector list, in memory and on disk, is kept with the account it was read for (on disk only as a digest), and is not used once Claude Code's state file names another account; a new Pi process after a switch reads the new account's. When a request's Claude Code reports a new account, the bridge also deletes that folder's list, forgets the rate-limit notices it showed and shows one notice, "Pi Claude: the Claude login in <folder> is now <email>.". The on-disk connector cache keeps its format and version and gains an optional `login` digest; a host that reads the cache itself and ignores the field still reads it right, but cannot tell accounts apart. Conversations keep resuming their Claude Code sessions in the same folder; only the prompt cache misses once. A request that ends on a usage limit before any of its reply reached Pi, after the folder's login moved to another account since it started, is sent again once on the new account. With the login unchanged, a usage limit ends the request as before. The README's "Using with magpie" section recommends leaving Pi disconnected in magpie and ticking "Only switch Claude Code's sign-in".

- **A request's `cacheRetention` sets its prompt cache.**
  - **Before:** Pi asks for a request's prompt cache with `cacheRetention`, and sends `"none"` with its compaction and branch-summary one-shots, whose cache nothing reads back. The bridge read the option only to decide how long to keep the request's lane, and started every Claude Code child alike, so on a Claude subscription each one-shot was written to the one-hour cache, at twice the input price.
  - **Now:** the query's child gets the matching Claude Code switch: `"none"` sets `DISABLE_PROMPT_CACHING`, `"short"` sets `FORCE_PROMPT_CACHING_5M`, and `"long"` sets `ENABLE_PROMPT_CACHING_1H`. A session's own turns send no `cacheRetention` and keep Claude Code's policy, and a switch the bridge's own process carries still reaches every child. Thanks to [@NateMateS](https://github.com/NateMateS) for #45.

### Changed

- **Unit tests no longer read the developer's Claude Code config.**
  - **Before:** a unit test that left `CLAUDE_CONFIG_DIR` unset resolved Claude Code's default folder under the real home: since the login-switch change each of its queries read `~/.claude.json`, and session files the bridge wrote for such a test went under `~/.claude/projects`.
  - **Now:** `tests/lib/test-env.mjs` points `HOME` at a scratch directory for every unit test process, as it already did for `PI_CODING_AGENT_DIR`. What the tests check is unchanged, and the bridge behaves as before.

## 2026-11-03

### Highlights

- The bridge supports Pi 1.5, and needs Pi 1.5.0 or later; `systemPrompt.replacement` replaces Pi 1.5's default prompt again.
- A login through an API-key helper no longer looks ready when Claude Code would not use it.
- Rewinding or forking a conversation keeps more of it in Claude's prompt cache.

### Fixed

- **`systemPrompt.replacement` replaces Pi 1.5's default prompt again.**
  - **Before:** Pi 1.5 rewrote its default prompt: the opening sentence, the end of its tool list and the last line of its documentation section. The bridge recognizes Pi's default base by that text, so it took Pi 1.5's prompt for a session's own base and put the replacement in front of Pi's whole prompt, Pi's opening sentence, tool list and documentation section included.
  - **Now:** the bridge matches Pi 1.5's text, so the replacement takes the place of Pi's opening sentence, tool list and documentation section again, and side chat's or an in-process subagent's copy of Pi's prompt gets the same treatment. A Pi older than 1.5 is no longer recognized. The README and the third-party-app hint now say that Pi 1.5's own prompt no longer carries the two clauses Anthropic refuses together, and that a context file or an extension can still add them.
- **A rebuild keeps Claude Code's records past a tool call whose input Claude Code normalized.**
  - **Before:** after an abort, a rewind or a fork, the bridge keeps Claude Code's own transcript for the part that matches Pi's history and imports only the rest. Claude Code stores a normalized copy of some tool inputs (a backslash-u escape decoded into the character, for one), and since 2026-10-31 Pi holds the input as the model sent it, so the match ended at the first such call. Everything after it was imported again, and the next request re-cached the conversation from there.
  - **Now:** when Claude Code records the model's input for the session (`wireToolInputs` in its transcript), the match compares Pi's call with that. It still accepts the normalized copy, which older sessions hold.
- **An `apiKeyHelper` login counts only when Claude Code will run it.**
  - **Before:** the bridge counted an `apiKeyHelper` in Claude Code's user `settings.json` as a login and showed its models. Its Claude Code loads no settings files unless connectors are on or `provider.settingSources` lists `"user"`, so Claude Code never ran the helper, and every request failed with "Not logged in". macOS was not affected, because the bridge counts a macOS machine as logged in through the keychain.
  - **Now:** the helper counts only when the bridge's Claude Code loads user settings. The README says to set `provider.settingSources: ["user"]` for such a login.

### Changed

- **The bridge is built and tested against Pi 1.5.0.**
  - **Before:** the tests still ran on Pi 0.86, so they could not see changes Pi 1.5 made.
  - **Now:** the bridge requires Pi 1.5.0 or later, and its tests use Pi 1.5's packages. Pi 1.5 no longer exports TypeBox's `Type` from pi-ai outside extensions, and no longer checks a provider's event stream with its own frame encoder, so the tests import `Type` from `typebox` and check the stream's append-only shape themselves. The bridge behaves as before.

## 2026-10-31

### Highlights

- Files and edits that contain escape sequences come out exactly as Claude wrote them.

### Fixed

- **Pi runs a tool call's input as Claude wrote it, escapes included.**
  - **Before:** Claude Code decodes a string's backslash-u-and-four-hex-digits text into the character before any tool runs, even though the model sent the escape itself, and the bridge handed Pi that decoded copy. A call meant to write such an escape wrote the raw character, often an invisible one, and an edit naming a line that spells one never matched.
  - **Now:** the bridge gives Pi the input as the model sent it: Claude Code's record of the API response on each assistant message (`wire_tool_inputs`, not in the SDK's types), else the call's own streamed JSON once it parses whole, else the decoded copy as before. Claude Code's `tools/call` still carries the decoded copy, so the bridge still matches each call by that one. Thanks to [@NateMateS](https://github.com/NateMateS) for #41.

## 2026-10-27

### Highlights

- Bridge requests no longer use up a plan's 5-hour limit faster than Claude Code's own terminal app does.

### Fixed

- **Bridge requests use a plan's 5-hour limit at the normal rate.**
  - **Before:** the Agent SDK labeled every Claude Code process the bridge started as an SDK app (`sdk-ts`). Several independent A/B tests show requests under that label using a plan's 5-hour window about 1.6 to 2.9 times as fast as the same tokens from Claude Code's terminal app. The weekly limit was reported unaffected.
  - **Now:** the bridge labels its Claude Code processes `pi-claude-bridge` (`CLAUDE_CODE_ENTRYPOINT`), its own name rather than another client's. The same tests measured labels outside Claude Code's SDK list at the terminal app's rate. A label inherited from a parent Claude Code session is still replaced.
  - Claude Code hides only SDK-labeled sessions from its terminal `/resume` list, so bridge sessions now appear there when you run `claude --resume` in the same folder.
  - Claude Code also skipped its background memory consolidation ("auto-dream") for SDK labels only, so the bridge now turns it off in the settings it passes. Otherwise a server-side switch could start a consolidation agent that spends plan usage after a run of bridge sessions. (`95d0705`)

## 2026-10-25

### Highlights

- Scripts Claude writes for a tool to run, such as a workflow script, arrive intact instead of getting lost.
- About 900 lines of unused code are gone; behavior is unchanged.

### Removed

- **Code nothing called, and comments that told stories instead of rules.** About 900 lines are gone, and the bridge behaves exactly as before.
  - `src/prompt-context.ts`, which was meant to forward `APPEND_SYSTEM.md` and prompt-hook text to Claude Code, was never wired in; the skills-block extraction in `src/skills.ts` had no caller; and the deny-every-tool hook lost its only user when the account probe went away. Their tests went with them. (`f5ea715`)
  - Eighteen test files had their own copy of the fake Claude Code's MCP connection, and five their own polling helpers; they now share `connectMcpClient`, `tick` and `waitFor` from `tests/lib/stream-harness.mjs`. (`928c4b5`)
  - Source comments in 11 files keep each fact about how Claude Code, the SDK, Pi or the Anthropic API behaves, and each invariant, and drop the measurement notes, bug history, notes about other apps, and links to files that don't exist. Only comments changed. (`bdbebbe`)

### Fixed

- **Claude puts code a tool needs into the tool call, where it arrives intact.**
  - **Before:** through Claude Code, a Claude 5 model's text written after a tool call in the same turn reaches Pi only as the server's summary, so a script written there for a tool to read (a pi-subagents ```` ```js workflow ```` block, for example) was lost, and the call failed.
  - **Now:** the Pi tool server's MCP instructions tell Claude that prose after a tool call can arrive summarized without code blocks, and to put anything a tool must read in that call's arguments. The text is fixed, so it costs one cache refresh when the bridge updates and nothing after.

## 2026-10-24

### Highlights

- With several Claude accounts, a new conversation starts on the one with the most usage left.
- A conversation that moved to a backup account can move back once its cache has expired anyway.

### Added

- **A conversation that moved to another Claude account can move back.**
  - **Before:** once a limit moved a conversation to another account, it stayed there for good, so in `primary-first` mode the backup account kept doing the main work long after the first account's limit had reset.
  - **Now:** after an hour without a reply, when Claude's prompt cache has expired anyway, the conversation's next message picks an account the way a new conversation does, so moving costs nothing.

- **Several Claude accounts now fill up evenly by default.**
  - **Before:** every new conversation started on the first listed account, so it hit its limits while the others sat unused.
  - **Now:** a new conversation starts on the ready account with the most of its 5-hour and weekly limits left, as Claude Code last reported them. `"accountMode": "primary-first"` keeps the old order, leaving later accounts free as a backup. `/pi-claude` shows how much of each limit every account has used, and it and the account-switch notices name limits in words ("its weekly limit", not "its seven_day limit"). Reading that usage no longer makes Claude Code scan the last seven days of transcripts on every request.

## 2026-10-23

### Highlights

- You can list several Claude accounts, and a conversation moves to the next one when its account hits a limit.
- A reply no longer starts with leftover text from an attempt Claude Code cut off and retried, and no false warning is raised for that retry.
- A tool that asks Claude something mid-run no longer hangs, and Pi no longer runs a tool call Claude Code had already rejected.
- Claude Code's session files are about a third smaller.

### Added

- **Switching between several Claude accounts, built in.**
  - **Before:** the bridge could move a request to another Claude account only if a separate companion extension supplied the accounts and decided between them, and none was available.
  - **Now:** list your accounts' Claude Code login folders under `provider.accounts` in the user `claude-bridge.json`. Each conversation stays on its account (the prompt cache belongs to one account) until that account hits a limit; then the request goes to the next ready account and a notice says which limit was hit and when it resets. New conversations go back to the first account once its limit resets. `/pi-claude` lists the accounts and which ones are waiting.

### Fixed

- **A retried response no longer raises a false bridge warning.**
  - **Before:** when a response stream broke while Claude was still writing a tool call, Claude Code dropped that response and asked again, which is normal recovery. The bridge still counted it as an anomaly, so the agent was told that tool calls had been cut off and dropped.
  - **Now:** the bridge treats a response Claude Code retries as expected cleanup. A response that finishes with every tool call cut off is still reported.

- **A tool that asks Claude something in its own Pi session no longer hangs.**
  - **Before:** while Pi ran a tool, a model request the tool made in the same session (with the session's history so far, up to the tool call) was taken as the reply to that tool call. It joined the running query, which was waiting on that tool, so both hung and the tool's question showed up in the main reply.
  - **Now:** a request that carries a running tool call without its result runs as a query of its own, answers the tool, and leaves the main conversation alone.

- **Pi no longer runs a tool call Claude Code already rejected.**
  - **Before:** since 2.1.307, when Claude writes tool arguments that are not valid JSON, Claude Code answers the call with an error itself and asks Claude to try again. The bridge still handed Pi that call, with Claude Code's placeholder as its arguments. Pi ran it, and Pi's history kept a result Claude never saw.
  - **Now:** a call Claude Code answers before handing it to Pi is dropped from Pi's reply, and the reply goes on with Claude's next attempt.

- **A reply no longer starts with the text of a response Claude Code cut off and asked for again.**
  - **Before:** when a response stream broke before any block was finished, Claude Code closed the half-written text and thinking itself and then asked again. The bridge took that close as a finished response, so Pi's reply kept the cut-off text, or thinking with no signature, in front of the real answer.
  - **Now:** a response counts as finished only when the API says how it stopped, so the cut-off attempt is dropped and Pi gets only the retried answer.

- **Claude Code session files no longer carry a copy of every API request.**
  - **Before:** Claude Code 2.1.308 and later write each request they send into the session file. In a real bridge session these records were about a third of the file, and every resume, fork and transcript copy had to read past them.
  - **Now:** the bridge turns that logging off for the Claude Code processes it starts.

## 2026-10-22

### Highlights

- An extension's compaction summary, and the first turn after Esc, read the conversation from Claude's prompt cache in more cases instead of sending it all again.

### Fixed

- **A fork request reads the prompt cache when a Pi extension changes the system prompt.**
  - **Before:** an extension's fork request (such as a cached compaction summary) carries Pi's system prompt as Pi stores it. When a `before_agent_start` handler had changed the prompt for the session's turns, the fork rendered a different system prompt from the one Claude Code cached, so the request read only Claude Code's own opening block and wrote the whole conversation again (3,117 of 511k tokens read in a real session).
  - **Now:** the fork sends the system prompt the session's latest query sent, so it reads the session's cache.

- **A fork or rebuild keeps reading the prompt cache past a mid-run compaction.**
  - **Before:** when Pi compacted while a query ran, the bridge restarted the query with a prompt of its own asking Claude to continue the turn. Pi never holds that prompt, so a later fork or rebuild stopped copying Claude Code's transcript there and imported the rest of the run from Pi's history. Claude Code had put its reminders into that part of the request, so the import differed from it and the request read nothing from the cache past the system prompt.
  - **Now:** the bridge's own prompt, and the records Claude Code wrote after it, come along with the copy, which runs on through the turn. The same holds for the prompt that continues a turn after Pi retries a failed reply.

- **A fork request made during a Pi session's first run copies that run's conversation.**
  - **Before:** the bridge records which Claude Code session a Pi session uses only when its first query ends. A fork request sent while that query still ran, such as a compaction summary Pi starts mid-run, found nothing to copy, imported Pi's history, and read nothing from the cache.
  - **Now:** the fork copies from the session the running query started, so it reads that run's cache.

- **A fork or rebuild keeps reading the prompt cache past a long failed tool result.**
  - **Before:** Claude Code stores a failed tool result over 11,024 characters as its first and last 5,000 with a `[N characters truncated]` marker between them. The bridge compared Pi's whole text with that record, so the copied prefix ended there and everything after it was rebuilt from Pi's history. A compaction summary in a 500k-token session read 8% from the cache, against 100% for the turn before it.
  - **Now:** the bridge cuts a failed result the way Claude Code 2.1.308 does before comparing, so the copy runs past it and the request reads the cache.

## 2026-10-21

### Highlights

- Extensions can ask about the live conversation from its prompt cache, without adding to it.
- When Claude fails partway through a task, Pi's retry continues the task instead of stopping without a word.
- Rate-limit pop-ups show once instead of once per session or request, and a spent limit is reported as the limit.
- Claude's short progress notes between tool calls show as normal text, not inside the reasoning block.

### Added

- **An extension can ask about the live conversation from its prompt cache without adding to it.**
  - **Before:** an extension's one-off request about the conversation, such as a compaction summary, ran as a new Claude Code conversation. It re-sent the whole history uncached, and a request that carried the session's own id would have been taken for the session's next turn.
  - **Now:** a request with the header `x-claude-bridge-fork: 1` runs on a copy of the session's Claude Code transcript, made the way a rebuild copies it, so it reads the conversation's prompt cache. The session's own conversation is only read, and the copy is deleted when the request ends. Requests without the header are routed as before.
- **Pi now sees which cache lifetime Claude Code wrote.**
  - **Before:** usage reported the cache write as one number.
  - **Now:** usage also carries `cacheWrite1h`, the part written to the 1-hour cache, as Pi's own Anthropic provider reports it. Claude Code uses the 1-hour cache on a subscription within plan usage and the 5-minute cache otherwise, so an extension can tell how long the conversation stays cached.

### Fixed

- **Pi's retry after a failure while Claude answers tool results now continues the turn.**
  - **Before:** when Claude Code failed after taking tool results (an overloaded API, a dropped connection, a stalled stream), Pi got a retryable error and retried. The retry sent the same history ending in those results, no query was left to answer them, and the bridge ended the turn with an empty reply, so the agent stopped mid-task without a word.
  - **Now:** the retry starts a query that continues from the tool results, with a short note telling Claude its previous reply failed and not to repeat a call whose result it has. The note reaches Claude once however many times Pi retries, and the next turn resumes the session as usual.
- **Claude Code hanging after its answer no longer turns the answer into an error.**
  - **Before:** the bridge ended a request only when Claude Code ended its query. A child that hung while shutting down after its answer kept the request open until the 90-second idle timeout, which then replaced the answer, or a usage-limit error, with a retryable stall error, so Pi ran the finished turn again.
  - **Now:** Claude Code's result ends the turn. If the child has not ended the query 5 seconds later, the bridge closes it and finishes with what the result said. A message you sent during that answer is answered once the stuck child is gone.
- **A spent usage limit is reported as the limit even when Claude Code then fails some other way.**
  - **Before:** without an account router, Claude Code's rejection for a spent limit only showed a pop-up. If the request then ended with another error, such as "API Error: Connection error.", Pi showed that error, which doesn't mention the limit, and Pi's auto-retry retried it against a limit that resets in hours.
  - **Now:** Pi gets "Claude usage quota exceeded: the five_hour limit is spent, resets …", followed by the other error in parentheses, and does not retry it. Claude Code's own limit message is shown as before, and a request Claude Code recovers from completes normally.
- **A rate-limit pop-up shows once, not once per running session or per request.**
  - **Before:** every Claude Code child reports the account's rate-limit state itself, so several Pi sessions or subagents running at once each showed the same warning or limit pop-up, and a session past 80 % of a limit showed the warning again on every request.
  - **Now:** the bridge shows a pop-up once for each limit state (its kind, limit and reset time) for the whole Pi process, and again when that state changes, such as the next window's warning. Extensions still get the `pi-claude:rate-limit` event from every stream.
- **Claude's progress notes between tool calls show as text, not as reasoning.**
  - **Before:** Claude 5 models (Opus 5.5, Sonnet 5.5, Fable 5.1) send the short notes they write to the user between tool calls as thinking blocks of their own. The bridge passed them to Pi as thinking, so the notes appeared inside the reasoning block, or not at all while Pi hid thinking.
  - **Now:** the bridge reads each block's kind from its signature, the same marker Claude Code uses, and gives Pi a progress note as text that keeps the signature. Reasoning stays thinking. A thinking block's kind is known only when it ends, so the bridge shows a block once it ends, and a block that grows past 1,000 characters (well past the longest note seen, 585) as thinking from then on, as it streams. Short reasoning therefore appears whole when it ends instead of word by word. When a session is rebuilt or copied, the note goes back to Claude Code exactly as Claude Code recorded it, so the prompt cache still holds. Another provider in the same Pi session reads the note as plain text.

## 2026-10-16

### Highlights

- Long `bash` commands, such as builds and test runs, are no longer killed after two minutes.
- A copy of a session file no longer mixes its turns into the original session.
- Pi started from inside Claude Code works normally, and the commands Pi runs no longer see a bridge setting.
- Sessions with large tool outputs, or a failed tool result with an image, keep working and stay cached after Esc.

### Fixed

- **A session no longer resumes turns another process added to its Claude Code transcript.**
  - **Before:** the bridge checked only that Pi's history still matched what it had sent, never the transcript itself. When something else added turns to it (a second Pi running the same session file, `claude --resume` on the bridge's session, or a copied session file before the fix below), the next turn resumed the transcript and Claude took those turns for its own history.
  - **Now:** each turn records where its reply left the transcript. When a prompt or a reply was added after that point, the bridge copies the part that matches Pi's history into a new Claude Code session and leaves the file to whoever wrote it. Sessions saved before this change start the check after their next reply.
- **A copy of a Pi session file no longer writes into, or deletes, the original session's Claude Code transcript.**
  - **Before:** a copied session file, such as one a replay harness runs or a backup opened in Pi, carries the original's session id and the bridge's markers. The bridge took it for the original: it resumed the original's Claude Code transcript and added the copy's turns to it, which the original then resumed as its own history, and a rebuild in the copy deleted that transcript.
  - **Now:** the marker records the session file it was written to. A copy opened from another file treats the original's transcript like a fork treats its parent's: its first rebuild copies the matching part into a session of its own, and the original's file is never resumed, rewritten or removed. Sessions saved before this change carry no file name and keep the old behavior.
- **A rebuild keeps the prompt cache past a large tool output.**
  - **Before:** Claude Code saves a Pi tool output over its size limit (about 50 KB, the most Pi's `bash` returns) to a file and shows Claude a 2 KB preview naming it. A rebuild after Esc or `/tree` couldn't match that record to Pi's full output, so it stopped copying Claude Code's transcript there and re-sent everything after it uncached. About 3% of sessions had such an output.
  - **Now:** the record matches when what Claude Code received is exactly Pi's result, and the copy goes on past it. Claude keeps the preview it saw, as before the rebuild; the saved file goes with the old session.
- **Pi started from inside Claude Code no longer runs its Claude Code child as nested in that session, and the bridge no longer changes the environment of the commands Pi runs.**
  - **Before:** the child inherited the variables a Claude Code session sets for its commands (`CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, its session id, its effort). With those set, the child ran under the CLI entrypoint instead of the SDK's, as if nested in the parent, and Claude Code resolved its login another way. Separately, the bridge set `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` on Pi's own process, so every command Pi ran saw it, and a `claude` started from Pi's `bash` skipped its update checks.
  - **Now:** the child gets none of the parent session's variables, and the traffic setting goes to the child only. Logins and gateway settings (`CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_USE_*`) pass through as before.
- **A rebuilt session no longer fails every turn when a failed tool result held an image.**
  - **Before:** a rebuild wrote a failed Pi tool result into Claude Code's transcript with its images, for example a script that showed a screenshot and then failed. The API refuses a failed tool result that holds anything but text, so every request in that session failed with a 400 until the next rebuild left the result out.
  - **Now:** a rebuild writes a failed result's text only, the same way Claude Code stores a failed result it received live, where Claude never saw the image either.
- **A long `bash` command is no longer killed after two minutes.**
  - **Before:** the bridge added `timeout: 120` to every `bash` call Claude made without a timeout. Pi's `bash` tool has no default timeout and its schema says so, so Claude wrote long builds and test runs expecting none, and Pi stopped them at 120 seconds without Claude knowing why.
  - **Now:** a `bash` call reaches Pi with exactly the arguments Claude sent. A session started before this change reads its prompt cache only up to its first old `bash` call on its next rebuild, because Pi's history holds the added timeout and Claude Code's transcript does not.

## 2026-10-15

### Highlights

- Pi's context size is right for turns where Claude made several calls, so long sessions no longer compact early.

### Fixed

- **A turn that takes several Claude calls no longer counts its context once per call.**
  - **Before:** when one Pi reply took several Claude requests, because Claude Code ran a claude.ai connector or `ToolSearch` call itself or a steer was replayed after the reply, the bridge reported the sum of every request's tokens on it. Pi reads a reply's usage as the size of the context that request saw, so its context figure, its threshold compaction and its overflow check counted the same context once per request: two requests over a 56k-token context read as 112k, and a long session compacted early.
  - **Now:** the reply reports its latest request alone, whose prompt already holds the earlier requests and their replies. Pi's session token totals no longer include the earlier requests (the debug log's `usage:` lines still list each one); Pi's cost is unchanged, since the bridge's models cost nothing there. Thanks to [@NateMateS](https://github.com/NateMateS) for #27.

## 2026-10-14

### Highlights

- Old Claude Code session files no longer pile up on disk; the bridge deletes the ones it no longer needs, even after Pi exits.
- On Windows, the Claude Code you installed is used instead of the copy bundled with the SDK.
- Filing a bug report from a session no longer costs that session its prompt cache.

### Fixed

- **A Pi session that isn't saved no longer leaves its Claude Code transcripts behind.**
  - **Before:** a session Pi keeps only in memory, such as a `pi -p --no-session` one-shot, ends with nothing left to resume its Claude Code session from, yet the transcript stayed under `~/.claude/projects` until Claude Code's own cleanup, 30 days by default. On one machine, an app that runs its helper agents as such one-shots left 283 transcripts, 1.2 GB, in four days.
  - **Now:** when such a session ends (quit, `/new` or `/resume`), the bridge deletes the Claude Code session its record names, and any a `/reload` or an in-memory `/fork` of it named before. It waits until the queries and Claude Code processes that write them have exited, and Pi waits for that before it exits, so a one-shot ends a moment later than before. A forked session's copy of its parent's session is left to the parent. Thanks to [@NateMateS](https://github.com/NateMateS) for `5938bd7`.
- **Claude Code transcripts the bridge stops using are deleted, also when Pi exits or is killed first.**
  - **Before:** the bridge moved a conversation to a new Claude Code session in several places and forgot the old one: after a query whose Claude Code process failed, an account retry, or a turn on another account; a subagent-shaped request answered as a one-shot; Pi's compaction and branch-summary requests; and, when a saved session ended, every session but the one its file resumes. Each transcript stayed under `~/.claude/projects` until Claude Code's own cleanup, 30 days by default. A deletion still waiting for Claude Code to exit was lost when Pi exited first, as `pi -p` does as soon as its run ends. Together with the unsaved sessions above, these came to 2.76 GB in five days on one machine.
  - **Now:** the bridge names each Claude Code session it starts and keeps track of every one until it deletes it or the Pi session file can resume it. A session no conversation uses any more is deleted once the queries and Claude Code processes that could write it have exited. A deletion that hasn't happened when Pi exits is written down under the Pi agent directory, and the next Pi process finishes it once the old one and its Claude Code processes are gone. A saved Pi session's sessions are written down only once the bridge gives them up, so a killed Pi never costs the next one the session its file resumes. Thanks to [@NateMateS](https://github.com/NateMateS) for `1847846`.
- **A bug report filed from a session no longer costs that session its prompt cache.**
  - **Before:** Pi's bug-report summary, or an extension's one-shot, sent under a live session's id with `cacheRetention: "none"`, ran in the session's own lane when the session's record was owed a rebuild (after an Esc, for example) or when the one-shot carried the session's whole history. When it finished, the bridge dropped the session's record with it, so the session's next turn imported its whole history into a new Claude Code session, uncached.
  - **Now:** such a one-shot always runs as a query of its own, and the session's record and Claude Code session are left as they were. Thanks to [@NateMateS](https://github.com/NateMateS) for `29efb10`.
- **On Windows, the bridge runs the Claude Code you installed instead of the SDK's bundled copy.**
  - **Before:** the bridge looked for a file named `claude` in each `PATH` directory. Claude Code installs `claude.exe` on Windows, so the lookup never found it, and every query ran the CLI bundled with the agent SDK (2.1.284 with SDK 0.3.284) whatever version was installed. Where npm had put its extensionless sh shim on `PATH`, the bridge picked that instead, and the spawn failed with `ENOENT`.
  - **Now:** on Windows the bridge looks for `claude.exe`, so an installed Claude Code takes precedence over the bundled one, as the README says. Thanks to [@NateMateS](https://github.com/NateMateS) for `33a5063`.

## 2026-10-12

### Highlights

- A forked session or subagent reuses its parent's prompt cache instead of sending the whole history again.
- The first turn after Esc stays cached in sessions with screenshots.

### Added

- **A forked session copies its parent's Claude Code transcript instead of re-sending the whole history.**
  - **Before:** a forked subagent, or a Pi `/fork`, started with its parent's history but never with its parent's Claude Code session, so its first request re-sent that history uncached. In the last week that was 105 forks and about 20M tokens.
  - **Now:** the fork's first turn copies the part of the parent's transcript that matches its history into a session of its own, as the Esc rebuild does, also when the fork runs in another directory such as a worktree. The parent's transcript is only read: the parent may still be writing it. The fork reads the parent's prompt cache only when it sends the same tools, because tools come first in what Claude caches.

### Fixed

- **The first turn after Esc reads the prompt cache again in sessions with screenshots or a mistyped tool name.**
  - **Before:** after Esc the bridge copies Claude Code's own transcript into a new session, but it stopped copying at two kinds of records. One was a large image Claude Code had stored re-encoded, such as a PNG screenshot kept as JPEG at the same size: since yesterday's change, only images Claude Code said it had scaled were let through. The other was a call to a tool name that doesn't exist, which Claude Code answers itself and Pi never sees. Everything after that point was re-sent uncached.
  - **Now:** an image matches when the file Claude Code saved it to holds exactly Pi's image, so a re-encoded or scaled screenshot is copied and an image Pi really replaced is still imported. Each rebuild carries those saved files into the new session, because deleting the old session deletes them, so the check still holds after the next Esc. Calls Claude Code answered itself, and their results, are copied with the rest of its reply.

## 2026-10-11

### Highlights

- The bridge stops a run as soon as Claude Code starts charging usage credits instead of your plan, unless you allow it.
- You're told when Claude Code offers a model the bridge doesn't list yet.
- A tool that changes Claude's instructions mid-run takes effect right away.
- A very large conversation that stalls asks you to `/compact`, instead of rebuilding itself over and over and filling the disk.

### Added

- **The bridge stops a run once Claude Code charges usage credits instead of your plan.**
  - **Before:** when the plan limit ran out and usage credits were on, Claude Code kept going on credits, and the bridge only passed on rate-limit warnings, so a long tool-calling run could spend credits on every request without saying so.
  - **Now:** the first request Claude Code reports as charged to usage credits ends its query with a billing error Pi does not retry. That request is already paid; no further ones are sent. `provider.allowUsageCredits: true` in the user `claude-bridge.json` turns this off.
- **A model Claude Code offers but the bridge doesn't list is reported.** Once per Pi process, the bridge asks Claude Code which models the account can use and shows a notice naming any Claude model missing from the bridge's list, the way Haiku 5.5 was missing until it was added by hand.

### Removed

- **Host-resumed turns.** The option let an app that runs the bridge in its own host, not Pi, continue a turn after that host restarted mid-turn. Pi never set it, and this fork runs only under Pi, so the extra request path, its rebuild mark, and the marker on the extension's API object are gone. The 2026-10-09 entry's claim that Pi writes no system messages after a turn's input was wrong: Pi records a mid-run prompt or tool change after the turn's tool results. So that fix stays, and its comments and tests now describe Pi's case.

### Fixed

- **A system prompt change made during a tool call now reaches Claude.**
  - **Before:** Pi rebuilds its system prompt before every model call, so a tool that turns tools on or off changes the prompt in the middle of a run. The bridge sent such a change as a note only with the next prompt, but that prompt starts after the turn's reply, so the note was never sent and the Claude Code session kept its old instructions.
  - **Now:** the note goes to Claude with the tool results it arrives with, right where Pi holds the change, and the system prompt stays the same so the prompt cache still reads. A rebuild after Esc keeps that result as Claude Code stored it and does not send the note twice.

- **A rebuild no longer keeps an old image after Pi replaced it in a tool result.**
  - **Before:** when a rebuild copied Claude Code's transcript, it matched each tool result's images by position only, so an image Pi had since replaced with another one stayed as Claude saw it first.
  - **Now:** an image must match Pi's in data and media type, or the rebuild imports Pi's. An image that Claude Code scaled still matches by position: its stored bytes were never Pi's, and its note says it scaled them, so the cache read after Esc stays.

- **A conversation that Claude Code can't answer in time no longer rebuilds itself over and over.**
  - **Before:** when Claude Code sent nothing back within the 90-second idle limit, the bridge ended the request with a retryable error and copied the whole conversation into a new Claude Code session for the next attempt. A very large conversation (one report: 247 MB of Pi history with 147 screenshots) stalled the same way every time, so each prompt cost four full rebuilds: Pi's three auto-retries plus the original. Each rebuild also left the replaced session file on disk for good, because the stopped Claude Code process might still be writing it. One user ended up with 1.8 GB of copies of the same 133 MB session.
  - **Now:** when a request rebuilt after a stall gets no response from the API either, the bridge ends it with an error Pi does not retry, telling you to `/compact` first. A replaced session file is deleted once every Claude Code process that could still write it has exited.

## 2026-10-10

### Highlights

- Claude Haiku 5.5 is in Pi's model menu.
- Editing AGENTS.md, changing tools mid-session, and the first turn after Esc no longer re-send the whole conversation uncached.
- A turn keeps going after Pi compacts on "Prompt is too long", instead of stopping.
- A subagent working in a worktree is told its own working directory.

### Added

- **Claude Haiku 5.5** (`pi-claude/claude-haiku-5-5`) is now in Pi's model menu, above Haiku 4.5.
  - Claude Code serves it and Pi 1.1.0 lists it, but the bridge only offers models on its own list, so it was missing. Older Pi versions without it get the bridge's own metadata: 1M context, 128K output, text and images, xhigh and max effort, and no off or minimal thinking.

### Fixed

- **A change to Pi's system prompt no longer re-sends the whole conversation uncached.**
  - **Before:** every query sent Claude Code Pi's current system prompt. When it changed mid-session (a subagent stage with a new output path, an extension that edits its tool descriptions, an edited AGENTS.md after `/reload`), the next request matched the cache only through the tool list and re-sent everything after it. On Oct 9–10 that cost 2.3M uncached tokens, up to 400k at a time.
  - **Now:** a Claude Code session keeps the system prompt it started with. Pi records each later change as a system message, and the bridge sends it to Claude as a note before the next message, the way Pi's own Anthropic provider sends it, naming only the sections the bridge actually sends. A change only to Pi's tool list, which Claude gets as tool definitions anyway, sends nothing. Sessions started before this keep the old behavior until their next full rebuild or a new session.
- **The first turn after Esc reads the prompt cache again.**
  - **Before:** after an Esc the bridge copies Claude Code's own transcript into a new session, but it stopped copying at the first record it couldn't match to Pi's history. That happened at any message sent while Claude was working (a subagent notice, or something typed mid-turn), at any tool result with an image, at a failed tool's output that began or ended with whitespace, and at thinking an older Pi display extension had relabelled. Everything after that point was rewritten from Pi's copy, and the next request re-sent the whole conversation uncached. On Oct 9–10 that cost 200k–450k uncached tokens per Esc in long sessions.
  - **Now:** each of those matches the way Claude Code stored it: a queued message against Pi's user message, an image by its place (Claude Code re-encodes it and adds a note naming the saved file), a failed result trimmed as Claude Code trims it, and thinking by its signature. Replayed on the 13 rebuilds from those two days, 12 copy all but the aborted turn, and a live probe reads the full cache on the turn after Esc.
- **Ending a session no longer leaves a Claude Code process waiting forever.**
  - **Before:** a tool batch whose every result says `terminate` (pi-subagents' `structured_output`, for example) ends Pi's run while Claude Code still waits for those results. If the session then ended (`/new`, `/resume`, `/reload`, or a foreground subagent closing), Pi had no run to cancel and the bridge dropped the query without closing it, so its Claude Code process kept running until Pi exited. An RPC reload during a reply did the same once that reply asked for a tool.
  - **Now:** when a session ends, the bridge closes each of its queries that is waiting on Pi. A reply that is still streaming finishes, and its query closes if the reply ends at a tool call.

- **A turn continues after Pi compacts on "Prompt is too long".**
  - **Before:** when a tool result pushed Claude's request over the context limit, the query ended with the overflow error. Pi then compacted and retried the turn from that tool result, but with no query left to deliver it to, the bridge treated it as a result from a cancelled call and ended the turn with nothing. The agent stopped right after the compaction.
  - **Now:** a retry that follows Pi replacing the history of an ended query starts a new query on the compacted history, with the same instruction a running query gets when its history is replaced: continue from the results above without repeating finished tool calls.

- **A limit or rejection notice shows once, as the error, on a single Claude login.**
  - **Before:** without managed accounts, Claude Code's own notice ("You've hit your limit · resets 5pm") streamed as Claude's reply, then the error repeated the same text. Because the notice counted as model output, a model-fallback extension saw a turn that had already answered and did not switch models.
  - **Now:** the notice is held as failure details on every attempt, as managed accounts already did, so the turn ends with one error carrying the text and no reply.

- **A foreground subagent in a worktree is told its own working directory.**
  - **Before:** Pi does not tell a provider which directory a request belongs to, so the bridge started Claude Code in the Pi process's directory. pi-subagents runs a foreground child (`async: false`) inside the parent's process, so a child working in a worktree or another `cwd` had its Claude Code started in the parent's checkout. Claude Code's first prompt then told the model "Primary working directory" was the parent's checkout while Pi's prompt named the worktree. The bridge also saved that directory with the session, so reopening the child rebuilt Claude's session from scratch.
  - **Now:** the bridge records each Pi session's directory when the session starts and starts that session's Claude Code there. It also reads that directory's `.pi/claude-bridge.json`, so a child in a trusted worktree uses the worktree's project settings rather than the parent checkout's. Pi itself and async subagents, which run in their own directory, see no change.

## 2026-10-09

### Highlights

- Apps that run the bridge outside Pi get the first prompt of each conversation through to Claude. Pi sees no change.

### Fixed

- **The first prompt of a conversation in a durable host reaches Claude as the prompt.**
  - **Before:** a host that records each system prompt or tool change as a system message in the conversation writes one right after the input that starts a turn. The bridge took the last message as the input, so the first query of every conversation sent Claude a placeholder `[continue]` prompt with your text only as history, and told the agent about an `empty_prompt` anomaly, which it then repeated to you.
  - **Now:** the bridge looks past those system messages wherever it reads the end of the conversation: the prompt, resuming a session, checking Claude's last reply, a tool result whose query is gone, a resumed turn, and choosing the request's lane. Pi writes no such messages, so nothing changes in Pi.

## 2026-10-07

### Highlights

- An app that runs the bridge outside Pi can continue a turn after it restarts. Pi sees no change.

### Added

- **A host that restarts mid-turn can continue the turn.**
  - **Before:** an app that runs the bridge inside its own durable host, rather than in Pi, could restart while Claude waited for a tool result. The query that made the call died with the host, so the request carrying the result took the orphaned-result path, and the turn ended with an empty reply after you approved the tool.
  - **Now:** such a host marks that request as a resumed turn. The bridge rebuilds Claude's session under a new id from the whole conversation, tool results included, and asks Claude to continue from those results without repeating the calls. The turn gets a real reply, and the next prompt resumes the session warm. Pi never marks a request this way, so nothing changes in Pi.

## 2026-10-05

### Highlights

- Subagents whose instructions add to Pi's default prompt, such as `delegate`, work on Claude models again instead of being refused as a third-party app.
- Subagents that run inside Pi's own process, and side chat, work on Claude models again for the same reason.

### Fixed

- **A subagent whose prompt adds to Pi's default one was refused as a third-party app.**
  - **Before:** the replacement looked for Pi's default prompt only at the very start. pi-subagents puts its child instructions in front of Pi's prompt, so for an agent with `systemPromptMode: append` (the `delegate` agent) the bridge kept Pi's prompt whole, documentation line included, and Anthropic answered every request with "Third-party apps now draw from your extra usage".
  - **Now:** Pi's default base is also recognized behind a hook's leading text, when Pi's opening sentence starts a paragraph, Pi's tool list comes right after it, and Pi's documentation section follows. The replacement takes the place of Pi's opening, tools and docs as usual, and the hook's text follows the replacement. (`a5f65a8`)
- **An in-process subagent or side chat on Pi's default prompt was refused as a third-party app.**
  - **Before:** the replacement applied only to sessions the bridge saw start. A subagent run in-process (`async: false`) does not load the bridge, and side chat sends a copy of Pi's prompt, so both went out with Pi's documentation line and every request was refused.
  - **Now:** any prompt that carries Pi's complete default base has that base replaced, and the rest of the prompt is kept, even with `preservePiContext: false`. Prompts without Pi's base, like Pi's summaries and extensions' own calls, are still sent unchanged. (`98b3927`)

## 2026-10-04

### Highlights

- After you press Esc, Claude no longer sees, or repeats, a "No response requested." reply it never wrote, and a message you resend reaches it once, not twice.

### Fixed

- **After an Esc, Claude saw a "No response requested." reply it never wrote.**
  - **Before:** Pi drops a reply cut off by Esc, so the rebuild that follows left your unanswered message, or the aborted tool's result, last in Claude Code's transcript. Claude Code resumes such a transcript by inserting a synthetic "No response requested." reply. Claude read it as its own and now and then answered a later prompt with that exact line. When you resent a message after an Esc, Claude also got it twice, once before the fake reply and once after.
  - **Now:** everything after Claude's last real reply goes in the prompt, with Claude Code's own `[Request interrupted by user]` where the reply was cut off. A rebuild that still ends on a tool result gets a placeholder that Claude Code leaves out of the request, so the result and your next message reach Claude together, as Pi's own Anthropic provider sends them. (`094dcfe`)

## 2026-10-03

### Highlights

- A message that starts with a slash, such as `/review this`, reaches Claude as text instead of running as a Claude Code command.
- Bridge notices go to the session you're typing in, not to subagents.

### Changed

- **Agent notices went to subagents too.**
  - **Before:** with `agentNotices` on, every Pi session whose requests hit an anomaly was told, subagents included. A subagent read a bridge notice in the middle of its task, while the session you were talking to never heard about it.
  - **Now:** only a session you type into is told. Pi reports where each prompt came from, and a subagent's prompts never come from a person typing in a UI, whether it runs in-process, in the background or in a Herdr pane. Anomalies from subagents running in the same Pi process are passed on to your session, marked "In a subagent", once per kind. A subagent in another process is never told; its anomalies are in the bridge logs.

### Fixed

- **A prompt that started with a slash ran as a Claude Code command.**
  - **Before:** Pi runs its own slash commands and passes anything else on as text, but Claude Code then read text like `/review this` as one of its own commands: it ran that command, and the message never reached Claude. The fix for a mid-turn message that starts with a slash added a "(Sent while you were working.)" line to get it through.
  - **Now:** the bridge marks any message with a text part that starts with `/` as written by the client (`client_composed`), and Claude Code passes it to Claude as written, for a new prompt and for a message sent mid-turn alike. The added line is gone. Other messages go out as before, because the mark also skips Claude Code's per-turn reminders for that turn.
- **A rebuild could replay a reply whose thinking was cut off.**
  - **Before:** the API rejects a request whose latest reply has thinking that differs from what it returned, so a rebuild replaces such a reply with a note when it is the latest. Since rebuilds started copying Claude Code's own records, that check could be skipped: an earlier rebuild had imported the reply with its cut-off thinking dropped (allowed while a later reply followed it), and after `/tree` made it the latest reply, the next rebuild copied that version as it was.
  - **Now:** the copy stops before the trailing replies the import has to replace, so they always get the note.

## 2026-10-02

### Highlights

- Claude Code's own `CLAUDE.md` files are no longer added on top of Pi's instructions.
- A large file write shows progress as it's written, instead of looking stuck for minutes.
- A file path pasted while Claude works reaches Claude right away.
- The turn after Esc reads much more of the conversation from the prompt cache.

### Fixed

- **Claude Code added its own instruction files to Pi's.**
  - **Before:** with connectors on, the bridge loads Claude Code's user settings, and Claude Code then also added `~/.claude/CLAUDE.md` to every request: a file written for Claude Code, not for Pi, on top of the context files Pi already sends. Opting into project settings with `provider.settingSources` also added the checkout's `CLAUDE.md`, `CLAUDE.local.md` and `.claude/rules`, repeating what Pi sends.
  - **Now:** the bridge tells Claude Code to skip those files (`claudeMdExcludes`), so Pi's system prompt is the only source of instructions whatever settings load. Settings such as connectors still load as before.
- **A message sent while Claude worked was held back when it started with a slash.**
  - **Before:** Claude Code reads a queued message whose last part is text starting with `/` as a slash command and holds it until the turn ends. A file path pasted mid-turn, such as `/tmp/screenshot.png`, never reached the turn it was sent into.
  - **Now:** the bridge adds a short "(Sent while you were working.)" line after such a message, so Claude sees it at the next tool result like any other. Other messages go through unchanged.
- **A large write looked stuck for minutes.**
  - **Before:** the API held back each tool argument until Claude finished writing it. A write showed only its path while the file content was generated, with nothing arriving but keepalive pings, and then the whole content landed at once. A 130 KB file meant about five minutes of no visible progress, long enough that it looked hung and got cancelled.
  - **Now:** the bridge starts Claude Code with `CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING=1`, so arguments stream as they are written and Pi's tool display shows the file grow. In a 4 KB test write with Opus, the longest gap between pieces of content dropped from 10 seconds to about one.
- **A rebuild after Esc kept less of Claude Code's session than it could.**
  - **Before:** the rebuild copies Claude Code's own records for the start of the conversation that matches Pi's history, and stopped at the first thinking block that ended in whitespace. Claude often ends a thinking block with a blank line, and Pi can keep the block without it: a Pi extension that labels thinking for display trims the text. In one real session the copy stopped after 78 of 305 messages, and the next request read 19% from the prompt cache.
  - **Now:** a thinking block matches when its signature is the same and Pi's text differs only by that trailing whitespace. The signature is the API's identity for the block, and the copy keeps Claude Code's text, which is what Claude saw. Replayed on that session, the copy reaches 98 of 305 messages. A block without a signature still has to match exactly.
- **The same copy also stopped at a tool call that printed nothing.**
  - **Before:** when a Pi tool returned only whitespace, Claude Code stored the result as `(<tool> completed with no output)`, and the rebuild compared that note with Pi's whitespace, so the copy stopped there. In the same session it stopped after 98 of 305 messages.
  - **Now:** the rebuild applies Claude Code's own rule to Pi's result before it compares them: a successful result that is empty or only whitespace becomes that note, named after the call. A failed result, or one with an image, is compared as before. Replayed on that session, the copy reaches 182 of 305 messages.
- **The same copy also stopped at a prompt the bridge built from several Pi messages.**
  - **Before:** when Pi holds several user messages in a row, such as two notices from an extension, the bridge sends them to Claude Code as one prompt joined with a blank line, and Claude Code stores one record. The rebuild compared that record with each Pi message alone, so the copy stopped there. In the same session it stopped after 182 of 305 messages.
  - **Now:** one prompt record also matches Pi's whole run of user messages when it equals them joined the way the bridge joins them. Messages in another order, a missing one, or only part of the run still end the copy. Replayed on that session, the copy reaches 304 of 305 messages; the last one is the reply that Esc cut off, for which a rebuild writes nothing.

## 2026-10-01

### Highlights

- The turn after Esc reads the conversation from Claude's prompt cache instead of paying for all of it again.
- `/reload` keeps the warm session instead of starting cold.
- The debug log shows where a slow turn spent its time.

### Added

- **Request timing in the debug log.**
  - **Before:** the debug log could not say where a slow turn spent its time. Its lines name the module copy, not the request, so concurrent requests mixed; it recorded no durations; and it did not say why a turn rebuilt the Claude session instead of resuming it.
  - **Now:** with `CLAUDE_BRIDGE_DEBUG=1`, each Pi request writes one `timing:` JSON line when it ends. The line names the request's lane, kind (a new query, tool results for a live query, or tool results after the query ended), model, message count and outcome. It gives the time from the request's start to each step that happened: the session sync, starting the query, Claude Code's first message and first stream event, the first text Pi received, and the end of the turn. For tool results it also times their release to Claude Code, its answer and its next message.
  - It also records the event-loop delay, CPU and memory around the request, and the time spent writing a rebuilt session, saving the session marker, computing history digests and writing the debug log.
  - When a turn does not resume the session, the `timing:` line and the `syncResult:` line say why, as a short cause, plus the reason the session was marked for rebuild when it was (an abort, an idle timeout, Pi replacing the history, and so on).
  - Without the debug setting nothing is measured.

### Changed

- **Fewer repeated usage lines in the debug log.**
  - **Before:** about half of the `usage:` lines repeated the counters of the line before, because Anthropic reports a message's usage again when nothing changed.
  - **Now:** a `usage:` line that repeats the previous one of the same request is left out, and the request's `timing:` line counts how many were. Usage itself is counted as before.

### Fixed

- **A rebuild after Esc re-sent the whole conversation to the prompt cache.**
  - **Before:** the prompt after an Esc (and any other rebuild of the same account's Claude session) wrote Pi's history out as a new Claude Code transcript. Claude Code's own requests had carried content that never reaches Pi: attachments rendered as system reminders in the first message, after prompts and inside tool results, plus tool results in the form the tool call returned them. The rebuilt session's first request therefore differed from the previous one at its first message, and the prompt cache covered only the system prompt and tools. In real sessions that was 31% cache with 98k tokens written at 182 messages, and 16% with 246k written at 359 messages, where a resumed turn reads 99-100% from cache. It also made the API drop earlier thinking.
  - **Now:** the bridge finds the longest start of Pi's history that Claude Code's old transcript holds with the same content. It copies those records into the new session as Claude Code wrote them, using the SDK's session fork, and imports from Pi only the messages after them. After an Esc during a tool call, that copied part reaches the end of the last request Claude Code sent, so the next request reads it from the cache. When nothing matches, or the old transcript is missing or unreadable, the rebuild imports all of Pi's history as before. The debug log's `Case 4` and `syncResult:` lines, and the `timing:` line's `sync.forked`, show how many of Pi's messages came from the fork.

- **`/reload` threw away the warm Claude session.**
  - **Before:** the prompt after a `/reload` rebuilt Claude's session from scratch under a new session id, with a cold prompt cache. The bridge restored its session record from Pi's saved marker only when Pi started or resumed a session, and a reload drops the record. In one real session that wrote 192k tokens to the prompt cache and took about 10 s to the first token.
  - **Now:** after a `/reload` the bridge restores the record from the marker, as after a Pi restart, and the next prompt resumes the warm session when Pi's history still matches it. It still rebuilds into a new session when the checks fail, and when a Claude Code process may still be writing the session at the reload: a query was still running (RPC and print mode can reload mid-response), or one was just stopped (Esc, an idle timeout) and its process had not exited yet.

## 2026-09-30

### Highlights

- The bridge no longer files bug reports on its own; reporting a bug is your call.
- With `agentNotices` on, the agent is told when the bridge hit a problem it would otherwise never see.
- The debug log no longer holds your text or tool output.
- When Anthropic rejects a request as a third-party app, the error says how to fix it, and the bridge no longer blocks such requests itself.
- The bridge loads about six times faster, so Pi starts and `/reload`s sooner.

### Added

- **A fix hint on Anthropic's third-party-app rejection.**
  - **Before:** Anthropic's error said "Third-party apps now draw from your extra usage … Add more at claude.ai/settings/usage", which points at buying Extra Usage instead of the real fix.
  - **Now:** the error keeps Anthropic's text and adds a fixed hint. The hint names Pi's two documentation clauses and says to set `systemPrompt.replacement` in the user `claude-bridge.json`. An extension that copies Pi's full prompt into its own model call has to send its own prompt instead.
  - The hint is fixed text with no paths or other values in it, so it never makes Pi retry or compact on the error.
  - When a reply to a mid-turn message is rejected this way, the warning shows the whole hint after its short excerpt. (`d13aaf7`, `72f6603`, `e8add1e`)
- **Agent notices:** with `agentNotices: true` in the user `claude-bridge.json`, the agent now hears about bridge anomalies it would otherwise never see.
  - That means an error the bridge wrote, or a problem the bridge recovered from on its own, such as a dropped mid-turn message or a tool call left without a result.
  - Each kind is told once per Pi session. The notice goes with your next prompt as a message in the conversation, and is shown in the TUI. Repeats are not told again.
  - Normal cleanup is not told. That covers a cancelled request, a max-tokens stop and a restart on compacted history. Errors reported by the API or Claude Code aren't told either.
  - It is off by default, and a project's `claude-bridge.json` cannot turn it on. `CLAUDE_BRIDGE_DEBUG=1` does not turn it on or off: it keeps the details in the bridge logs, and the notice says where they are, or that they were not recorded.
  - The bridge never sends a message or starts a turn of its own. (`13ff322`, `05a6999`, `13480a9`, `58e3d64`, `cd58ad8`)
- **Versions in the debug log:** it now records what wrote it.
  - When the bridge loads, one line gives the bridge commit, the Pi version and the Node version.
  - Another line gives Claude Code's version the first time a query reports it, and again whenever it changes. (`0946b32`)

### Changed

- **The bridge loads about six times faster.**
  - **Before:** loading the bridge took about 0.45 s on every Pi start, every `/reload` and every subagent child. Nearly all of that went to Pi's loader trying each of the bridge's 166 internal imports as a `.js` file before falling back to the `.ts` file.
  - **Now:** the internal imports name the `.ts` file, and the load takes about 0.07 s. On Pi 0.99.2, a warm start went from 442 ms to 71 ms and a `/reload` from 423 ms to 14 ms. The first start after a pull that changes every file went from 848 ms to 441 ms. These are medians measured while other work kept the machine busy, so absolute times on an idle machine are lower.
  - `npm run check:imports` keeps a `.js` internal import from coming back.
- **Three TUI warnings removed:** they needed nothing from you.
  - The three were parked early tool results, the stream idle timeout (Pi already shows the turn's error), and tool calls that never reached Pi.
  - With agent notices on, the agent is told about each one instead. (`45bd6c7`)

### Removed

- **The incident system**, which builds of this fork carried from 2026-09-28 to 2026-09-30. It included:
  - error texts ending in "(incident bi-…)";
  - a `claude_bridge_incident` tool in every session;
  - `/pi-claude incidents`;
  - the `incidents.repo` setting;
  - GitHub issues that the agent filed.

  Reporting a bug is your call, not the bridge's.
  - **What you see by default:** an error that ends the turn, and a few TUI warnings, such as a rate limit, a repaired or interrupted tool result, or a session file problem.
  - **What stays out of the TUI:** tool-call errors the bridge returns to Claude as the call's result, and problems the bridge recovers from on its own. Agent notices tell the agent about them (see Added), and `CLAUDE_BRIDGE_DEBUG=1` records them in the local logs.

  An `incidents` key left in `claude-bridge.json` is ignored. (`89f090d`)
- **The third-party-app refusal**, added 2026-09-29.
  - **What it did:** the bridge refused any request whose system prompt carried both clauses of Pi's documentation line, `custom providers (docs/custom-provider.md)` and `pi packages (docs/packages.md)`, before Claude Code started. In debug mode, the agent was told about each refusal.
  - **Why it is gone:** some setups send such requests on purpose and make them acceptable their own way, and for them every refusal was a false block.
  - **What replaces it:** the bridge sends every request as it is. The README now requires Extra Usage turned off and `systemPrompt.replacement` set. With Extra Usage off, Anthropic rejects a third-party-app request itself with HTTP 400, and the bridge adds a fix hint to that error (see Added). (`de58c87`)

### Fixed

- **Anthropic's third-party-app rejection rotated accounts.**
  - **Before:** its text mentions extra usage, so the bridge took it for a rate limit. With managed account profiles, the request moved to the next profile, which rejected it the same way, and each profile it tried had a rate limit recorded against it.
  - **Now:** the request ends on the first profile with Anthropic's error. The rejection follows the system prompt, not the account. (`89aaa75`)
- **Pi could run a call from a dropped attempt.**
  - **Before:** Pi could run a tool call from a response attempt that Claude Code had thrown away. When Claude Code retries a response, it aborts the attempt's tools and never uses their results. The bridge, though, kept the attempt's finished calls and waited for a separate cancel message, which can arrive after the retry has finished.
  - **Now:** a dropped attempt's calls are withdrawn at once, and their waiting handlers get an error. (`6120d60`, `e234203`, `0e6b9cf`, `f897b13`, `9efca58`)
- **A rebuild could send a request the API rejects.**
  - **Before, two ways:**
    - It wrote redacted thinking as ordinary thinking, with a signature that didn't match.
    - It imported a modified copy of a latest turn whose thinking was cut off mid-stream.
  - **Now:**
    - Redacted thinking is replayed as `redacted_thinking`.
    - A latest turn that cannot be replayed exactly is imported as a note of what it said and did: its text and calls in order, then the results in the order they came back, with images carried. For a while that turn was dropped instead, and then Claude didn't know it had, for example, written a file. (`71ea6af`, `00b740d`, `3d3c49c`, `e21ea59`, `91f562d`)
- **The debug log carried payloads.**
  - **Before:** with `CLAUDE_BRIDGE_DEBUG=1`, the debug log carried:
    - the start of every tool result, prompt and mid-turn message;
    - your replacement prompt;
    - tool argument names;
    - the text that JSON parse errors quote.
  - **Now:** it logs only the shape: ids, block counts and types, and lengths. (`fb42799`, `159525c`, `27c296e`, `dc1c045`)
- **Two messages pointed elsewhere.**
  - **Before:** the session-file warning asked you to file an issue on another project's page, and the old-Pi error said to pin another package.
  - **Now:** the warning points at the bridge's diag log, and the error says the bridge needs Pi 0.81 or later. (`384b7a0`)

## 2026-09-29

### Highlights

- A request that Anthropic would bill as a third-party app is stopped before it is sent, with an error that says to set `systemPrompt.replacement`.
- A run keeps going when a tool call is cut off mid-stream or Pi compacts while a tool runs, instead of stopping.
- Each request starts a little faster: the bridge no longer reads all of Claude Code's 200 MB program to check it.

### Changed

- **Needs `systemPrompt.replacement`.**
  - **What Anthropic does:** a subscription request is treated as a third-party app when its system prompt carries both clauses of Pi's documentation line: `custom providers (docs/custom-provider.md)` and `pi packages (docs/packages.md)`. Such a request draws from Extra Usage instead of plan limits, and fails with HTTP 400 when the account has no Extra Usage credit.
  - **Who sends both clauses:** Pi's default main prompt, pi-subagents children in append mode, and extension calls that copy Pi's prompt.
  - **What the bridge does:** it refuses such a request before it syncs the session or starts Claude Code. You get one Pi error that names the clauses and the fix, and Pi neither retries nor compacts on it.
  - **The fix:** a replacement drops Pi's documentation section.
  - Only the two exact clauses count. A live test showed that either clause alone passes Anthropic's check, and so do both paths in other wording. (`4c1fc12`, `4748819`)
- **Claude Agent SDK:** updated from 0.3.280 to 0.3.284. The bridge needed no change for it. (`a33a828`)

### Fixed

- **A message cut off mid-stream ended the run.**
  - **Before:** when every tool call in a message was cut off mid-stream, Pi got a tool-use turn with no call and stopped the run. Meanwhile, Claude Code issued the call again under a new id, with no Pi turn left to join.
  - **Now:** Pi's turn stays open for the re-issued call. (`72b96fa`)
- **A rebuilt session resumed as an interrupted turn.**
  - **Before:** Claude Code resumed a rebuilt session as an interrupted turn, and injected "Continue from where you left off." before your prompt.
  - **Now:** it no longer does. (`786afeb`)
- **Compaction during a tool call.**
  - **Now:** when Pi compacts while Claude waits on a Pi tool, the query restarts on Pi's new history, with the completed tool results. Draining the replaced query counts as normal cleanup, not as an error. (`bcb455c`, `ff53882`, `ea0553d`)
- **Each query read the whole Claude Code binary.**
  - **Before:** each fresh query read the whole binary, over 200 MB and 20–30 ms, just to check its first 16 bytes. A binary over 2 GiB failed the check.
  - **Now:** the check reads only those 16 bytes. (`9a21e51`)

## 2026-09-28

### Highlights

- Claude Sonnet 5.5 is in Pi's model menu.
- A message you send while a tool runs changes Claude's next step, instead of arriving after the whole reply.
- Tool calls can no longer get each other's results.
- Thinking "off" really turns thinking off, and a request Opus 5.5 declines continues on Opus 4.8 instead of failing.

### Added

- **Claude Sonnet 5.5** (`pi-claude/claude-sonnet-5-5`) is now in Pi's model menu.
  - Claude Code 2.1.284 serves it, but Pi's registry does not list it, so the bridge registers it with its own metadata: 1M context, 128K output, text and images, and xhigh and max effort.
  - Claude Code rejects disabled thinking for it, so Pi hides "off".
  - When it refuses, Claude Code uses its own fallback model. (`9b251d8`)

### Fixed

- **A call could get another call's result.**
  - **Before:** a call could get another call's result, or an internal "no matching tool_call id" error while Pi still ran the tool. Claude Code can run an MCP call before the bridge has read the tool_use it belongs to, and the bridge matched calls by name and arguments.
  - **Now:** each call is claimed by the tool_use id Claude Code tags it with, and a tagged call only ever touches its own id.
    - A duplicate call joins the first one's wait.
    - A call for an answered or dead id gets an explicit error.
    - Untagged calls still match by name and arguments. (`2c4e74c`, `96684e7`, `b50a7ef`)
- **A mid-turn message arrived too late.**
  - **Before:** a message you sent while a Pi tool ran reached Claude only after the whole query ended, so Claude finished the original instruction first.
  - **Now:** it is written to the running query before the tool results, so Claude's next response follows it.
  - It is sent with priority "next", because "now" makes Claude Code discard the pending tool's result. (`9233eed`)
- **A failure after the tool turn went unreported.**
  - **Before:** when Claude Code failed after its tool turn reached Pi, Pi ended the turn as if Claude had finished. For example, the process died, or a usage limit was hit while Pi ran the tool.
  - **Now:** the failure is reported once, with the tool-result callback that follows, including when a steer rides along with it. (`23d460d`, `99c8a0f`)
- **A refusal on Opus 5.5 failed the request.**
  - **Before:** when Opus 5.5's classifier declined a turn, the request failed instead of continuing on Opus 4.8.
  - **Now:** it continues on Opus 4.8. Every model switch Claude Code makes after a refusal is announced, not only the one the bridge configures. (`88ef4cb`, `7223a0a`)
- **Thinking "off" didn't turn thinking off.**
  - **Before:** Pi's "off" thinking level still let Claude think on every turn.
  - **Now:** "off" sends Claude Code disabled thinking.
    - Fable 5.1, Opus 5.5 and Sonnet 5.5 reject disabled thinking, so Pi hides "off" for them.
    - A level that a model's `thinkingLevelMap` marks as null sends no effort. (`7920ebf`, `30090a3`, `dca0ac2`)
- **The replacement cut too much.**
  - **Before:** under a replacement, a session's own base prompt was cut away, so pi-subagents children in replace mode never saw their instructions. That base prompt comes from `SYSTEM.md`, `--system-prompt`, or a pi-subagents agent in replace mode. Pi's `<rules>` section, and the sections Pi placed before its tools, were lost too.
  - **Now:** the replacement swaps out only Pi's default preamble, tools and docs. Fixes [#1](https://github.com/nicobailon/pi-claude-bridge/issues/1). (`ae0c56e`, `21bfa66`, `1544ff8`)

## 2026-09-27

### Highlights

- Every Pi tool works through Claude, including tools with unusual names and tools an extension turns on mid-turn.
- When Pi changes earlier messages, Claude answers from the changed history instead of an old copy.
- A slow tool, a stalled response or a silent Claude Code no longer loses results or hangs the turn.
- Pi shows how many tokens Claude spent thinking.
- `/reload` picks up changes to the bridge, with nothing to rebuild.

### Added

- **Thinking tokens:** Pi now sees how many output tokens Claude spent thinking, in `usage.reasoning`.
  - Before, Claude Code reported them, but the bridge mapped only the input, output and cache counts.
  - They are not added to `totalTokens` or cost a second time, because the output count already includes them. (`032e449`)

### Changed

- **Loading:** Pi now loads `src/index.ts` directly instead of a committed esbuild bundle, so there is nothing to rebuild and `/reload` picks up an edit. (`4e044a6`)
- **Anthropic environment variables:** Claude Code children no longer inherit `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`.
  - Before, an exported one silently routed subscription turns through another gateway or credential.
  - To use a gateway on purpose, set `provider.inheritAnthropicEnv: true` in the user `claude-bridge.json`. A project config cannot set it.
  - A stripped key no longer makes Pi report the provider as connected. (`f217e0c`)
- **Log growth:** the debug and diag logs now rotate at 10 MiB and keep three old files. Claude Code CLI logs older than seven days, or beyond the newest 100, are pruned. Before, all three grew for as long as debugging stayed on. (`e9f1a1a`)
- **CI:** the typecheck, an export guard and the unit tests now run on every push and pull request. (`a425a42`)
- **Integration tests:** they now run pi-intercom, and extension side calls made while a tool runs, through real Pi and Claude Code. (`4fb2c33`, `afe5ef8`)

### Fixed

#### Tool calls

- **A stalled response lost its retry.**
  - **Before:** when a streamed response stalled, Pi got the truncated attempt ("Readi") and never the retry. If the dropped attempt had started a tool call, Pi could run it with `{}` arguments.
  - **Now:** the retry replaces the dropped attempt. Pi's stream stays append-only, and the message Pi keeps leaves the dropped blocks out. (`b0c5149`)
- **A slow Pi tool lost its result.**
  - **Before:** a Pi tool that ran longer than Claude Code's MCP limits lost its result, because Claude Code answered the call itself. With `MCP_TOOL_TIMEOUT=300000` exported in the shell, a `gh run watch` call failed after 5 minutes.
  - **Now:** the bridge's tool server declares the longest timeout Claude Code accepts, and turns off automatic backgrounding. A Pi tool runs until Pi ends it. If Claude Code still gives up on a call, you get a warning that Claude won't see its result. (`bb13968`)
- **Tools turned on mid-turn reached Claude late.**
  - **Before:** a tool that an extension turns on mid-turn, such as `subagents_enable` or `web_enable`, did not reach Claude until the next prompt.
  - **Now:** the running query serves Pi's current tools, and holds the result that turned them on until Claude Code has re-listed them. (`68314bf`)
- **Some tool names could not be called.**
  - **Before:** Claude could not call a Pi tool whose name has spaces, slashes or dots. A name that made the MCP name longer than 128 characters failed every request.
  - **Now:** such a tool is served under a valid, stable alias. A name that is already valid keeps it, so existing sessions and prompt caches are unchanged. (`45fbc51`)
- **Claude saw a lossy copy of each tool's parameters.**
  - **Before:** `$ref`, `oneOf`, nullable types, formats and constraints were lost in a Zod conversion. The SDK then rejected arguments that Pi would have accepted.
  - **Now:** Claude sees each tool's JSON Schema as Pi declares it, plus the `$defs` it refers to, and only Pi validates the arguments. A schema part that is not valid JSON Schema 2020-12 is sent without its schema, because otherwise Anthropic rejects every request in the session. (`23832e4`)
- **Later calls in a message were cut off.**
  - **Before:** when Claude wrote several tool calls in one message, the bridge sometimes cut off later ones while their arguments were still being written. A call with long arguments can stay silent for several seconds, which outlasted the 1.5-second grace timer.
  - **Now:** any stream event restarts the grace period. For a call whose handler has already run, the turn waits for as long as the idle timeout. (`f77c15e`)
- **A truncated tool call could run.**
  - **Before:** a truncated tool call could reach Pi and run, at the end of a query, on abort, and on every error path. Pi runs the tool calls in any final message.
  - **Now:** unfinished calls are dropped from the message Pi keeps, and they are no longer reported as missing results afterwards. (`9457e0c`, `204f1b5`, `e04b880`)
- **A late sibling call went to a used turn.**
  - **Before:** a repeated SDK message could reveal a sibling tool call late. It was appended to a turn Pi had already consumed.
  - **Now:** it runs in the next turn. (`72faa4f`)
- **Error messages broke Pi's encoder.**
  - **Before:** building an error message deleted the unfinished tool call from the live Pi message, and Pi's frame encoder then threw "toolcall_start event has no content block".
  - **Now:** error messages are built from a copy. (`695646a`)

#### Mid-turn messages and failures

- **A mid-query message could be lost.**
  - **Before:** a message sent mid-query, such as a steer or an intercom message, could be recorded by Pi and never reach Claude, when anything followed it in the context.
  - **Now:** every user message gets an owner before the cursor passes it. Either it is queued for Claude, or a rebuild re-imports it. (`989095f`)
- **A prompt sent right after Esc was lost.**
  - **Before:** it was taken as a callback of the aborted query, and dropped along with it.
  - **Now:** the aborted query leaves its lane at once, so the next prompt starts fresh. (`42fa518`)
- **A failed follow-up erased a finished reply.**
  - **Before:** when the follow-up query for a mid-turn message failed, the whole Pi message became an error turn, including the reply Claude had already finished. Every reader of Pi history skips error turns, so that reply was lost for good.
  - **Now:** the bridge ends the message as a normal reply holding the completed part, and warns you to send the mid-turn message again.
  - **Also fixed:**
    - A follow-up's reply no longer replaces the reply before it in the same Pi message; both stay.
    - A follow-up that repeats an earlier reply, such as "OK" twice, is no longer dropped as a duplicate.
    - Esc during a follow-up now interrupts Claude, including when a query spans two Pi runs. (`3190fc9`, `566a828`, `d79094d`)
- **A silent child could hang the turn.**
  - **Before:** a Claude Code child that went silent after its first output could hang the Pi turn forever, and an abort could wait forever on a child that ignored it.
  - **Now:**
    - The idle watchdog covers the whole stream, and pauses only while a Pi tool runs.
    - Abort teardown finishes within 5 seconds.
    - After an idle timeout, the message says what actually happens next instead of promising a retry. (`d16333a`, `1ffff5d`)

#### Sessions and other requests

- **Claude kept answering from an old copy.**
  - **Before:** when Pi rewrote an earlier message, through a `context_edit` or an extension transform, Claude kept answering from its old copy for the rest of the session. Reuse only compared message counts.
  - **Now:** the bridge stores a digest of the history Claude holds, and rebuilds Claude's session when Pi's history no longer matches. The digest ignores tool-result bodies, so extensions that prune old results do not cause rebuilds. (`7fc89a5`, `c9e6d23`, `53dea3d`)
- **A side call took over the main query.**
  - **Before:** an extension's side call through `ctx.modelRegistry`, made while the main turn waited on a tool, took over the main query. Examples are a reviewer, a summary, or MCP sampling. The side call never got an answer, the main query lost its tools, and its session was rebuilt twice.
  - **Now:** a request joins a running query only if it carries a tool call that the query gave Pi. Anything else runs as its own query.
  - A side call to an idle conversation no longer costs that conversation its warm session. (`879243b`, `ca6344e`)
- **After `/new`, Pi answered with another model.**
  - **Before:** after `/new`, fork or resume, the provider stayed registered against the old session, and Pi quietly answered with another model.
  - **Now:** the provider stays registered for the current session. (`b1dd93d`)
- **pi-subagents marked successful children as failed.**
  - **Before:** the bridge replaced the message's `model` with the dated id Claude Code reported.
  - **Now:** `model` stays the Pi model id, and the model that served the reply goes into `responseModel` when it differs. (`d8e7311`)
- **The replacement hit every system prompt.**
  - **Before:** `systemPrompt.replacement` applied to every system prompt. pi-prune's summarizer and Pi's own compaction summaries got the replacement instead of their instructions.
  - **Now:** it applies only to Pi's main agent prompt. (`9f05ea1`)

## 2026-09-22

### Highlights

- Claude Opus 5.5 is in Pi's model menu.

### Added

- **Claude Opus 5.5** (`pi-claude/claude-opus-5-5`) is now in Pi's model menu. It needs Claude Code 2.1.280 or later. (`bfdcc6a`)

## 2026-09-21

### Highlights

- The bridge works with Pi 0.86.

### Fixed

- **Pi 0.86 transcript contexts** are supported. (`b0a5d64`)

## 2026-09-12

### Highlights

- The first version of this fork.

### Added

- The fork starts. (`bbb8146`)
