# lark-channel-bridge

把飞书 / Lark 消息和本地 Claude Code 或 Codex CLI 打通的轻量 bot。用一条命令启动，扫码绑定 PersonalAgent 应用，然后在飞书里和本机编程助手对话，让它读图、处理文件、改代码。

[English README](./README.md)

已有机器人接入飞书任务：[复用 Task Agent 的配置与更新说明](./docs/task-agent.md)。不新建应用，不启动第二条长连接。

关于能实现的效果，详情可以阅读[飞书文档](https://larkcommunity.feishu.cn/docx/OaRIdFIRFoLM3xxTmKwcetHqn5e)

## 主要功能

- 在飞书私聊直接发消息，或在群里 `@bot`，把任务转给本机 Claude Code / Codex CLI。
- **流式卡片**：文本回复和工具调用实时更新在同一张卡片上。
- **COT 过程消息**：可选先发一条过程消息展示 agent 的阶段性文本和工具调用，再单独发送最终答案。
- **Turn 状态**：每条被接受的指令（包括 live steer）都会在对应触发消息上显示 `Typing`；Codex turn 完成且最终答复确认发送后，再单独发送 `🏁 Over`。
- **会话延续**：每个聊天、话题或文档评论有自己的会话，不会互相串。
- **跟进与消息合并**：短时间连续发送的消息会合并处理；Codex app-server 运行中收到新指令（含引用回复、文件或图片加文字），会复用首轮的引用加载与附件校验后 steer 到当前 turn。纯附件仍等待后续指令；若暂时无法 steer，则在同一 thread 排队续跑，不打断当前工作。Claude 保留原有下一轮队列。`/new`、`/cd`、`/ws use`、`/stop` 仍可直接中断。
- **多工作空间**：用 `/cd` 切换当前项目，用 `/ws` 保存和复用常用项目目录。
- **图片 / 文件**：纯附件保持静默，等下一条具体指令。图片继续校验后直读；入站 IM 文件、音频和视频保留飞书原消息的资源引用，只有任务要用原件时，agent 才用当前 profile 按需下载。对外交付大文件或链接默认使用私有云存储（如私有 Cloudflare R2 / S3 桶）并生成经回下载核验的有时效预签名链接，不再默认上传飞书云盘，也不公开文件或使用公开桶。Task 必需附件仍按原策略校验。
- **卡片按钮**：`/help`、`/ws list`、`/status` 返回可点击的交互卡片。

## 前置条件

- Node.js **>= 20.12.0**
- 本机至少安装并登录一个 agent：
  - Claude Code：`claude`，安装说明：https://docs.anthropic.com/en/docs/claude-code/quickstart
  - Codex CLI：`codex`，安装说明：https://developers.openai.com/codex/cli
- 一个飞书 / Lark PersonalAgent 应用。首次启动的扫码向导可以帮你创建并绑定。

## 安装

```bash
npm i -g lark-channel-bridge
# 或
pnpm add -g lark-channel-bridge
```

## 首次启动

```bash
lark-channel-bridge run
```

第一次运行会进入扫码向导：

1. 终端渲染二维码。
2. 用飞书 App 扫码。
3. 选择或创建 PersonalAgent 应用。
4. 如果终端提示，选择本次要初始化的 agent。
5. 成功后配置写入 `~/.lark-channel/config.json`。

没有指定项目目录也可以启动。bridge 会创建一个 profile 托管的默认工作目录；启动后在飞书里发送 `/cd <path>` 切到实际项目。

如果已经有 PersonalAgent app，可以在初始化时传 `--app-id` 跳过创建应用流程；命令会提示输入 App Secret。

```bash
lark-channel-bridge run --app-id cli_xxx
# 或直接初始化并启动后台服务
lark-channel-bridge start --app-id cli_xxx
```

Lark 国际版应用可加 `--tenant lark`。

## 后台运行

`run` 适合首次配置和前台调试。确认 bot 能正常收发消息后，先用 `Ctrl-C` 停掉前台进程，再用系统服务常驻后台：

```bash
lark-channel-bridge start
lark-channel-bridge status
lark-channel-bridge stop
```

服务层命令必须先全局安装，不能直接用 `npx`。daemon 的 launchd plist / systemd unit / Windows 任务会记录 bridge CLI 的路径；如果这个路径来自 npm 临时缓存，缓存清掉后 daemon 就起不来。`run` 用 `npx` 单次启动没问题。

服务层命令按 profile 注册，每个 profile 有独立服务：

```bash
lark-channel-bridge start [--profile <name>]
lark-channel-bridge stop [--profile <name>]
lark-channel-bridge restart [--profile <name>]
lark-channel-bridge status [--profile <name>]
lark-channel-bridge unregister [--profile <name>]
```

平台映射：
- **macOS**：launchd 用户代理 `ai.lark-channel-bridge.bot.<profile>`
- **Linux**：systemd 用户单元 `lark-channel-bridge.bot.<profile>.service`
- **Windows**：Task Scheduler 任务 `LarkChannelBridge.Bot.<profile>`，launcher 是 `.cmd`

daemon 日志在 `~/.lark-channel/profiles/<profile>/logs/daemon/`。

### 多 profile：分别运行 Claude 和 Codex

默认情况下，bridge 使用当前激活的 profile；可以通过 `profile use <name>` 切换。每个 profile 会维护独立的应用凭据、会话、工作目录和日志。只有在需要同时连接多个 PersonalAgent 应用，或分别运行 Claude 和 Codex 时，才需要创建多个 profile：

```bash
lark-channel-bridge start --profile claude --agent claude
lark-channel-bridge start --profile codex --agent codex
```

例如只重启 Codex bot：

```bash
lark-channel-bridge restart --profile codex
lark-channel-bridge status --profile codex
```

## 命令速查

### 宿主 CLI

```text
lark-channel-bridge run [--profile <name>] [--agent claude|codex] [--workspace <path>] [-c <config>]
lark-channel-bridge migrate [--profile <name>] [--agent claude|codex]
lark-channel-bridge ps
lark-channel-bridge kill <id|#>
lark-channel-bridge --help
```

`profile use <name>` 会切换后续默认启动使用的 profile。需要同时跑 Claude / Codex 两个 bot、连接多套 PersonalAgent 应用，或做脚本化部署时，再使用这些 profile 管理命令：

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

`profile remove` 默认归档本地状态，也可以删除当前激活的 profile。若还剩其他 profile，会自动切到下一个；若这是最后一个 profile，会清空 root config，之后可以用同名重新创建。只有加 `--purge --yes` 才会永久删除。`profile export` 默认脱敏 app secret；只有加 `--include-secrets --yes` 才会导出敏感配置。

如果某个 profile 被建成了错误的 agent 类型，先 `stop` 或 `unregister --profile <name>` 清理对应后台服务，再 `profile remove <name>`，然后用正确的 `--agent` 重新创建。

### 飞书内斜杠命令

| 命令 | 作用 |
|---|---|
| `/new`, `/reset` | 清空当前会话 |
| `/cd <path>` | 切换工作目录并重置会话 |
| `/ws list` | 列出命名工作空间 |
| `/ws save <name>` | 把当前工作目录保存为命名工作空间 |
| `/ws use <name>` | 切换到命名工作空间 |
| `/ws remove <name>` | 删除命名工作空间 |
| `/resume` | 恢复同 agent、工作目录、权限模式兼容的历史会话 |
| `/status` | 查看 profile、agent、工作目录、会话、lark-cli 身份和运行状态 |
| `/config` | 调整展示偏好、访问控制和 lark-cli 身份策略 |
| `/model` | 查看本对话模型，以及可用的 Codex 和原生 AGY 模型 |
| `/model <模型名> [思考程度]` | 切换本群/私聊模型；下一条消息生效，不重启 |
| `/model default` | 切回 Codex 并使用账号默认模型 |
| `/usage` | 查看本机 Codex（ChatGPT）和 AGY（Antigravity）的剩余额度，仅管理员可用 |
| `/Fast`、`/Ultra Fast` | 开启对应的 Codex 加速；再次发送同一命令恢复标准速度 |
| `/invite user @某人` | 允许用户私聊使用 bot |
| `/invite admin @某人` | 添加访问控制管理员 |
| `/invite group` | 允许当前群使用 bot |
| `/invite all group` | 允许 bot 所在的所有群使用 |
| `/remove user @某人`, `/remove admin @某人`, `/remove group` | 移除访问控制条目 |
| `/stop` | 停止当前 run，也可点卡片停止按钮 |
| `/timeout [N\|off\|default]` | 设置或清除当前会话的 idle watchdog |
| `/ps` | 列出本机 bridge 进程 |
| `/exit <id\|#>` | 停止指定 bridge 进程 |
| `/reconnect` | 停止正在运行的任务，并重新连接当前 profile |
| `/doctor [描述]` | 执行低敏诊断 |
| `/help` | 帮助卡片 |

私聊不需要 @。群和话题群默认必须 `@bot`；`@all` 会被忽略。支持的云文档评论里 @bot 就会触发回复。

Bridge 原样保留回复、卡片和进度里的邮箱及普通 `@`。写 `@名字` 不会自动通知同名成员；要通知某人须使用明确的飞书提及。若飞书内容审核拒收，Bridge 会在原会话提示，不改写邮箱，也不换一种消息格式重发被拒的原文。

网络断开后，SDK 只恢复飞书长连接。正在运行的任务和已经进 Bridge 队列的消息不受这次
重连影响。手动重连 profile 或重启服务是另外的操作。

群内发起的任务，确认、文件和结果默认回原群或话题，单人群也一样。发送失败时在原会话说明，
不会自动改发私聊。群内 `/doctor` 只回检查摘要，详细诊断由用户在私聊主动发起。

## 回复展示与 COT

`/config` 可以调整三类展示选项：

- **消息回复方式**：`消息卡片` 流式更新最终回复；`纯文本` 在 run 完成后一次性发送。
- **工具调用显示**：控制最终回复卡片 / markdown 中是否展示工具块。
- **COT 过程消息**：`关闭` 只发送最终回复；`简略` 展示 agent 的进度说明和可选工具摘要，不展示思考摘要；`详细` 还会按独立段落展示思考摘要。工具调用显示关闭时，工具名称、逐次成败、参数、输出及计数均不进入面板；显式开启后才展示工具详情。

开启 COT 后，bridge 会把过程消息和最终答案拆成两条消息。过程消息用于追踪 agent 做了什么；最终答案仍由 agent 原始文本生成，bridge 不做启发式过滤。若 agent 把最终答案也作为普通流式文本输出，COT 过程消息中可能会出现对应片段。

安静模式只抑制工具详情与周期状态行，不改变摘要的原有步骤边界：收到执行内容时先关闭初始步骤，再发送摘要段落；进度说明仍使用独立的进度步骤，不能把所有内容一直包在未结束的初始步骤中。

长任务只保留一个“执行中”状态和 Lark 原生运行指示，不按分钟追加心跳、耗时、最近工具事件或“暂无新进展”行。正文保留模型实际提供的思考摘要与进度说明，不从工具成败推断重要性，也不在摘要缺失时编造内容。普通工具失败在隐藏工具模式下不刷屏；整个任务失败、中断及执行流异常仍明确显示，未收到结束确认不得标为成功。进度同步失败会自动切换到一条可编辑的 Markdown 富文本进度消息，沿用原回复位置；创建使用固定 UUID 去重，后续完整覆盖更新，不重放投递结果不明的 COT 增量。网络失败最多尝试 4 次（重试间隔 1/3/10 秒），权限或参数明确拒绝不重试；连续失败耗尽后停止自动尝试，最终结果仍独立发送。旧过程消息不再更新，接续消息只显示执行状态与最近进度片段，不补造丢失的历史；没有新内容时不重复更新。Codex 明确标记的 commentary 会及时转发，不缓存到下一次工具调用。

单个 COT 面板满 30 分钟或触及平台编辑次数限制时，会创建接续面板，并向原消息／话题发送“任务仍在继续，尚未完成”的通知。旧面板关闭后的“任务已完成”标题由 Lark 控制，仅表示该展示分段关闭；任务是否结束以独立的结束回复为准。新面板保留同一 run 标识，换卡不新建 Agent 会话、不重放工具操作；任务已经结束时不会因面板时长而发出续跑通知。

Codex 明确标记的 commentary（完整阶段进展、确认问题）会独立实时回复到原聊天／话题，不依赖 COT 面板或其恢复状态。独立进度和恢复进度与结束答复一样使用原生 `post` 消息的 `md` 元素，交由飞书渲染加粗、列表、代码和链接；不会把 Markdown 当成 `text` 消息原样展示，也不通过改写 Agent 原文来修复格式。发送使用固定 UUID 做有界重试；只有拿到消息回执后，才从最终／中断回复的积压文本中移除该段，失败时保留未确认送达的部分。思考摘要和没有明确阶段标记的旧协议文本不走这条独立出口。

`/model` 仅管理员可用，从当前工作目录下的 Codex `model/list` 读取可选模型与思考程度，不使用写死的 GPT 列表；隐藏模型不展示。示例：`/model gpt-6-astra xhigh`。省略思考程度时使用目录中该模型的默认值；保留 `gpt6`、`ds` 别名（`ds` 默认 `max`）以及 `/model <slug> <provider> [effort]` 旧语法。已有外部 provider 别名在 provider 已配置且本地 `models.json` 有元数据时也会列出。模型名、provider 或思考程度无效，以及目录读取失败时，都保留当前设置。读取目录不启动推理，不清空历史，不中断运行中的任务。

如果要列出其他 provider 的模型，先在 Codex 的 `model_providers` 中配置该 provider，再把它的 Codex 模型目录放在 `$CODEX_HOME/model-catalogs/<provider>.json`（默认在 `~/.codex` 下）。只显示可见且思考程度有效的模型，不替换默认目录。选中后，当前会话保存对应的 provider 和目录路径。能列出模型不代表上游授权已验证。

按群独立路由可在当前 profile 的 `preferences.chatModelOverrides[chat_id]` 配置 `model`、`modelProvider` 和可选 `reasoningEffort`。这是管理员配置；provider 名引用现有 Codex 用户配置，不保存密钥。未绑定的群保留原模型设置；显式绑定无效或原生 Codex 返回的选择不匹配时拒绝运行，不退回订阅模型。可选 `modelCatalog` 指向描述该模型的 Codex 模型目录 JSON（`model_catalog_json`）：缺省时 Codex 会把未知 slug 按 272k/95% 兜底，长会话因此被判定超限，并用**上一个模型**做压缩，新 provider 会拒绝该模型名。

`/Fast` 和 `/Ultra Fast`（也可写 `/ultrafast`，不区分大小写）只对 Codex 的管理员开放，按群或私聊保存。两档互斥，重复同一命令关闭并明确恢复标准速度，不改变模型或思考程度，也不中断正在执行的 turn。开启前查询当前模型路由的 Codex 速度能力和功能开关，不支持或无法读取时保持原设置。切换模型或 provider 后恢复标准，避免将旧档位带到不兼容的路由。设置随下一次新运行生效，不需要重启 Bridge。

### 原生 AGY 和剩余额度

在全权限 Codex profile 里，如果本机已登录的 AGY 提供相应模型，管理员可从
`/model` 选择 `gemini-4-hydrogen`、`gemini-4-neon`、`gemini-4-carbon` 或 `claude-opus-5-5`。
列表显示各模型实际支持的思考档位，例如 `/model claude-opus-5-5 high`。
选 GPT 或发 `/model default` 切回 Codex。
仅影响本群或私聊下一次 IM 运行，不打断正在跑的任务，不影响会议、任务或调度。

Bridge 通过 [官方 ACP](https://antigravity.google/docs/ide/extensions/acp/#other-clients)
启动原生 `agy acp`，不用反代，也不导出 OAuth 凭据。只有机器人所有者或管理员
可以发起 AGY 运行。运行保留 AGY 的 `--sandbox`，沿用当前 profile 的全权限设置，
加 `--dangerously-skip-permissions` 自动批准工具操作。不放宽受限 profile 的权限；
AGY 运行失败不会自动切回 Codex。

当前会话直接发的图片和文件可以交给 AGY。Bridge 校验原图哈希和 profile 的附件限制。
每条请求最多内联 5 MiB，超出内联预算的图走已验证的本机原件引用，前提是原生接口支持。
校验失败会说明原因，不只传正文，也不把被拒绝的补充悄悄排队。普通文件留在飞书原消息，
AGY 需要用到时才通过当前 Bridge profile 下载。引用里的旧附件、卡片、合并转发、音视频
不转交。交付大文件或外部文件链接默认使用私有云存储生成经核验的有时效预签名下载链接，
不默认上传飞书云盘，也不把本机引用当成交付链接。

AGY 运行中收到补充时，Bridge 先校验新图片，再等已观察到的工具收尾，用 ACP v1 取消旧一轮。
旧一轮确认结束后，补充在同一个原生会话中接着处理。若取消信号与自然结束撞在一起，
补充走正常下一轮。不会重发原任务，也不会切换执行器。

AGY 运行及同一会话内接续的补充不设固定总时限。连续 30 分钟没有新执行信号，没有
已确认在跑的工具，也没有活跃的原生子代理、后台任务或子进程进展时，AGY 空闲检测才会停止该轮。另行配置的 Bridge 探活仍生效，也可
用 `/stop` 手动停止。结束回复会区分超时、中断和原生退出，不自动重跑结果未确认的请求。
AGY 模型服务的 HTTP 错误或执行器内部报错（`agent executor error`）即使以普通文本随会话终止返回，也按失败处理，不发送完成标记，
不替换已有的会话绑定；其中模型表瞬时刷新丢键导致的 `unknown model key MODEL_PLACEHOLDER_*` 会先在同一会话与同一模型上拉起新 ACP 进程做最多两次有界接续，仍失败则安全中止。

飞书进度面板显示 AGY 写给用户的简短说明：在核对什么、看到了什么证据、下一步要验证
什么。关闭工具明细后，面板仍显示这些说明，不用工具调用次数填充。只显示 AGY 已明确
发出的公开说明，不读取内部思考来补内容。面板说明不会另发群消息。
有影响后续方向的发现、完成重要阶段或遇到阻塞时，AGY 可以在任务结束前发一条简短的
文字进展，回复原群或原话题。关掉进度面板也能收到。例行步骤不单独发，每次运行上限
为三条不重复的进展。内部思考、工具参数和输出不发送，最终答复仍在任务结束后单独发。

本机管理员可在 Codex profile 中设置
`agyMemory: { "workspace": "/absolute/workspace", "vault": "docs" }`，
让 AGY 查询已有的 Obsidian 库。仅在配置的真实工作目录内启用，库也必须在该目录下。
会话工具通过官方 `obsidian` CLI 按需搜索、读取 `memory/` 下的 Markdown 笔记，
不开放写入，不修改原生终端沙箱。

Codex 和 AGY 各自保留原生会话。换执行器时接上当前群或话题最近最多 8 轮已完成
的对话文本，不带附件、引用、转发、工具输出、审批或其他群的历史。工作目录和权限
不同的会话不会互用。`/new` 重置当前范围内两边的会话；Codex 加速档位不适用于 AGY。

`/usage` 只允许管理员发起，分别查询本机 Codex 的 ChatGPT 登录和 AGY 的原生额度，
有重置时间时显示 UTC。不代表其他 Codex provider 的额度。AGY 查询需要 Linux/macOS
及 Python 3；未返回或查不到的额度不会显示成 0。

## lark-cli 身份策略

每个 profile 都使用当前 profile 的 lark-cli 目录：`~/.lark-channel/profiles/<profile>/lark-cli`。agent 子进程会收到指向这个目录的 `LARKSUITE_CLI_CONFIG_DIR`，所以一个 profile 里的个人授权不会共享给另一个 profile。

默认策略是 `bot-only`：lark-cli 使用应用 / bot 身份，不访问个人资源。当用户为了日历、邮箱、云盘等个人资源完成授权后，当前 profile 可以切到 `user-default`，保留应用身份，同时允许已授权的用户身份。owner/admin 可以在 `/config` 查看或切换这个策略；`/status` 会用 `lark-cli: app` 或 `lark-cli: user-ready` 展示当前摘要。

## 工作目录

每个 profile 都可以有一个默认工作目录：`workspaces.default`。新建 profile 时可以传 `--workspace <path>` 作为初始目录；没传时 bridge 会创建一个 profile 托管的默认工作目录。

下面只是 profile 里的字段片段，不要整段覆盖 `config.json`；请改对应 profile 下的 `workspaces` 字段。

```json
{
  "workspaces": {
    "default": "/Users/me/.lark-channel-workspaces/claude/default"
  }
}
```

bridge 会检查所选目录存在、是目录，并且不是 `/`、Home 根、系统目录或临时目录根这类范围过大的位置。工作目录只是 agent run 的当前目录，不是文件系统 sandbox；agent 实际能访问哪些文件仍取决于本机 agent 进程及其权限模式。

## 权限模式

推荐给用户配置的是 `permissions.defaultAccess` 和 `permissions.maxAccess`。新 profile 默认两项都是 `full`，以保持 bridge 的本地工具、授权流程、文件写入等能力完整可用。如需收紧权限，可以改成 `workspace` 或 `read-only`；收紧后本地工具执行、登录 / 授权流程、文件写入等能力可能受限。

下面只是 profile 里的字段片段，不要整段覆盖 `config.json`；请改对应 profile 下的 `permissions` 字段。

```json
{
  "permissions": {
    "defaultAccess": "full",
    "maxAccess": "full"
  }
}
```

模式映射：

| Bridge access | Claude permission mode | Codex mode |
|---|---|---|
| `full` | `bypassPermissions` | `danger-full-access` |
| `workspace` | `acceptEdits` | `workspace-write` |
| `read-only` | `plan` | `read-only` |

旧版 `sandbox` 字段仍可读取。bridge 保存 profile 后，会把该设置迁移为 canonical `permissions`。

## 数据目录

| 路径 | 内容 |
|---|---|
| `~/.lark-channel/config.json` | root config，包含 profiles 和 active profile |
| `~/.lark-channel/active-profile` | 最近选择的 profile |
| `~/.lark-channel/profiles/<profile>/sessions.json` | 会话状态 |
| `~/.lark-channel/profiles/<profile>/sessions.json.catalog.json` | agent-aware 会话索引 |
| `~/.lark-channel/profiles/<profile>/workspaces.json` | 当前和命名工作空间绑定 |
| `~/.lark-channel/profiles/<profile>/secrets.enc` | profile 本地加密 secret |
| `~/.lark-channel/profiles/<profile>/lark-cli/` | 当前 profile 的 lark-cli 目录 |
| `~/.lark-channel/profiles/<profile>/media/` | 附件缓存 |
| `~/.lark-channel/profiles/<profile>/logs/` | 结构化运行日志 |
| `~/.lark-channel/registry/processes.json` | 本机进程注册表 |
| `~/.lark-channel/registry/locks/` | profile lock 和 app lock |

设置 `LARK_CHANNEL_HOME=/path/to/state` 可以迁移整棵本地状态目录。`LARK_CHANNEL_LOG_DAYS` 可以调整日志保留天数。

## 访问控制

**聊天访问默认是私有的：开箱即用时，只有"你"能在私聊和群聊里用这个 bot。** 这里的"你" = 创建 / 拥有这个飞书应用的人（也就是扫码把 bot 建起来的那位）。bot 会自动从飞书查出谁是应用 owner，所以**一个人用聊天入口完全不用配置**——你私聊它、在任意群里 @它都正常工作，其他人的聊天消息会被静默忽略（bot 不会回"你没权限"，免得暴露自己的存在）。云文档评论按文档权限生效，见下文。

想让别的同事或某些群也能用，就把他们加进下面三类名单：

| 名单 | 控制谁 | 加入 | 移除 |
|------|--------|------|------|
| **允许私聊的用户** | 谁可以私聊 bot | `/invite user @某人` | `/remove user @某人` |
| **响应的群** | bot 在哪些群里对**群内所有人**响应 | `/invite group`（当前群）/ `/invite all group`（bot 所在的全部群） | `/remove group`（当前群） |
| **管理员** | 谁能改设置、并能在任意群用 bot | `/invite admin @某人` | `/remove admin @某人` |

> `/invite`、`/remove` 这些命令只有**你（创建者）和管理员**能发。命令里 @ 的是**对方**（不是 @ bot），bot 会自动把 @ 解析成对应的人，你不用手动去找 ID。

### 两种"畅通无阻"的身份

- **你（创建者）**：不受任何名单限制——私聊、任意群、所有命令都能用，而且**永远锁不死自己**：哪怕名单配乱了，回到 bot 私聊发 `/config` 总能进来。在飞书后台把应用 owner 转给别人后，bot 也会自动跟着切换。
- **管理员**：能私聊、能用 `/config` 等管理命令，而且**不受"响应的群"名单限制**——无论群在不在名单里，bot 都会回他们。适合给一起维护 bot 的同事。

### 几种常见配置

- **只给自己用** → 什么都不用做，默认就是。
- **让某个同事能私聊 bot** → `/invite user @他`
- **让某个工作群里所有人都能用** → 在那个群里发 `/invite group`
- **第一次配，想把 bot 已经在的群一次性全开放** → 发 `/invite all group` 一键拉取 bot 所在的全部群加入名单，之后再用 `/remove group` 删掉不想要的
- **再拉个人一起当管理员** → `/invite admin @他`

### 还需要知道的

- 改完**下一条消息**就生效，不用重启。
- **群里默认要先 @bot 才会回**（私聊不用 @）。这是另一个独立开关（`/config` →"群里需要 @ bot"），和上面的名单是两回事。
- 陌生人发消息一律静默丢弃，不会有任何回复。唯一的例外：有人在一个还没开放的群里 @bot，bot 会回一句友好提示，告诉他可以让管理员发 `/invite group` 开放这个群。
- 云文档评论按文档权限生效：能在支持的文档里评论并 @bot 的人可以触发回复。

### 高级：直接改配置文件

不想在飞书里点的话，`/invite`、`/config` 背后写的是 `~/.lark-channel/config.json` 中对应 profile 的 `access` 字段。空白名单表示这个名单没人，不表示所有人都能用。下面只是 profile 里的字段片段，不要整段覆盖 `config.json`：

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

`allowedUsers` / `admins` 填用户 `open_id`，`allowedChats` 填群 `chat_id`。手动找 ID 最简单的办法：让对方给 bot 发条消息（群里就 @ 它一下），然后看当前 profile 的日志：

```bash
grep '"event":"enter"' ~/.lark-channel/profiles/<profile>/logs/bridge-$(date +%Y%m%d).jsonl | tail -5
```

每行都带 `chatId`（群 / 私聊 ID）和 `senderId`（用户 `open_id`）。手改完后**重启 bridge**，或在允许的 admin 上下文里发 `/reconnect` 让它生效。日常调整还是 `/invite` / `/config` 更省事，直接改文件主要用于部署脚本预填。

## 云文档评论

云文档评论不再需要单独绑定工作目录或维护文档白名单。支持的文档评论里 @bot 后，bridge 会在同一个评论线程里回复。评论运行复用文档级 session key；没有记录过文档 cwd 时回退到用户 home 目录。

## 常见问题

**长任务做一部分就停**：先区分日志里的正常回合结束与 idle timeout。Lark 本身不是任务时限；阶段进度应通过 commentary 汇报，已授权且可执行的剩余工作不应等待用户反复说“继续”。需要跨回合持续目标时，可明确告诉 Codex：“创建持续目标：完成……并验证，直到完成或遇到真实阻塞。”需启用 Codex 原生 `features.goals`。app-server adapter 跟踪原生 `thread/goal/updated` 状态；目标 active 时保留进程并接收原生后续 turn，不注入自动“继续”消息、不解析回复文字判断完成。目标完成、暂停、阻塞、额度限制、运行失败或 `/stop` 时结束；普通问答仍是一轮结束。主机休眠、服务重启和网络故障不属于这一保证。

**bot 没反应 / agent 不回复**：通常是本机 `claude` 或 `codex` CLI 没登录，或者当前会话指向了不存在的工作目录。发 `/status` 看当前状态；`/new` 重开会话往往就好。

**agent 子进程假死（卡片停在最后一帧不动）**：支持 idle 探活。agent 一段时间没输出就会被 SIGTERM kill，卡片末尾会标出自动终止原因。默认关闭。开启方式：`/config` 设全局值（分钟），或 `/timeout 10` 只对当前会话生效；`/timeout off` 关掉当前会话的探活；`/timeout default` 清掉会话覆盖，回退到全局设置。

**图片发过去 agent 说看不到**：升级到最新版，0.1.0 之前的版本有文件名去重 bug。

## 测试与 CI

本地检查：

```bash
pnpm test
pnpm typecheck
pnpm build
```

`pnpm test` 包含 unit、integration 和 process-level adapter 测试。CI 在 macOS、Ubuntu、Windows 上执行 `pnpm install --frozen-lockfile`、`pnpm test`、`pnpm typecheck` 和 `pnpm build`。

## 可选：遥测（Telemetry）

默认情况下 bridge **不上报任何数据**：没有指标、没有日志离开你的机器，也不引入任何遥测依赖。下面这个钩子在你主动开启前完全是空操作。

想接自己的监控时，用环境变量指向一个 default export（或导出 `createAdapter`）`AdapterFactory` 的模块：

```bash
LARK_CHANNEL_TELEMETRY_MODULE=your-telemetry-package lark-channel-bridge start
```

该模块会收到每一条 `log.*` 事件，以及错误 / 指标钩子，转发到任何你想要的地方。接口从包根导出：

```ts
import type { AdapterFactory, TelemetryAdapter, TelemetryEvent } from 'lark-channel-bridge';

const createAdapter: AdapterFactory = (meta) => ({
  emit(event) {/* 上报事件 */},
  recordError(err, ctx) {/* 上报异常 */},
  recordMetric(name, value, tags) {/* 上报指标 */},
  flush(timeoutMs) {/* 冲刷缓冲事件 */},
});
export default createAdapter;
```

模块不存在、工厂函数不合法、或者 adapter 抛错，都会降级为空操作——遥测永远不会阻止 bridge 启动，也不会打断日志。

## 许可

[MIT](./LICENSE)

<img src="./assets/feedback-group-qr.png" alt="飞书反馈群二维码" width="360">

### Codex 响应流断开后的恢复

恢复及续跑前的历史检查使用 `thread/read` 元数据和 `thread/turns/list` 的
`itemsView: notLoaded` 分页，遍历全部轮次的错误；续跑使用 `excludeTurns: true`，
避免大型工具输出触发整段历史加载超时。取回已完成答复时只读最新一轮的 `summary`，
该视图保留末条 Agent 消息原文、不加载工具输出，并仍检查最终答复的 phase。
需要支持上述分页接口的 Codex（已验证 0.163.0）；接口错误、分页不完整或游标重复时
停止，不跳过安全检查，不清空会话，也不增加请求超时。

app-server adapter 不干预 Codex 自带重试，只在确认 turn 因传输错误失败后，在原 thread、provider 和 model 内最多额外恢复两次，间隔 1、3 秒。每次先回读历史：已完成则取回结果，仍在执行则继续监听；只有原 turn 确认为传输失败且 thread 已静止（`idle` 或 Codex 失败后的 `systemError`），才发送核对已完成操作、继续未完成工作的恢复指令，不重发原始任务或附件。失败 turn 中未经确认的最终答复不作为完成结果发送。未知错误、模型过载、额度、身份／权限错误及安全停止不走此恢复路径；停止或新消息触发中断时取消待执行恢复。历史无法核对、thread／turn 改变时停止；连续断流耗尽后仍显示真实失败。恢复次数按整个 bridge run 计算（包括原生 goal 后续 turn），不会新建 goal 或改变正常完成行为。

Codex 0.159.2 会把部分响应体传输异常标成 `codexErrorInfo: "other"`；兼容判断只匹配该运行时异常的固定前缀，不扫描用户或 Agent 的对话内容，优先使用结构化传输错误类型。参见 [OpenAI Docs：App Server](https://developers.openai.com/codex/app-server)。代码更新后，常驻 bridge 需重启才会加载。

### Codex 安全监测停止

若返回 `misalignment_policy_violation`（app-server 枚举为
`misalignmentPolicyViolation`），这是服务端停止了该 Codex 会话，
不是 Lark 权限错误、模型容量错误或普通网络失败。Bridge 保留原线程，
app-server 模式续跑前先只读检查历史；已有此错误时不发起 `thread/resume` 或 `turn/start`。
运行中收到同类结构化错误也立即结束，不输出尚未发送的完成答复。

请核对此前操作、用户授权范围和已发生的副作用，并保留线程/轮次/请求标识。
不要通过自动重试、更换模型、清空历史或改写提示来继续被停止的工作流。
服务端没有通用的恢复接口；错误类别也不等于确认用户违规或证明具体操作有问题。
代码更新后，常驻 bridge 进程需重启才会加载新版本。
参见 [OpenAI 官方处理指引](https://developers.openai.com/api/docs/guides/safety-checks/misalignment-monitoring)。

## 本地持久调度（Temporal，按 profile 启用）

到期执行的是本地 Bridge／CLI Agent，不是 AIRAX 平台 Agent。Temporal 保存工作流状态和
持久计时器；复用本地执行器、进程池和权限校验，不另建定时数据库或后台 shell。
每个调度使用独立的 `schedule:<调度ID>` 运行与会话标识，同一调度的后续执行只续接自己的历史。
首次执行会从来源聊天中兼容的 Agent 历史（相同 Agent、工作目录和权限指纹）原生分叉，
保留已有要求、资料引用等上下文；Codex 使用 `thread/fork`／`exec fork`，Claude 使用 `--fork-session`。
没有兼容历史时，使用创建时必填的完整 objective；分叉失败会明确失败，不静默丢弃上下文或续用原会话。
安全阻断检查仍然有效，CLI 版本须支持原生分叉。
普通聊天／话题保留原会话；人工新消息、追问和 `/stop` 不会进入或停止调度运行，调度取消仍走 `schedule cancel`。
调度沿用来源会话的工作目录、模型路由与权限，只读继承首次执行时的历史快照，不反向改写原会话；结果仍发送回原聊天／话题。
后续执行保留调度自己的结果，不自动同步之后的聊天消息。修改既有任务目标须取消原调度并重新创建。

在当前 profile 增加配置后重启 Bridge：

```json
{"scheduler":{"address":"127.0.0.1:7233","namespace":"default","workerId":"my-local-node"}}
```

地址只能是本机 Temporal 或私有 loopback 隧道。`workerId` 必须稳定且对本机安装唯一，
不要在另一台机器复用。本功能不创建 namespace、不修改服务保留期、不重启 Temporal。
未配置时不连接；worker 启动失败不影响普通聊天，但不能声称已提供调度服务。

Agent 在现有 Bridge 环境调用：

```bash
lark-channel-bridge schedule create --message-id om_当前用户消息 \
  --title "复核" --objective "复核已约定的文件，并把结果发回本会话" \
  --at "2027-01-12T09:00:00+09:00" --key "同一次请求的稳定键"
lark-channel-bridge schedule list --message-id om_当前用户消息
lark-channel-bridge schedule get 调度ID --message-id om_当前用户消息
lark-channel-bridge schedule cancel 调度ID --message-id om_当前用户消息
```

- 消息 ID 必须来自本次 Bridge 运行期间已接收的人类消息；由 Bridge 绑定请求者、会话／话题和
  当前工作目录，不接受调用方指定其他 actor/chat/cwd。仅 loopback API，token 文件为私有权限，
  采用与本地管理控制台相同的 OS 用户信任边界；拒绝浏览器 Origin 请求。
- `--at` 必须明确时区偏移。可选 `--every-seconds` 表示**每次成功结束后**再等该间隔，最少 60 秒；
  本版不支持 cron／按当地日历循环，不并发重叠，不集中补跑错过周期，每次循环 continue-as-new。
- 创建重试复用相同 key 和参数。`persisted: true` 只表示 Temporal 已持久登记，不表示已执行。
  去重和已结束记录的可查询期限受现有 namespace 的历史保留期限制，不是永久审计归档。
- 本机离线或 Bridge 重启时，等待中的任务留在 Temporal，worker 恢复后再执行。
  同一调度仍在执行或共享进程池已满时用 Temporal timer 延后，不强行打断其他运行；执行时重新校验权限、Agent 类型和工作目录，
  这些发生变化可能阻止旧任务。话题结果仍回原话题。
- 任务签名绑定 workflow ID 和本地队列，不能通过直接往共享 Temporal 塞参数来调用本地 Agent。
  应用签名密钥轮换会使旧任务签名失效。
- Activity 有心跳且仅尝试一次；运行中崩溃／外部效果不明时不盲目重跑，应先 `get` 并核对实际工作。
  单次本地执行上限 24 小时。取消先返回请求已接收，须 `get` 确认终态，不能撤销已完成的副作用。
- 正常 Agent 完成且取得飞书发送回执才算完成；失败状态及运行／发送引用通过 `get` 查看。

真实恢复测试使用独立测试服务，不连接生产隧道：

```bash
temporal server start-dev --headless --port 17243
pnpm build
BRIDGE_TEMPORAL_TEST_ADDRESS=127.0.0.1:17243 pnpm exec vitest run tests/integration/scheduler
```
