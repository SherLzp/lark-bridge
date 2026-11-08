# 复用现有机器人接入飞书任务

## 接入方式

`@larktask/aamp-feishu-task-agent` 是安装管理器，不能把它的 CLI 主入口当库导入。
Bridge 复用该安装器实际采用的 `@iluolyx/aamp-feishu-bridge@0.1.52-dev.5` 的任务模块，
而不是重新实现任务协议、上下文组装、结果解析和交付。

- 现有 `channel.onRawEvent` 提供唯一事件连接；注入现有 `channel.rawClient` 提供应用身份。
- 包的 `FeishuTaskBridgeRuntime` 负责注册、订阅、任务上下文、结果和任务状态。
- `src/task/bridge.ts` 仅适配权限检查、持久化执行领取、已有 `RunExecutor`/并发池和会话目录。
- AAMP 的客户端接口由进程内适配器实现；不申请邮箱，不连接 AAMP，不启动另一个 agent 服务。
- 每个任务使用 `task:<GUID>` 会话和当前 profile 的默认工作目录，不与群聊天串会话。

## 启用

1. 在开放平台打开**当前 bridge 已绑定的应用**，保留原聊天权限/事件。
   开通 `task:task:read`、`task:task:write`，订阅 `task.task.update_user_access_v2`，
   并发布权限/事件变更。任务智能体能力如果尚未对应用开放，需要先由平台开通。
2. 确认当前 profile 的 `workspaces.default` 是实际允许执行的目录。
3. 仅在现有配置文件的 `profiles.<当前 profile>` 内新增：

   ```json
   "task": { "enabled": true }
   ```

   不要用这段替换完整配置、账户或其他 profile。默认是 `false`。
   **显式启用会授权 bridge 使用现有应用调用任务智能体注册与任务订阅 API**；
   不创建新应用，不重新绑定，不更换凭据，也不自动申请用户 OAuth。
4. 部署已构建的代码后，按原有方式重启该 profile（进行中的运行会中断）。
   `/task` 查看就绪状态。注册/订阅失败时保留真实错误，聊天入口仍可用。
5. 由应用 owner 或当前 profile 允许的用户新建任务，把现有机器人设为负责人。
   结果回到任务评论/交付物，任务状态由包回写。以真实任务的执行与交付为验收，不能只看注册成功。

`/task stop <GUID>` 可以中断运行；删除、完成或移除机器人负责人也会停止对应本机运行。
`/task` 和 `/task stop` 都沿用 owner/admin 管理权限。

## 附件、定时与评论续跑

- **附件**：原包读取父任务、子任务和已有交付附件，下载临时链接；现有 `MediaCache`
  做内容哈希命名、`0600` 文件落盘和统一限额校验，图片传给现有 agent 的图像输入。
  整批附件都是必需输入，下载失败/超限不得静默跳过后继续执行；默认每次 10 个、
  单文件 25 MB、总计 100 MB，沿用 `profile.attachments` 配置。网络响应另有 50 MB 硬上限。
  输出的文件、文本和链接交付继续由原包上传/回写，不新增交付系统。
- **定时/重复任务**：给飞书任务配置提醒或重复规则。创建时原包先等待，不提前执行；
  接收飞书的 `task_reminder_fire` 后派发，每个提醒事件只领取一次。
  时间、时区与重复规则由飞书持有，不添加本机 cron 或轮询，也不按描述文字猜调度时间。
- **评论续跑**：新增应用 owner 的人类评论触发新一轮，沿用原包的 owner-only 权限，
  app/bot 评论不触发。继续同一 `task:<GUID>` 会话；运行中收到评论时顺序排队，
  前一轮交付落盘/回写完成后才开始下一轮。重发或修改同一条评论不重复执行。
  删除任务或 `/task stop` 同时取消运行和排队评论。

明确分配给本应用才执行。共享并发池无空位、执行失败/中断或缺少输入会进入待确认，
不冒充完成；可由 owner 新增评论明确重试。飞书须实际推送提醒/评论事件，仅接口注册成功
不能证明真实触发已就绪。

## 故障恢复

`profiles/<profile>/task-agent/claims.json` 在派发前原子落盘：任务创建按 GUID、
评论按 comment_id、提醒按 event_id 去重，兼容旧版仅 GUID 的记录。
同一触发不自动重跑，
包括重连、重复事件、进程崩溃和第三方包的短期去重记录过期。
执行已领取但中途失败时，检查实际本机副作用后由 owner 新增评论重试；
不要批量删除领取记录触发重放。
包的运行记录同目录存储，文件权限为 `0600`。损坏或无法持久化时拒绝执行。

## 更新与发布

主 bridge 的改动集中在独立任务模块、配置字段和连接生命周期接线；保留现有聊天实现。
第三方包精确锁版本，通过 `pnpm.patchedDependencies` 保留可复核的小补丁：
SDK 客户端注入、可等待的事件派发、失败信封检查、串行状态落盘、失败不误标完成、
必需附件的下载限额，以及跨轮交付落盘屏障。
补丁随仓库保存，不直接修改用户的全局包。

传递依赖的安全修复通过锁文件与有界 overrides 固定；SDK 的 `qs`/`protobufjs` 和
AAMP 包携带但本入口不使用的 `nodemailer` 不能重新落回审计已报告的问题版本。

构建时把补丁后的任务模块内联到 CLI；SDK/AAMP 协议依赖显式声明，避免 npm 安装后的
模块路径或 CommonJS/ESM 问题。进程内适配器不创建 AAMP 客户端。

后续 bridge 上游更新仍可合并，但不能保证零冲突。升级任务依赖时必须重新验证补丁和以下检查：

```bash
pnpm install --frozen-lockfile
pnpm exec vitest run tests/unit/task tests/unit/media tests/integration/bot/task-bridge.test.ts
pnpm typecheck
pnpm build
node dist/cli.js --help
```

还需运行聊天回归与真实任务验证；构建、mock 测试和应用注册均不等同于实际接入完成。

### Codex web citations on Lark

Codex native `cite` markers are not Lark Markdown. The Codex adapter binds
reference IDs from completed MCP source headers (including code-mode JSON
wrappers) to HTTP(S) URLs and renders ordinary Markdown source links in both
commentary and final answers. It preserves literal code examples and the original
business text; tool bodies are not published to obtain references. Lookups are
run-scoped, bounded, and reject credential-bearing or conflicting URLs. A reference
without a returned URL is rendered as an explicit unavailable-link notice, never
an invented link or a silently deleted citation. Native search or prior-run refs
without source metadata need direct Markdown links from the agent. Updating the
installed build requires restarting the bridge process before it takes effect.

Lark also requires whitespace outside strong-emphasis delimiters: `**Label: **`
becomes `**Label:** ` and `** 标签： **` becomes ` **标签：** `. The shared
Markdown rendering helper applies this syntax repair to posts, streamed/text
replies and answer cards. It preserves body wording, links, whitespace within
labels and literal inline/fenced code; it does not strip Markdown wholesale.
