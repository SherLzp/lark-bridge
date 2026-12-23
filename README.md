# lark-channel-bridge

A lightweight bot that bridges Feishu / Lark messenger with your local Claude Code or Codex CLI. Run one command, scan a QR code to bind a PersonalAgent app, and talk to your local coding agent from chat.

[中文 README](./README.zh.md)

Existing-bot Task integration: [setup and update notes](./docs/task-agent.md) (Chinese). Reuses the existing app and event connection.

For a product walkthrough, see the [Feishu document](https://larkcommunity.feishu.cn/docx/OaRIdFIRFoLM3xxTmKwcetHqn5e).

## What it does

- Forwards Feishu / Lark messages to local Claude Code or Codex CLI. Send a DM directly, or `@bot` in a group.
- **Streaming card**: text replies and tool calls update on one Lark card in real time.
- **COT process messages**: optionally send a process message with agent progress text and tool calls, then send the final answer separately.
- **Turn presence**: every accepted instruction, including live steers, keeps a `Typing` reaction on its exact trigger; completed Codex turns send a distinct `🏁 Over` marker after the confirmed final reply.
- **Session continuity**: each chat, topic, or document comment thread keeps its own session.
- **Follow-ups and batching**: messages sent in quick succession are handled together. A new instruction, including reply quotes and files/images with text, is steered into the active Codex app-server turn after the same quote loading and attachment validation used for an initial run. Attachment-only messages remain held until an instruction arrives. If steer is unavailable, the follow-up queues for the next turn on the same thread without stopping the current work. Claude keeps the existing next-turn queue. Commands such as `/new`, `/cd`, `/ws use`, and `/stop` still interrupt directly.
- **Multiple workspaces**: use `/cd` to switch the current project, and `/ws` to save and reuse common project directories.
- **Images and files**: attachment-only messages stay silent and wait for the next instruction. Inline images retain local validation. Other inbound IM files, audio and video stay in Lark as permission-checked message resource references and are only downloaded by the bound agent if it needs the bytes. Outbound large or external file links default to private cloud object storage (such as a private Cloudflare R2 / S3 bucket) with verified time-limited presigned download URLs rather than Lark Drive or public buckets. Required Task uploads still use the existing attachment policy.
- **Interactive cards**: `/help`, `/ws list`, and `/status` return cards with clickable buttons.

## Prerequisites

- Node.js **>= 20.12.0**
- At least one local agent installed and logged in:
  - Claude Code: `claude`, see https://docs.anthropic.com/en/docs/claude-code/quickstart
  - Codex CLI: `codex`, see https://developers.openai.com/codex/cli
- A Feishu / Lark **PersonalAgent** app. The first-run QR wizard can create and bind one for you.

## Install

```bash
npm i -g lark-channel-bridge
# or
pnpm add -g lark-channel-bridge
```

## First run

```bash
lark-channel-bridge run
```

The first run opens a QR-code wizard:

1. A QR code renders in your terminal.
2. Scan it with the Feishu / Lark app.
3. Pick or create a PersonalAgent app.
4. If prompted, choose which agent to initialize.
5. Config is written to `~/.lark-channel/config.json`.

You do not need to choose a project directory up front. The bridge creates a profile-managed default working directory; after startup, send `/cd <path>` in Feishu / Lark to switch to a real project.

If you already have a PersonalAgent app, pass `--app-id` during initialization to skip app creation. The command prompts for the App Secret.

```bash
lark-channel-bridge run --app-id cli_xxx
# or initialize and start the background service directly
lark-channel-bridge start --app-id cli_xxx
```

For Lark global apps, add `--tenant lark`.

## Background service

Use `run` for first-run setup and foreground debugging. After the bot can send and receive messages, stop the foreground process with `Ctrl-C`, then use an OS-managed service for background operation:

```bash
lark-channel-bridge start
lark-channel-bridge status
lark-channel-bridge stop
```

Install globally before using service commands. The daemon's launchd plist / systemd unit / Windows task records the bridge CLI path; if that path comes from an npm temp cache through `npx`, the daemon can break when the cache is cleaned. `run` is fine through `npx` as a one-shot foreground process.

Service commands install a per-profile service:

```bash
lark-channel-bridge start [--profile <name>]
lark-channel-bridge stop [--profile <name>]
lark-channel-bridge restart [--profile <name>]
lark-channel-bridge status [--profile <name>]
lark-channel-bridge unregister [--profile <name>]
```

Platform mapping:
- **macOS**: launchd user agent `ai.lark-channel-bridge.bot.<profile>`
- **Linux**: systemd user unit `lark-channel-bridge.bot.<profile>.service`
- **Windows**: Task Scheduler task `LarkChannelBridge.Bot.<profile>`, launched through a `.cmd` wrapper

Daemon logs are under `~/.lark-channel/profiles/<profile>/logs/daemon/`.

### Multiple profiles: Claude and Codex

By default, the bridge starts with the currently selected profile. Use `profile use <name>` to change it. Each profile keeps its own app credentials, sessions, working directories, and logs. Create multiple profiles only when you need to connect multiple PersonalAgent apps, or run Claude and Codex as separate bots:

```bash
lark-channel-bridge start --profile claude --agent claude
lark-channel-bridge start --profile codex --agent codex
```

For example, to restart only the Codex bot:

```bash
lark-channel-bridge restart --profile codex
lark-channel-bridge status --profile codex
```

## Commands

### Host CLI

```text
lark-channel-bridge run [--profile <name>] [--agent claude|codex] [--workspace <path>] [-c <config>]
lark-channel-bridge migrate [--profile <name>] [--agent claude|codex]
lark-channel-bridge ps
lark-channel-bridge kill <id|#>
lark-channel-bridge --help
```

`profile use <name>` changes the profile used by later default starts. Use these profile management commands when running separate Claude / Codex bots, connecting multiple PersonalAgent apps, or doing scripted deployment:

```bash
lark-channel-bridge profile create claude --agent claude
lark-channel-bridge profile create codex --agent codex
lark-channel-bridge profile list
lark-channel-bridge profile use <name>
lark-channel-bridge profile remove <name>
lark-channel-bridge profile remove <name> --purge --yes
lark-channel-bridge profile export <name> [--output ./profile.json] [--force]
lark-channel-bridge profile export <name> --include-secrets --yes
```

`profile remove` archives local state by default, including the active profile. If other profiles remain, the bridge switches to the next one; if it was the last profile, the root config is cleared so the same name can be created again. `--purge --yes` permanently deletes local state. `profile export` redacts app secrets by default; `--include-secrets --yes` includes sensitive config.

If a profile was created with the wrong agent kind, stop or unregister any matching background service first, then run `profile remove <name>` and recreate it with the intended `--agent`.

### Slash commands inside Feishu / Lark

| Command | Effect |
|---|---|
| `/new`, `/reset` | Clear the current session |
| `/cd <path>` | Switch working directory and reset the session |
| `/ws list` | List named workspaces |
| `/ws save <name>` | Save the current working directory as a named workspace |
| `/ws use <name>` | Switch to a named workspace |
| `/ws remove <name>` | Delete a named workspace |
| `/resume` | Resume compatible history for the same agent, working directory, and permission mode |
| `/status` | Show profile, agent, working directory, session, lark-cli identity, and run state |
| `/config` | Adjust presentation preferences, access settings, and lark-cli identity policy |
| `/model` | Show this chat's model and available Codex and native Antigravity choices |
| `/model <model> [effort]` | Switch this chat; effective on the next message without restarting |
| `/model default` | Switch back to Codex and follow its account defaults |
| `/usage` | Show native Codex (ChatGPT) and Antigravity quotas for the local accounts (admin only) |
| `/Fast`, `/Ultra Fast` | Toggle this chat's Codex speed; repeat the same command to restore Standard |
| `/invite user @name` | Allow a user to use the bot in DMs |
| `/invite admin @name` | Add an access-control admin |
| `/invite group` | Allow the current group to use the bot |
| `/invite all group` | Allow all groups the bot has joined |
| `/remove user @name`, `/remove admin @name`, `/remove group` | Remove access entries |
| `/stop` | Stop the current run, including the card stop button |
| `/timeout [N\|off\|default]` | Set or clear the current session idle watchdog |
| `/ps` | List local bridge processes |
| `/exit <id\|#>` | Stop a bridge process |
| `/reconnect` | Stop active runs and reconnect the profile |
| `/doctor [description]` | Run low-sensitive diagnostics |
| `/help` | Help card |

DMs do not require an @ mention. Groups and topic groups require `@bot` by default; `@all` is ignored. Cloud-doc comments in supported document types run when the bot is mentioned.

Replies, cards and progress keep email addresses and literal @ handles intact. Plain `@name` does not notify a member; use an explicit Lark mention. If Lark rejects content under its tenant audit, the bridge reports it in the original conversation rather than rewriting the address or resending rejected content in another format.

After a network drop, the SDK reconnects only the WebSocket. Active Agent runs
and messages already queued by the Bridge stay in place. This is separate from
an operator-requested profile reconnect or service restart.

Confirmations, files, and results from group tasks stay in their original chat
or topic, even in a one-person group. Delivery failures are reported there
rather than retried by DM. Group `/doctor` returns a summary; users can request
the full report by running it in a DM themselves.

## Reply Display and COT

`/config` controls three presentation settings:

- **Message reply mode**: `message card` streams the final reply; `plain text` sends once after the run finishes.
- **Tool-call display**: controls whether tool blocks appear in the final card / markdown reply.
- **COT process message**: `off` sends only the final reply; `brief` shows agent progress text and optional tool summaries, without reasoning summaries; `detailed` also shows reasoning summaries as separate paragraphs, tool args, and truncated output. Hide tool calls to keep only progress text.

When COT is enabled, the bridge splits the process view and final answer into two messages. The COT message is for tracing what the agent did; the final answer is still generated from the agent's raw text, without heuristic bridge-side filtering. If an agent emits final-answer text as ordinary stream text, that text can also appear in the COT process message.

For long runs, COT records elapsed time and the latest observed execution event (UTC) every 60 seconds. After 120 seconds without an execution event it reports no new progress, without interrupting the agent. Timer refreshes are not execution activity or verified business progress. A failed COT update automatically switches to one editable Markdown rich-post progress message at the original reply target. Creation uses a stable UUID; updates replace the whole snapshot rather than replaying ambiguously delivered COT deltas. Transport failure gets at most four attempts (1/3/10-second retry delays); explicit permission/validation rejection is not retried. Exhaustion stops recovery attempts but does not block the independent final reply. The old COT view remains stale; the recovery message shows only the latest observed state and progress excerpt, not reconstructed history. Explicit Codex commentary is forwarded without waiting for the next tool call.

Explicit Codex commentary is sent immediately as an independent reply in the original chat/thread, regardless of COT health. Both commentary and recovery use the native `post` / `md` element, like final replies, so Lark renders bold, lists, code and links rather than displaying literal Markdown in a `text` message. The formatter preserves the agent's original prose. Stable UUIDs make bounded retries safe. Only receipted chunks are excluded from the final/interruption backlog; unconfirmed chunks remain available there. Reasoning summaries and legacy text without an explicit phase are not routed through this independent output.

Operator-owned `preferences.chatModelOverrides[chat_id]` selects `model`, `modelProvider`, and optional `reasoningEffort` for one chat. Provider names reference existing Codex user configuration; no credentials are stored here. Other chats retain their existing selection. Invalid explicit routes or mismatched native Codex selections fail closed rather than falling back to the subscription provider. Optional `modelCatalog` names the Codex model catalog JSON (`model_catalog_json`) describing that model: without it Codex resolves an unknown slug to 272k/95% metadata, so a long thread looks over budget and gets compacted against the previous model, which the new provider rejects.

### Native Antigravity and account quotas

On a full-access Codex profile, an admin can select `gemini-4-hydrogen`,
`gemini-4-neon`, `gemini-4-carbon`, or `claude-opus-5-5` if the locally installed
and signed-in Antigravity CLI advertises the model. `/model` shows the efforts
each model actually supports. For example, use `/model claude-opus-5-5 high`.
Selecting a GPT model or using `/model default` returns to Codex. This changes
the executor for new IM turns in this chat, not for a turn already in progress,
a meeting, a task, or a scheduled run.

The bridge talks to the [official Antigravity ACP client interface](https://antigravity.google/docs/ide/extensions/acp/#other-clients)
via `agy acp`. It does not proxy Gemini inference or export OAuth credentials.
Only the bot owner and admins can run AGY from IM. This route keeps AGY's
sandbox enabled and uses its native automatic tool approval option
(`--dangerously-skip-permissions`) under the profile's existing full-access
policy. A restricted profile cannot enable this route, and AGY errors do not
fall back to Codex.

In a current IM request, AGY can receive direct images and files. The Bridge
checks each image's original hash and the profile's existing attachment limits.
It sends up to 5 MiB inline; images beyond that transport budget use a verified
local original-file reference if the native interface supports it. An invalid
image is reported, not sent as a text-only prompt or silently queued as a
follow-up. Other direct files stay in the source message and are fetched on
demand using the current bridge-bound Lark profile. Quoted attachments, cards,
merged forwards, audio and video are not transferred to AGY. For large deliverables or external file links, default to private cloud object
storage with a verified time-limited presigned download link rather than Lark
Drive or a public bucket; a local image reference is not a recipient-facing
link.

AGY follow-ups can continue before the original task finishes. The bridge
waits for observed running tools, uses ACP v1 cancellation when the current
turn can stop, and submits the supplement in the same session only after
that turn ends. New images are validated before cancelling the existing turn.
If cancellation races a natural end, the supplement falls
back to the next normal turn. The original prompt is not resent, and the
executor does not change.

AGY runs and their continuations have no fixed wall-clock limit. The AGY idle
watchdog stops a turn only after 30 minutes without a new execution signal, no
acknowledged tool still running, and no active native subagent, background task,
or child process progress. An explicitly configured Bridge idle
watchdog still applies, and `/stop` can still cancel a run. The final reply
distinguishes timeouts, interruption, and native termination; an unconfirmed
request is not automatically repeated. A terminal AGY provider HTTP error or
agent executor error is reported as a failure rather than a normal completion,
even when AGY sends the warning as text and ends the ACP turn; transient
`unknown model key MODEL_PLACEHOLDER_*` refresh misses perform up to two bounded
in-session continuations on a fresh ACP process with the same session and model
before failing closed without posting a completion marker or replacing the
existing session binding.

The Lark progress panel uses public notes written by AGY: what it is checking,
what the evidence showed, and what it will verify next. With tool details hidden,
the panel still shows those notes, without tool counters or raw reasoning. It
updates when AGY publishes a new note; there is no synthetic activity feed.
Panel notes do not send chat messages. For a material
finding, completed milestone, or blocker, AGY can send a short written update
as a reply to the original message in its chat or topic, even with the panel
off. Routine steps do not generate these replies. The bridge sends at most
three distinct updates per run. Native reasoning, tool arguments and results
stay private, and the final answer is delivered separately at the end.

To let AGY consult an existing Obsidian vault, the local operator can set
`agyMemory: { "workspace": "/absolute/workspace", "vault": "docs" }` on the
Codex profile. This opt-in applies only to the exact, resolved workspace.
The vault must belong to that workspace. A session tool searches or reads
Markdown notes under `memory/` using the official `obsidian` CLI. It adds
no write tools and does not change the native terminal sandbox.

Codex threads and AGY sessions stay separate and are bound to this profile,
chat or topic, workspace, and policy. The bridge hands over up to eight recent
completed text exchanges, not attachments, quoted or forwarded payloads, tool
outputs, approvals, or other chats' history. The receiving native session is
reused on subsequent turns, and `/new` resets both bindings in the current
scope. Codex speed settings do not apply to AGY.

`/usage` is admin-only. It queries the local Codex ChatGPT login and native AGY
quota windows separately, with reset times in UTC when reported. It does not
report quotas of other Codex providers. The AGY quota reader needs Python 3 and
a POSIX terminal (Linux/macOS); an unavailable source stays unknown.

## lark-cli identity policy

Each profile uses a profile-local lark-cli directory at `~/.lark-channel/profiles/<profile>/lark-cli`. The agent process receives `LARKSUITE_CLI_CONFIG_DIR` for that directory, so personal authorization in one profile is not shared with another profile.

The default policy is `bot-only`: lark-cli uses the app/bot identity and does not access personal resources. When a user authorizes personal resources such as calendar, mail, or drive, the current profile can switch to `user-default`, which keeps app identity available and also allows the authorized user identity. Owner/admin users can inspect or change this policy in `/config`; `/status` shows the current summary as `lark-cli: app` or `lark-cli: user-ready`.

## Working directories

Each profile may define a default working directory through `workspaces.default`. New profiles may be created with `--workspace <path>`; if omitted, the bridge creates a profile-managed default working directory.

This is a profile-field snippet. Do not replace the whole `config.json` with it; edit the matching profile's `workspaces` field.

```json
{
  "workspaces": {
    "default": "/Users/me/.lark-channel-workspaces/claude/default"
  }
}
```

The bridge checks that a selected directory exists, is a directory, and is not an overly broad location such as `/`, the home root, a system directory, or a temp root. The working directory is only the current directory for an agent run. It is not a filesystem sandbox; actual file access still depends on the local agent process and its permission mode.

## Permission modes

The recommended user-facing profile config is `permissions.defaultAccess` and `permissions.maxAccess`. New profiles default to `full` for both values so the bridge can keep local tools, authorization flows, file writes, and other agent features fully usable. To tighten a profile, set one or both values to `workspace` or `read-only`; stricter modes can limit local tool execution, login/authorization flows, file writes, and similar capabilities.

This is a profile-field snippet. Do not replace the whole `config.json` with it; edit the matching profile's `permissions` field.

```json
{
  "permissions": {
    "defaultAccess": "full",
    "maxAccess": "full"
  }
}
```

Mode mapping:

| Bridge access | Claude permission mode | Codex mode |
|---|---|---|
| `full` | `bypassPermissions` | `danger-full-access` |
| `workspace` | `acceptEdits` | `workspace-write` |
| `read-only` | `plan` | `read-only` |

The legacy `sandbox` field is still readable for old configs. After the bridge saves the profile, it migrates that setting to canonical `permissions`.

## Data directories

| Path | Content |
|---|---|
| `~/.lark-channel/config.json` | Root config with profiles and active profile |
| `~/.lark-channel/active-profile` | Last selected profile |
| `~/.lark-channel/profiles/<profile>/sessions.json` | Session state |
| `~/.lark-channel/profiles/<profile>/sessions.json.catalog.json` | Agent-aware session catalog |
| `~/.lark-channel/profiles/<profile>/workspaces.json` | Current and named workspace bindings |
| `~/.lark-channel/profiles/<profile>/secrets.enc` | Profile-local encrypted secrets |
| `~/.lark-channel/profiles/<profile>/lark-cli/` | Profile-local lark-cli directory |
| `~/.lark-channel/profiles/<profile>/media/` | Attachment cache |
| `~/.lark-channel/profiles/<profile>/logs/` | Structured run logs |
| `~/.lark-channel/registry/processes.json` | Local process registry |
| `~/.lark-channel/registry/locks/` | Profile and app locks |

Set `LARK_CHANNEL_HOME=/path/to/state` to move all local bridge state. `LARK_CHANNEL_LOG_DAYS` overrides log retention.

## Access control

**Chat access is private by default: out of the box, only *you* can use the bot in DMs and groups.** "You" = whoever created / owns the Feishu app (the person who scanned the QR to set it up). The bot figures out who the app owner is automatically from Feishu, so **solo chat use needs zero configuration** — you can DM it and `@`-mention it in any group, and everyone else's chat messages are silently ignored (no "permission denied" reply, which would only confirm the bot exists). Cloud-doc comments are document-scoped; see below.

To let other people or groups in, add them to one of three lists:

| List | Controls | Add | Remove |
|------|----------|-----|--------|
| **Allowed users** | who can DM the bot | `/invite user @them` | `/remove user @them` |
| **Allowed chats** | which groups the bot answers in (for **everyone** in them) | `/invite group` (current group) / `/invite all group` (every group the bot is in) | `/remove group` (current group) |
| **Admins** | who can change settings, and use the bot in any group | `/invite admin @them` | `/remove admin @them` |

> `/invite` and `/remove` can only be run by **you (the creator) and admins**. The `@` in the command points at the *target person* (not the bot) — the bot resolves the mention to their identity, so you never deal with raw IDs.


`/model` is admin-only and reads Codex's native `model/list` in the current workspace, including each visible model's supported/default reasoning efforts. Example: `/model gpt-6-astra xhigh`. Omitting effort selects the model's catalog default. Existing `gpt6` / `ds` aliases (`ds` defaults to `max`) and `/model <slug> <provider> [effort]` remain supported. External-provider aliases also appear when their provider is configured and local `models.json` metadata is available. Invalid selections or discovery failures leave settings unchanged. Discovery starts no inference; switching preserves history and does not interrupt active tasks.

To list models from another provider, register it in the effective Codex `model_providers` and put its Codex catalog in `$CODEX_HOME/model-catalogs/<provider>.json` (by default, under `~/.codex`). Only visible models with valid effort metadata are added. The existing default catalog is unchanged, and the selected chat keeps the provider and catalog path. Listing alone does not verify upstream access.

`/Fast` and `/Ultra Fast` (also `/ultrafast`) are case-insensitive, admin-only Codex speed toggles, saved per chat. They are mutually exclusive. Repeating the active command explicitly selects Standard. The next fresh run uses the selection without changing the model, effort, or any active turn. Enabling requires the current Codex route to advertise that tier and its feature to be enabled; unsupported or unavailable discovery leaves the setting unchanged. Changing the model route resets an active speed override to Standard.


### Two identities that bypass everything

- **You (the creator)**: subject to no list at all — DMs, any group, every command. You **can never lock yourself out**: even if the lists get messed up, DM the bot and send `/config` to get back in. Transfer the app's ownership in the Feishu console and the bot follows the new owner automatically.
- **Admins**: can DM, run management commands like `/config`, and **bypass the allowed-chats list** — the bot answers them in any group, listed or not. Good for teammates who co-maintain the bot.

### Common setups

- **Just me** → nothing to do; this is the default.
- **Let a teammate DM the bot** → `/invite user @them`
- **Open a work group to everyone in it** → send `/invite group` inside that group
- **First-time setup, onboard every group the bot is already in** → `/invite all group` pulls them all into the list at once; trim with `/remove group` afterwards
- **Add a co-admin** → `/invite admin @them`

### Worth knowing

- Changes take effect on the **next message** — no restart needed.
- **In groups you must `@` the bot first** (DMs don't need it). That's a separate toggle (`/config` → "require @ in groups"), independent of the lists above.
- Strangers get pure silence — no reply at all. The one exception: if someone `@`-mentions the bot in a group that hasn't been opened up, the bot posts a friendly one-liner telling them an admin can run `/invite group` to enable it.
- Cloud-doc comments are document-scoped: anyone who can comment in a supported document and mention the bot can trigger a reply.

### Advanced: editing the config file directly

If you'd rather not do it inside Feishu, `/invite` and `/config` write the matching profile's `access` field in `~/.lark-channel/config.json`. Empty lists mean nobody from that list, not open access. This is a profile-field snippet; do not replace the whole `config.json` with it:

```json
{
  "schemaVersion": 2,
  "profiles": {
    "claude": {
      "agentKind": "claude",
      "access": {
        "allowedUsers": ["ou_xxxxxxxxxxxxx"],
        "allowedChats": ["oc_xxxxxxxxxxxxx"],
        "admins": ["ou_xxxxxxxxxxxxx"],
        "requireMentionInGroup": true
      }
    }
  }
}
```

`allowedUsers` / `admins` take user `open_id`s; `allowedChats` takes group `chat_id`s. The easiest way to find an ID by hand: have the person message the bot (or `@` it in the group), then check the active profile's log:

```bash
grep '"event":"enter"' ~/.lark-channel/profiles/<profile>/logs/bridge-$(date +%Y%m%d).jsonl | tail -5
```

Each line carries `chatId` (group / DM id) and `senderId` (user `open_id`). After a manual edit, **restart the bridge** or send `/reconnect` from an allowed admin context to apply it. For day-to-day tweaks `/invite` / `/config` are easier; direct edits are mainly for deployment scripts that pre-seed access.

## Cloud-doc comments

Cloud-doc comments do not need a separate workspace binding or document allowlist. In supported document comments, mention the bot and the bridge replies in the same thread. Comment runs reuse the document session key and fall back to the user home directory when no document cwd was previously recorded.

## FAQ

**The bot stays silent or the local CLI never replies.** Usually the local `claude` or `codex` CLI is not logged in, or the current session points to a working directory that no longer exists. Send `/status` to inspect; `/new` often fixes it by starting a fresh session.

**The agent subprocess looks frozen (card stuck on the last frame).** The bridge supports an idle watchdog: if the agent emits nothing for N minutes, the process is killed and the card is annotated with the auto-termination reason. Disabled by default. Enable with `/config` globally, or `/timeout 10` for the current session; `/timeout off` disables it for the session; `/timeout default` clears the session override.

**The agent says it cannot see an image I sent.** Upgrade to the latest version. Releases before 0.1.0 had a filename-dedup bug.

## Testing and CI

### Codex response-stream recovery

The app-server adapter leaves Codex's native retries alone and waits for the terminal turn status. A confirmed transport failure gets at most two additional recovery attempts, after 1 and 3 seconds, in the same thread, provider and model. Each attempt first reads saved history: completed work is returned, active work is followed, and only a failed transport turn on a quiescent thread (`idle` or Codex's post-failure `systemError`) receives an instruction to reconcile saved actions and continue unfinished work. The original user request and attachments are not replayed. Unconfirmed final text from a failed turn is discarded. Unknown errors, overload, quota/authentication/permission failures and safety stops are not recovered by this path; stop/new-message interruption cancels pending recovery. History-read failure or changed thread/turn state fails closed. Persistent transport failure still reports the real error. These bounds apply per bridge run, including native goal turns, and do not create a goal or change normal completion behavior.

Codex 0.159.2 can expose the response-body transport exception as `codexErrorInfo: "other"`; the adapter recognizes only the specific runtime transport-error prefix for that compatibility case, not arbitrary conversation text. Structured transport error variants are preferred. See [OpenAI Docs: App Server](https://developers.openai.com/codex/app-server). Restart an already-running bridge after installing changed code.

Local checks:

```bash
pnpm test
pnpm typecheck
pnpm build
```

`pnpm test` includes unit, integration, and process-level adapter tests. CI runs on macOS, Ubuntu, and Windows with `pnpm install --frozen-lockfile`, `pnpm test`, `pnpm typecheck`, and `pnpm build`.

## Optional telemetry

By default the bridge reports **nothing**: no metrics, no logs leave your machine, and it pulls in zero telemetry dependencies. The hook below is inert unless you opt in.

To wire up your own monitoring, point an environment variable at a module that default-exports (or exports `createAdapter`) an `AdapterFactory`:

```bash
LARK_CHANNEL_TELEMETRY_MODULE=your-telemetry-package lark-channel-bridge start
```

That module receives every `log.*` event plus error/metric hooks and forwards them wherever you like. The interface is exported from the package root:

```ts
import type { AdapterFactory, TelemetryAdapter, TelemetryEvent } from 'lark-channel-bridge';

const createAdapter: AdapterFactory = (meta) => ({
  emit(event) {/* ship event */},
  recordError(err, ctx) {/* ship exception */},
  recordMetric(name, value, tags) {/* ship metric */},
  flush(timeoutMs) {/* drain buffered events */},
});
export default createAdapter;
```

A missing module, a bad factory, or a throwing adapter all degrade to noop — telemetry can never stop the bridge from starting or break logging.

## License

[MIT](./LICENSE)

<img src="./assets/feedback-group-qr.png" alt="Feedback group QR code" width="360">

## Local durable scheduling (Temporal, opt-in)

This runs the **local CLI Agent**, not an AIRAX platform Agent. Temporal owns the
workflow state and durable timers; the bridge has no timer database or background
shell scheduler. The existing local executor, process pool, session catalog and
permission checks remain the execution path.

Set `scheduler` in the current profile (then restart that Bridge):

```json
{"scheduler":{"address":"127.0.0.1:7233","namespace":"default","workerId":"my-local-node"}}
```

Use an existing Temporal endpoint or a private loopback tunnel. `workerId` must be
stable and unique to this local installation; do not reuse it on another computer.
Nothing registers namespaces, changes server retention, or starts/restarts Temporal.
Disabled profiles do not connect. Worker startup failures leave ordinary chat usable
but fail schedule requests explicitly.

From the Agent's existing Bridge environment:

```bash
lark-channel-bridge schedule create --message-id om_CURRENT_USER_MESSAGE \
  --title "Review" --objective "Review the agreed files and report the result" \
  --at "2027-01-12T09:00:00+09:00" --key "request-stable-key"
lark-channel-bridge schedule list --message-id om_CURRENT_USER_MESSAGE
lark-channel-bridge schedule get SCHEDULE_ID --message-id om_CURRENT_USER_MESSAGE
lark-channel-bridge schedule cancel SCHEDULE_ID --message-id om_CURRENT_USER_MESSAGE
```

- The message ID must be a human message accepted by this running Bridge. It
  binds requester, conversation/topic and selected workspace; callers cannot
  supply arbitrary actor/chat/workspace fields. The loopback-only API uses a
  private per-profile token file, with the same OS-user trust boundary as the
  local management console. Browser-origin calls are rejected.
- `--at` requires an absolute RFC3339 instant with an explicit timezone offset.
  Optional `--every-seconds` waits at least 60 seconds **after each successful
  completion**. There is no cron/calendar recurrence in this version, no overlap,
  and no burst replay of missed intervals. Each recurrence continues-as-new.
- Retry uncertain creates with the same key and payload. `persisted: true`
  proves registration in Temporal, not task completion. IDs are deduplicated
  while Temporal retains their workflow chain. Closed history/list entries follow
  the existing namespace retention; this is not an indefinite audit archive.
- Each schedule uses its own `schedule:<schedule ID>` execution and Agent session.
  Its first execution forks the origin's currently compatible Agent history
  (same Agent, workspace and policy), using native Codex `thread/fork` / `exec fork`
  or Claude `--fork-session`. If no compatible history exists, it starts from the
  required self-contained objective. An attempted fork failure does not silently
  fall back to an empty session or resume the source. Safety-stop checks still apply.
  Recurrences resume only that schedule, retaining its previous results; interactive messages, follow-ups and
  `/stop` stay on the ordinary chat/topic path. Cancel schedules with `schedule cancel`.
  Workspace, model routing, permissions and outbound destination still come from
  the authorized origin; its interactive history is read-only context and is never
  resumed or overwritten by the schedule. This is a first-execution snapshot, not
  a live subscription to later chat messages. Change an existing objective by
  canceling and recreating the schedule. Native fork support is required in the CLI.
- Offline or restarted Bridge nodes execute waiting work when their worker
  returns. An overlapping execution of the same schedule or a full shared process
  pool defers via a durable Temporal timer, without interrupting other runs.
  Current permission, Agent kind and workspace are checked again before execution;
  changes may block old jobs. Topic replies keep their original topic anchor.
- A signed job is bound to its workflow ID and local queue; arbitrary submissions
  to the shared Temporal server cannot become local Agent execution. Rotating the
  app signing secret invalidates previously signed jobs.
- Activities heartbeat and have **one attempt**. A crash/uncertain external effect
  is not blindly replayed; inspect `get` and the real work before creating a retry.
  A local run is capped at 24 hours. Cancellation is a request until `get` confirms
  the terminal state and cannot undo effects already completed.
- Completion requires a normal Agent result **and an outbound Lark message receipt**.
  Failure details and run/delivery references are available through `get`.

Verification uses a disposable local Temporal server, never the production tunnel:

```bash
temporal server start-dev --headless --port 17243
pnpm build
BRIDGE_TEMPORAL_TEST_ADDRESS=127.0.0.1:17243 pnpm exec vitest run tests/integration/scheduler
```
