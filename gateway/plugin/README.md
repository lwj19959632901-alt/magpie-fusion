# Weave（magpie-fusion）

把 **Fusion / Swarm / Advisor 三种工作流**挂到 Magpie 上，0.22.0 起只有
`weave/fusion`、`weave/swarm`、`weave/advisor` 三个固定调用 id：每个模式一组
Lead+Worker 组合，模式即身份（`id` 恒等于 `workflow`，用户不能改 id）。请求进入
Magpie 后，插件在本进程内完成编排：规划、委派、共享看板、独立验收、顾问审阅；
工具调用以 `tool_use` 注入客户端，由客户端原生执行后以 `tool_result` 续请求，
最后自己产出 Anthropic Messages 响应。插件不会连接任何远程端点：`api` 字段是
不可达哨兵 `http://127.0.0.1:1/weave`，所有响应由 `loader.fetch` 自产。

对外插件清单名称为 **Weave（织流）**；0.21.0 起 `provider id` 为 `weave`、模型前缀为
`weave/*`（旧 `fusion/...` 选择需重新选为 `weave/...`，并用 `magpie plugin login weave`
或 UI「本机 Weave（无需密钥）」重新登录一次）；数据目录 `~/.magpie-fusion/`、
环境变量与 SQLite 结构保持兼容。

## 0.22.0 三种固定模式与全新面板（2026-12-21）

- **三个固定调用 id**：只服务 `weave/fusion`、`weave/swarm`、`weave/advisor`，每个
  模式一组 Lead+Worker 组合，模式即身份。删除：最多 12 条用户自建组合、可编辑 id、
  `-2`/`-3` 自动后缀、新建/复制/删除行、幽灵 id、未知 id 静默回落第一个组合的旧行为。
- **显式 400 契约**：旧调用 id（`weave/auto`、`weave/demo`、任何自定义 id）得到明确
  错误而非静默重定向——HTTP 400，OpenAI/Responses 错误体带
  `weave_mode_not_configured`，插件返回 `x-should-retry: false`（Magpie 消费该头后再
  序列化，客户端看到普通 400），无 failover、无模型冷却。文案列出已配置调用 id、绝不
  回显请求的 id：未知 id 得到「Weave 只有 weave/fusion、weave/swarm、weave/advisor
  三个调用 id，请求里的 id 不是其中之一。已配置的调用 id：<list>。」；已停用模式得到
  「…模式已停用…请在 Weave 面板启用后再试。」；未配置模式得到「…模式还没有配置…
  请在 Weave 面板配置后再试。」。只有**已配置且已启用**的模式才注册（健康态下注册表
  恰好等于已启用模式；hot 文件异常等降级态保持旧的只增行为）。
- **pairs.json 与惰性迁移**：文件仍是 `{schemaVersion: 2, hot, pairs: [...]}`，无
  schema 升级。写入严格：最多 3 条、`id === workflow`、固定 fusion/swarm/advisor 顺序、
  可选布尔 `enabled`（只写 `false`）。旧文件（`auto` 行、超 3 条、重复 workflow、任意
  id）读取时**在内存中**归一化，读永不写盘：每模式 id 等于模式名的行胜出，否则该
  workflow 首行改名胜出，其余丢弃（丢弃/改名都打日志）；旧式非 hot 文件的
  `leadModel`/`workerModel` 选项仍在显式 `auto` 行并入 fusion 槽位前覆盖它。第一次严格
  写入（面板保存或 CLI）非空且非规范的文件时，原始字节备份到
  `pairs.json.legacy-<原字节 SHA-256 前 12 位 hex>.bak`（wx + fsync，永不覆盖；已有相同
  字节备份算成功，不同字节以 `pairs_backup_conflict` 中止）。**旧调用 id 只在用户重新
  选择模式后失效**——升级后请把客户端里的 `weave/auto`、`weave/demo` 等旧选择重选为
  三个模式 id 之一。
- **仅显式 fallback、计算名字**：`leadFallbacks` 不再跨组合派生——没有显式列表的组合
  只有自己的 lead 一条路由。每组合自定义 `name` 字段删除：显示名永远按模式与
  lead/worker 计算（如「Fusion · lead+worker」）。
- **异步保存锁**：控制服务保存/重置改为定时器等待，不再忙等（2026-12-21 实测：竞争
  保存曾把整个插件宿主事件循环冻结完整等待时长——另一进程持锁 2 秒时约 1.9 秒，
  Node 22 与 Bun 1.4.5 同样；Magpie 把所有插件跑在同一个 Bun 进程，每个插件的流都
  一起冻结）。CLI 保留同步锁。协议不变，超时仍是 `PAIRS_LOCK_BUSY`。
- **目录新鲜度**：成员模型目录快照（`.generated/models.js`）自我刷新：失败按
  1s/2s/4s/8s/16s 退避后每 30s 重试；成功后按 TTL 重拉，TTL 从 10 分钟降到 60 秒
  （实测原因：宿主启动首拉与网关竞争失败 ECONNREFUSED，无重试时一个模态修复 209+ 秒
  不可见；Magpie 只在启动、每小时或手动刷新时重读 `provider.models()`）。
- **全新面板**：三张固定模式卡片（Fusion / Swarm / Advisor），每张卡片就是该模式的
  编辑器：Lead/Worker 选择器、该模式工作流选项、启用开关、「清空此模式」按钮、带
  「复制」的调用 id `weave/<模式>`。卡片状态：加载中 / 未配置 / 草稿 / 已保存 / 停用 /
  错误 / 不可用。面板在浅色/深色/壁纸模式跟随 Magpie 主题令牌（`--magpie-*`）——包括
  导航到控制页之后（此前控制页完全没有主题）：启动器经 URL fragment 把主题交给控制页，
  实时主题监听随后重新应用。复制在启动器用 `magpie.copy`、控制页经 text.copy 中继，
  失败退化为选中 id。id 输入框、新建/删除行按钮、12 条上限与 `-2` 后缀全部移除。衬线
  只在三个模式名；强调色只在小面积（rail、开关、焦点环、主按钮）；动效 ≤ 400 ms 带
  prefers-reduced-motion 降级；无内部滚动。
- **CLI**：`set|remove|enable|disable <fusion|swarm|advisor>`，目标就是模式名；三个模式
  以外的 id 是用法错误，`--workflow` 被拒绝。保留同步锁、套用同一份迁移备份；归一化带
  `auto` 行的文件时警告（CLI 看不到插件选项，套不上选项覆盖）。用法见「切换大脑」一节。

## 0.21.1 图片 URL 转发（2026-12-21）

- **图片 URL 交给 Lead**：Responses `input_image` 与 Chat `image_url` 里的公开
  http(s) 图片 URL（字符串或对象 `{url}`，`detail` 丢弃）现在转成 Anthropic URL
  图片块 `{type:"image",source:{type:"url",url}}` 交给 Lead，与 Magpie 0.1.6940
  （#10872）对齐；此前所有非 `data:` URL 都变成文字占位，模型看不到图。base64
  `data:` URL 的处理不变。
- **Weave 仍不下载**：插件只把 URL 交给 Magpie 网关 `/v1/messages`，由网关自己的
  下载防护在取图时判定解析后的地址。
- **显式占位**：本机、私网与保留地址（`localhost` 及 IPv4/IPv6 字面量，地址表与
  Magpie `netguard.Public` 一致）、URL 里带用户名或密码、非 http(s) 协议、非
  base64 的 `data:` URL 继续替换为明确的文字占位，不转发；`file_id` 占位不变。

## 0.21.0 调用 id 前缀改名（2026-12-20）

- **provider id / 调用 id**：provider id 从 `fusion` 改为 `weave`，模型调用 id 统一为
  `weave/<pair id>`；不可达哨兵改为 `http://127.0.0.1:1/weave`，面板/授权/错误文案与
  日志前缀同步为 Weave（`[weave]` / `[weave-plugin]`）。`workflow` 枚举 `fusion` /
  `swarm` / `advisor` 与显示名 `Fusion · ...` 保持不变。
- **兼容与自环**：请求里的旧 `fusion/<pair id>` 仍规范化到同一组合；出站引用中的
  `fusion/...` 与裸 `fusion` 继续按自环拒绝；模型目录同时过滤 `weave/*` 与旧
  `fusion/*`。数据目录 `~/.magpie-fusion/`、`FUSION_PAIRS_FILE` /
  `FUSION_MAGPIE_DATA_DIR`、`gateway-fusion.db` 与 schema 不变。
- **升级**：Magpie 模型选择器/客户端里的 `fusion/<pair id>` 改为 `weave/<pair id>`；
  插件账号用 `magpie plugin login weave` 或在 UI 用「本机 Weave（无需密钥）」重新登录。

## 0.20.1 移除旧 auto 默认车道与关闭本地遥测（2026-12-20）

- **没有内置默认车道**：`pairs.mjs` 不再要求或注入 `auto` 行；hot 文件的
  `pairs: []` 是合法空组合表；缺失/损坏文件在未设旧 `leadModel` 时也返回空表。
  `auto` 只是普通显式 id：可编辑、可删除，无特殊徽章，CLI `remove auto` 与
  其他 id 相同（仅旧式非 hot 文件保留旧选项覆盖显式 auto 行的兼容规则）；
  未知/已删 id 回落到当前第一个可用组合（空表时请求返回 400：未配置 `leadModel`）。
  面板每行都可删除；旧版 options 保存清空 `leadModel`/`workerModel`，且拒绝把
  旧版组合删空后写 `[]`（`[]` 仍是「回到 pairs.json」哨兵；hot 文件空表不受影响）。
  三张模式卡片按实际行统计，显式 auto 行算 Fusion。
- **本地遥测默认关闭**：引擎创建 store 时默认 `telemetry:false`，
  `gateway_usage` / `gateway_worker_calls` / `gateway_receipts` 三张统计表不再
  写入新行，`usageForTask`/`usageByRole`/`listWorkerCalls`/`listReceipts`
  返回空/全零；任务状态、事件溯源、Swarm 看板照常持久化。插件仍无任何外发遥测；
  `createFusionEngine({telemetry:true})` 可显式开启，直接 `createGatewayStore`
  默认仍为 `true` 兼容库调用；旧数据库里已有的统计行不会自动删除。

## 0.20.0 全栈优化（2026-12-20）

针对 Magpie 0.1.6912–0.1.6923 复核（该区间插件侧仅新增文件夹型插件发现 `magpie-plugin.json`，插件运行时契约、`also` 路由与协议映射无变化；0.1.6923 release 仅 TUI 渲染改动（tuidrive 屏幕读取优化）；隔离网关按最新 release 0.1.6923 实测）：

- **原生 OpenAI Responses API**：模型在原有 `npm: "@ai-sdk/anthropic"` 之上声明
  `also: ["@ai-sdk/openai"]`，`/v1/responses` 原样 relay 到插件 `fetch`；
  `/v1/models` 的 `weave/<id>.native_endpoints` 同时列出 `/v1/responses` 与
  `/v1/messages`。新增 `gateway/responses-codec.mjs`：请求归一化
  （`instructions` / `input` / `tools` / `function_call` / `function_call_output` /
  `max_output_tokens`）、Responses JSON、SSE 事件流（`response.created` /
  `in_progress` / `output_item.*` / `content_part.*` / `output_text.*` /
  `function_call_arguments.*` / `completed` / `failed`，`sequence_number` 递增）、
  Responses 错误信封与取消/499/503/500 处理；方言识别优先级为显式头/body →
  Responses 标记 → OpenAI 标记 → 路径（`/responses`、`/chat/completions`）→
  Anthropic 默认。宿主不支持 `also` 或未声明时仍由 Magpie 翻译回 Anthropic
  （兼容路径已实测）。不声明 `compaction` / `seals`。
- **三模式显式面板入口**：顶部 Fusion / Swarm / Advisor 三张模式卡片显示各模式
  状态（未配置 / 已保存 / 草稿）、已有组合与调用 id `weave/<id>`，点击定位；
  该模式尚无具名组合时提供「一键创建」草稿（克隆首个可用组合或旧选项的角色模型，
  新 id 同会话不复用，保存后生效）。行内 workflow 改为三选一分段控件，新增未保存
  提示、重置二次确认、加载状态与窄屏布局。
- **控制服务与引擎生命周期**：`probeFusionService` 统一截止时间覆盖连接/头/慢
  响应体；控制页模板自检，`Origin: null` 仅对 JSON API 放开，错误脱敏，请求体
  中止/过大处理。`dispose()` 幂等、拒绝新租约（503）、中止活跃回合并有界 drain；
  租约在 `onSettled` 释放；配置签名包含 `leadModel` / `workerModel` / `pairs`，
  路由缓存按签名复用；非法 `servicePort` fail-fast、元数据写失败不阻断、端口占用
  健康探测/只读 standby/指数退避；SSE 边界、迟到 JSON 错误、499、通用 500 与
  content-length 重算。
- **后端可靠性**：协调器中止/逐出安全、会话桥取消判定与 CoW 下游修复、存储幂等
  上限/状态缓存/索引/`PAUSED` opt-in/`error` 列、pairs/models 缓存 TTL 与
  `engineCacheKey` 防碰撞/刷新 close、LLM SSE 游标式增量解析。
- **验证**：全量测试与隔离 Magpie 0.1.6923 真机冒烟 10/10（Anthropic 非流式/流式
  回归、Responses 非流式/流式、多段上游文本合并、工具调用/结果往返、流式工具调用、
  错误信封）。

## Magpie 网关流式提交适配（0.19.0）

针对 Magpie 0.1.6873（#10269）按候选遵循上游 `X-Should-Retry: false` 与远程 Magpie 会话上限（#10166）的行为：

- **流式响应延迟提交**：`respond(stream: true)` 不再在 0 ms 后抢先提交 SSE 200，而是等首个真实输出字节（首个 `text_delta` / 错误响应体）或回合结束/中止。首个输出前到达的任意延迟拒绝，都会以真实 HTTP 状态码、`Retry-After` / `Retry-After-Ms` / `X-Should-Retry` 与 JSON 错误体返回给外层 Magpie，因此 #10269 的「本候选不原地重试、其他候选仍可接替」对流式请求同样生效。
- **提交后的流边界不变**：一旦已有 SSE 输出，后续失败仍只能以流内 `event: error` 结束（无法再改状态码/响应头）；正常提交的流仍以 `event: ping` 开头，随后 `message_start` → 内容事件 → `message_stop`。
- **等待期保活归外层网关**：首个输出前插件不再提前发 ping；Magpie 自己的 held-stream 保活（`keepHeldAfter`，未设置时默认 3 s）会在等待上游响应期间向客户端发送 SSE 注释。若宿主把 `keepHeldAfter` 设为负数（`heldNever`），客户端会等到首个真实输出或终态错误才收到字节。

## Magpie 网关重试契约适配（0.18.0）

针对 Magpie 0.1.6860–0.1.6870 网关的模型未服务拒答缓存（#2780）与统一重试提示：

- **响应头透传**：`httpJsonFetch` 把上游响应的原始 headers 一并返回（缓冲与 SSE 流两条路径），`callMessages` 从 `Retry-After`（秒或 HTTP-date）、`Retry-After-Ms`（优先）与 `X-Should-Retry` 解析重试提示，写入 `llm_upstream_status` 的 `retryAfterMs` / `shouldRetry` / `retryHeaders`（仅白名单三项）。
- **Lead 冷却与终态错误**：可切换失败的冷却时长取 `max(leadCooldownMs, Retry-After)`；`leadCooldownMs: 0` 仍完全关闭冷却。全部 Lead 路由失败时，终态错误保留最后一条路由的真实上游 HTTP 状态码和重试头（无状态时仍 502）。
- **Advisor / Swarm**：Main 与 Coordinator 的终态调用失败同样把真实上游状态码与重试头写回响应；Swarm 多路由失败透传最后一条路由的状态码与重试头。
- **Worker 重试**：有界传输重试遵循网关提示——`X-Should-Retry: false` 或正数 `Retry-After` 时不再重试；无提示的 5xx/超时/不可达仍重试一次。
- **OpenAI 兼容方言**：`adaptResponse` 改写 JSON 错误体时保留原有响应头（含 `Retry-After` / `X-Should-Retry`），仅更新 `content-type` / 移除 `content-length`。
- **边界**：SSE 流已启动后的错误只能以 `event: error` 结束，无法再改 HTTP 状态码/响应头；0.19.0 起首个输出前的任意延迟失败都返回带真实状态码与重试头的 JSON 错误。

## Magpie 0.1.6852–0.1.6855 适配（0.16.0）

- 面板 `titles` 与登录方式 `labels` 本地化（zh / zh-TW / en）；清单新增内嵌 SVG `magpie.icon`，provider 配置带 `website` 链接（`...was` 允许已有配置覆盖）。
- 模型条目透传 `maxContext`：仅当目录快照中主 Lead 的 `maxContext` 为正且大于该 pair 的 `limit.context` 时输出（经 `normalizeContextLimit` 钳制），否则省略。
- 懒加载面板尺寸监听：可选 `ResizeObserver` 观察 `documentElement`/`body` 并按帧合并回调；无 `ResizeObserver` 时不报错、保持原有 `postSize` / window resize 行为。
- **路由与网关地址**：内部出站调用与模型目录刷新都按 `input`/宿主注入的 `MAGPIE_ADDR` 解析网关（默认 `http://127.0.0.1:3425`；`0.0.0.0`/`[::]`/`:port` 归一回环，非 http 或畸形值回落默认）。`group/<id>` 路由组 id 可直接用作 lead/worker/verifier 模型。
- **会话与负载**：客户端 `x-magpie-session` 透传到内部 Lead/Worker/verifier 回连调用，Magpie 路由追踪、会话亲和与 `stays=session` 路由组能看到真实执行模型；每个 pair 模型请求进入/释放时用 `input.magpie.load("weave", {<pair id>: 0–100+})` 上报并发占用（`magpie.maxConcurrency = 2` 在途 2 个记 100%，空闲 0%），供「Busy models last」路由读取；宿主没有 `magpie.load` 时静默跳过，上报抛错不影响请求。0.1.6854 / 0.1.6855 是宿主侧过时配置与路由视图修复，无新增插件契约字段。

## Magpie 路由组适配（0.17.0）

- **模型引用**：`leadModel` / `workerModel`、pair 的 `lead`/`worker`/`leadFallbacks` 与 Swarm `verifierModel` 接受 `provider/model`、`group/<id>` / `auto/<model>`（可带 `:<effort>` / 尾部 `[1m]`），以及 `GroupFor` 可解析的裸组名/id（`Opus anywhere`、`opus-anywhere`）或裸模型 id（`glm-5.3`）；`dumate/`、`/x` 等畸形斜杠仍拒绝。
- **目录与面板**：`maxContext` 多一级 `max_context_window` 回退；路由组条目按精确/裸别名/slug/`auto-<slug>`/显示名匹配主 Lead 元数据，歧义时不猜测；面板把这些 `group/*`、`auto/*` 条目放进最前的「路由组」分组，其余按 provider 分组，手填裸组名可校验并保存。
- **自环与递归边界**：`weave/...` 与裸 `weave`（含 `:<effort>`/`[1m]`），以及旧 `fusion/...` / 裸 `fusion` 继续拒绝。⚠ `/v1/models` 不含路由组成员列表，插件无法检测包含 `weave/*`（或旧 `fusion/*`）的路由组；若把它用作模型槽会回连本插件递归，请让路由组排除 `weave` 与 `fusion`。

## 安装

仓库根目录的 `package.json` 就是 Magpie 插件包（`main` 指向
`gateway/plugin/index.mjs`，`magpie` 清单名称 `Weave` 并声明 Weave 面板 / 选项）：

```bash
# 1. 装进 Magpie（GitHub 仓库；Bun 把它装进 ~/.config/magpie/plugins/node_modules）
magpie plugin add github:lwj19959632901-alt/magpie-fusion

# 2. 登录一次（keyless 方法也要一条账号条目，Magpie 才会运行 loader）
magpie plugin login weave
# 或在 Magpie UI 里点 Weave -> 使用「本机 Weave（无需密钥）」登录

# 3. 重启 Magpie 完成首次安装；之后改组合不需要重启
```

也可以在 Magpie 的 Plugins → Discover → **Unofficial, on GitHub** 里找到
Weave 直接安装（仓库带 `magpie-plugin` topic）。本地开发时仍可
`magpie plugin add <仓库根目录或本目录路径>` 原地运行。

配置并启用至少一个模式后，`curl http://127.0.0.1:3425/v1/models | grep weave` 应出现
对应的固定调用 id（`"id":"weave/fusion"` 等；只有三个模式 id，只有已配置且已启用的模式才注册）。

> **代码布局依赖（必读）**：`gateway/plugin` 目录**不自包含**。`index.mjs` /
> `engine.mjs` / `routes.mjs` 用相对路径复用仓库里的 `gateway/*.mjs` 与
> `src/paths.mjs|state.mjs`（不复制引擎，避免双份漂移）。根 `package.json` 的
> `files` 已把这些引擎文件列进包，所以从 GitHub / npm 安装后相对 import 仍然
> 有效；`magpie plugin add <本地路径>` 则原地运行（Magpie 的 `spec` 记录该路径）。

## 配置（options）

配置事实是 `~/.magpie-fusion/pairs.json` 里的三个固定模式槽（见上面 0.22.0 一节与
「切换大脑」）；下表的插件选项只剩兼容意义。模型引用接受全限定 `provider/model`
（provider 段需是 Magpie 里已有供应商；模型 id 本身可以带 `/`，按第一个 `/` 切分）、
路由组引用 `group/<id>` / `auto/<model>`（可带 `:<effort>` / `[1m]` 后缀），或
`GroupFor` 接受的裸组名/id（如 `opus-anywhere`、`Opus anywhere`）、裸模型 id；
并按模式的 `workflow` 复用为不同角色：

| option | 含义 | 默认 |
| --- | --- | --- |
| `leadModel` | 旧版 Lead（Fusion）/ Coordinator（Swarm）/ Main（Advisor）模型，例如 `dumate/kimi-k31`；仅在旧式非 hot 文件的显式 `auto` 行并入 fusion 槽位前覆盖它 | 空 |
| `workerModel` | 旧版 Worker（Fusion）/ 默认命名工人（Swarm）/ Advisor（Advisor，无工具）模型，例如 `workbuddy/hy4flash`；同上 | 空 |
| `pairs` | 旧版面板保存的组合表（数组）；**非空 = 旧版运行时事实源**，但被 `hot:true` 文件覆盖 | `[]`（= 文件侧生效） |
| `servicePort` | loopback 控制服务端口；只绑定 `127.0.0.1`，冲突时失败关闭 | `39427` |

**图形入口只有一处**：供应商编辑页里的「Weave」面板（`panel.html`）是启动器，
授权后导航到控制页上的三张固定模式卡片（Fusion / Swarm / Advisor）——每张卡片就是
该模式的编辑器（Lead/Worker 选择器、该模式工作流选项、启用开关、「清空此模式」、
带「复制」的调用 id），卡片下方一次「保存组合」落盘。`hot:true` 文件优先于所有
选项；只有旧版回退仍写 `pairs`/`leadModel`/`workerModel`（见「优先级」）。

### 工作流字段：`workflow` 与 `workflowOptions`

每个模式槽的 `workflow` 恒等于其 id（`fusion` / `swarm` / `advisor`，缺省或空串 =
`fusion`）；`workflowOptions` 是该工作流的小 schema：

| workflow | `lead` 槽 | `worker` 槽 | 额外模型 | `workflowOptions`（默认 / 钳制范围） |
| --- | --- | --- | --- | --- |
| `fusion` | Lead：只读规划/审查/验收 | Worker：持久执行与返工 | 验收器沿用 Worker 路由（shell-only） | `maxVerifierSteps` 12 / 1–64 |
| `swarm` | Coordinator：只读规划/拆片/仲裁 | 默认命名工人模型 | `verifierModel` 可空（默认 Worker 路由） | `maxWorkers` 3 / 1–4；`verifierMode` `auto\|off` / `auto`；`verifierModel` `""`；`maxWorkerSteps` 60 / 1–150；`maxReverify` 2 / 0–5；`maxReworkRounds` 3 / 0–10；`maxCoordinatorSteps` 64 / 1–200 |
| `advisor` | Main：持全部客户端工具，负责实际工作与交付 | Advisor：无工具，只读快照 | — | `mode` `on_demand\|proactive` / `on_demand`；`reviewEverySteps` 10 / 1–50；`autoOnFailures` 0 / 0–10；`maxConsultations` 30 / 0–999；`advisorTimeoutMs` 300000 / 10000–600000；`maxAdviceChars` 6000 / 500–20000；`maxSnapshotChars` 120000 / 20000–500000；`maxDeliveryReviews` 2 / 0–5；`maxMainSteps` 64 / 1–200 |

校验与兼容规则：

- 非法 `workflow` 在面板、CLI 与热保存（严格校验）里直接报错；手改的旧文件走宽松
  加载时回落 `fusion` 并打一行日志。
- `workflowOptions` 必须是对象；只保留该工作流的已知字段（未知字段忽略并 log），
  数字字段按表中范围 clamp，数字字符串也接受（面板/CLI 表单值）。
- Swarm 的 `workflowOptions.verifierModel` 非空时必须是可路由模型引用（`provider/model`、路由组引用或裸组名），且不能指向 `weave` 自身（含裸 `weave` 与后缀形式；旧 `fusion` 同样拒绝）；非 Swarm 工作流里的 `verifierModel` 被忽略。
- **只有非 `fusion` 行写出 `workflow` 字段**；`workflowOptions` 只在归一化后有键时
  写出；`enabled` 只在停用时写 `false`。
- 工作流、归一化选项与解析出的 verifier 路由都进入 `engineCacheKey`；改动后面板/
  CLI 热保存或下一条请求重建 engine，在途请求继续旧 engine 直到流结束。
- 模型显示名按工作流前缀生成：`Fusion · lead+worker` / `Swarm · ...` /
  `Advisor · ...`（0.22.0 起删除自定义 `name` 字段，显示名永远是计算值）；
  只有已配置且已启用的模式才注册模型。

🔴 **自环拒绝**：`weave/...` 与裸 `weave`（含 `:<effort>` / `[1m]` 后缀），以及旧
`fusion/...` 与裸 `fusion` 一律拒绝（Lead 与 Worker 两路、Swarm verifier、
leadFallbacks，构造时与每次出站 HTTP 前各断言一次），错误文案「lead/worker 不能指向
weave 自身」。把 `leadModel` 配成 `weave/...` 等于让插件递归调用自己。选项值若不是合法模型引用
（例如手改 `plugins.json` 写成 `kimi-k31/` 或 `/kimi-k31`），加载时会 **忽略该值并打
一行 log**，不会让每个请求都 400；裸组名/裸模型 id（如 `kimi-k31`、`opus-anywhere`）
是合法引用，会保留。

出站调用按宿主注入的 `MAGPIE_ADDR` 定位本机 Magpie 网关（默认
`http://127.0.0.1:3425`；通配地址归一回环，非法值回落默认），用 `node:http`
直连，不复用被 Magpie 打补丁的全局 `fetch`（那会剥掉 `x-magpie-*` 头并按
账号代理由宿主处理）。loopback 免密钥，`x-api-key` 固定为 `magpie`；若宿主开启
「本机也要求密钥」，宿主 preload 会替换成本机密钥。模型槽位支持 `provider/model`、
路由组引用 `group/<id>` / `auto/<model>` 与裸组名/id（可带 `:<effort>` / `[1m]`）；
内部调用透传 `x-magpie-session`，并按模式 id 用
`input.magpie.load` 上报并发占用（`maxConcurrency = 2` 为 100%）。

## 热保存（无需重启 Magpie）

Weave 面板是**启动器**：先通过 Magpie 的 Weave provider 授权门，再让自身 iframe
导航到 `127.0.0.1:39427` 的 loopback 控制页；桌面端 Sandbox 不能 fetch，这条
导航是唯一通道（Web 模式优先使用 `magpie.service`，没有则回退控制端口）。
控制页复用同一份 `panel.js`，从 `GET /state` 读权威组合，保存走
`POST /pairs {pairs, expectedRevision}`，「重新读取」走 `POST /reset`。

- **迁移**：热保存把整张表原子写成
  `{"schemaVersion":2,"hot":true,"pairs":[...]}`，写入是严格的——最多 3 条、
  `id === workflow`、固定 fusion/swarm/advisor 顺序、`enabled` 只写 `false`。
  `hot:true` 优先于非空 `options.pairs` 和旧 `leadModel`/`workerModel`；
  热保存不写 Magpie 选项。旧 `{pairs:[...]}` 文件读取时在内存中归一化（读永不写盘），
  第一次严格写入非空且非规范的文件时，原始字节先备份到
  `pairs.json.legacy-<原字节 SHA-256 前 12 位 hex>.bak`（wx + fsync，永不覆盖；
  不同字节的同名备份以 `pairs_backup_conflict` 中止写入）再重写。
- **生效**：下一条请求使用新组合；正在进行的请求继续用旧 engine，等其响应流
  结束后才关闭。控制页保存后请在 Magpie 点**一次「重新获取模型」**，让模型
  列表跟上：新配置的模式 id 立即出现，停用的模式在健康态下从注册表移除
  （hot 文件异常等降级态保持旧的只增行为）。
- **客户端**：改模式不需要重启 Magpie。已经打开的会话
  若仍持有旧上下文窗口，新开一个会话即可使用新声明。
- **并发**：服务内写队列 + 同目录 `.lock`（30 秒 stale 回收）+ 原始字节 SHA-256
  revision + 同目录临时文件 fsync/rename。两个并发保存一个成功、一个 409；
  409 保留未保存编辑并拉取权威 revision。0.22.0 起控制服务的锁等待改为定时器
  （不再忙等冻结事件循环；协议与超时 `PAIRS_LOCK_BUSY` 不变），CLI 仍直接走同一
  把同步锁，不调用服务、不读 token/端口元数据。非合作的手工编辑只受 revision 检查
  保护。
- **安全**：服务只绑定 `127.0.0.1`，严格校验 Host；只接受 `Origin: null`（CLI
  可无 Origin）。每进程 32 字节 token 只出现在一次性、60 秒 bootstrap nonce
  授权后的 HTML `<meta>` 里；bootstrap/UI 只接受浏览器导航（拒绝 CORS fetch），
  固定脚本、feed、URL、历史和 `.generated/control.js` 都没有 token。实际端点用
  `timingSafeEqual` 校验 `X-Fusion-Token`，body 上限
  64 KiB，响应 `no-store`。
- **失败关闭**：端口占用（尤其 `EADDRINUSE`）不换端口，
  `.generated/control.js` 保持 `{ready:false, hot:<持久化状态>, port:null}`。
  已知 hot 的启动器禁用保存/重置，绝不回退 `options.set`。hot 文件缺失或损坏
  进入显式错误态，不复活旧选项；修复文件后用「重新读取」恢复。401 表示 token
  已轮换，控制页显示「返回 Magpie 重新打开」，不会自行铸造 token。

## 切换大脑 / 执行者 / 工作流

「一个模式 = 一个固定调用 id」：`weave/fusion`、`weave/swarm`、`weave/advisor` 各对应
一组 Lead+Worker 组合，在模型列表里换一个 id 就是换一种模式。三组组合都可以直接在
**供应商编辑页的 Weave 面板**里改（每张模式卡片就是该模式的编辑器：两个模型下拉 +
该模式的条件字段 + 启用开关 + 「清空此模式」+ 保存，见下文「组合列表管理器」）。

文件是 `~/.magpie-fusion/pairs.json`（可用 `FUSION_PAIRS_FILE` 覆盖路径），
规范形状（`id` 恒等于 `workflow`，最多 3 条，固定 fusion/swarm/advisor 顺序；
`workflowOptions` 与 `enabled` 可选，`enabled` 只在停用时写 `false`）：

```json
{
  "schemaVersion": 2,
  "hot": true,
  "pairs": [
    { "id": "fusion", "lead": "dumate/kimi-k31", "worker": "workbuddy/hy4flash" },
    { "id": "swarm", "lead": "dumate/kimi-k31", "worker": "workbuddy/hy4flash",
      "workflow": "swarm", "workflowOptions": { "maxWorkers": 2, "verifierModel": "dumate/kimi-k31" } },
    { "id": "advisor", "lead": "workbuddy/hy4flash", "worker": "dumate/kimi-k31",
      "workflow": "advisor", "workflowOptions": { "mode": "proactive", "reviewEverySteps": 10 },
      "enabled": false }
  ]
}
```

`lead`/`worker` 必须是可路由模型引用形式的非空 id；provider 段是
`weave` 或旧 `fusion` 的条目会被跳过（自环，和 options 里填 `weave/...` / `fusion/...` 同样拒绝）。
旧文件（`auto` 行、任意 id、超过 3 条、重复 workflow）读取时在内存中归一化成三模式
形状——每个模式里 id 等于模式名的行胜出，否则该 workflow 的第一条行改名胜出，其余
行丢弃（丢弃/改名都打日志）——读取永不写盘，首次严格写入才备份原字节并按规范重写
（见「热保存」）。完全不填插件选项也可以：只要文件里有可用模式，插件就直接用文件里
的配置；文件缺失/损坏且旧选项填了 `leadModel` 时回落为该选项合成的 fusion 组合；
既没有可用模式也没填旧 `leadModel` 时组合表为空（不注册模型，对模式 id 的请求按
0.22.0 的 400 契约拒绝）。

### 工作流细节（0.15）

**Fusion（默认）**：Lead 保持固定 5 个内部工具与只读客户端工具面（写工具在代码
层排除）；Worker 以独立持久上下文执行，工具调用经客户端。0.15 增量：

- **自动验收车道**：`implement` 工单带非空冻结 `checks` 且 Worker 提交
  `completed` 报告时，自动启动 fresh-context verifier（独立 `createWorkerLoop`，
  仅客户端 shell 类工具面 + `fusion_submit_verification`，写工具构造上不存在）。
  验收器逐条执行冻结命令并提交结构化结果，写 `verification/completed` 事件。
  Lead 的 accept 读取 `verified` / `failed` / `unverified`：`failed` 必须带实质
  override 理由，记录仍保持 `failed`；没有 shell 工具时记
  `unverified + no_shell_tool`，不假装通过。插件自身从不执行任何命令。
- **委派环熔断**：同任务内相同规范化委派 digest 的第 3 次告警并继续，第 5 次
  拒绝且零副作用（不建工单、不调 LLM），写 receipt；计数只在新的用户轮次重置。
- `maxVerifierSteps` 控制 verifier 单次车道步数（默认 12，钳 1–64），由
  `workflowOptions.maxVerifierSteps` 配置，只有显式配置时才进入 coordinator config。
- 既有 Lead 流式（单路由引擎 token 级 `text_delta`）、failover、上下文预算、
  Worker 工具面收窄、requirements 逐字引用与 only-grow `allowedPaths` 语义全部保留。

**Swarm**：

- **Coordinator**（`lead` 槽）工具面 = 只读客户端工具（`leadToolsFor`）+
  `swarm_spawn` / `swarm_wait` / `swarm_post` / `swarm_read` / `swarm_verify` /
  `swarm_finish` + `fusion_read_state`。它在 worker 运行期间不能直接输出最终答复，
  必须用 `swarm_wait` 等待或 `swarm_finish` 收口。
- **命名 Worker**：工具面 = 客户端工具（`workerToolsFor`；`explore` / `text` 模式
  机械去掉写工具）+ `fusion_submit_result` + `swarm_post` / `swarm_read` /
  `fusion_read_state`。每个 worker 独立上下文、独立步数上限、独立 `allowedPaths`
  与冻结 `checks`；`dependsOn` 构成 DAG（拒绝自依赖与环），依赖失败时标
  `blocked(dependency_failed)`；可选 `workerModel` 经自环哨兵解析成独立路由。
- **共享 board**：`swarm_post` / `swarm_read` 与 worker 报告、verdict 都落 SQLite
  `gateway_swarm_posts` 表，`swarm_wait` 返回最新看板摘要；消息是数据，提示注入
  类文字不作为指令。
- **并发与路径门**：每波最多 `maxWorkers` 个 worker 并行 `Promise.allSettled` 推进，
  单个失败不拖死其它；implement 模式的写工具调用先经 `extractWritePaths` 与
  `allowedPaths` 检查，越界整步拒发并记错重试；多个 worker 的外部 tool_use 在同一
  客户端回合里由多 owner bridge 归属回各自 owner。
- **独立批次 verifier**：`verifierMode: auto`（默认）在 completed implement worker
  有冻结 checks 且未验证时启动（shell-only 工具面 + 批量提交）；对每个 worker 判
  `pass` / `fix` / `needs_human`。`fix` 自动把 findings 作为返工反馈重开同一 worker，
  最多 `maxReverify` 次，用尽转 `needs_human`；`off` 标
  `unverified(verifier_disabled)`，无 shell 工具标 `unverified(no_shell_tool)`。
- **`swarm_finish` 门禁**：summary 必填；有活跃 worker 或运行中 verifier 时拒绝；
  任一 `failed` 且没有实质 `verificationOverride`（去空白后 ≥12 字符且非占位词）
  时拒绝并列出失败项；`unverified` 允许但如实记录；可选 `requirements` 提供时
  逐条校验 `{index, met, evidence}`，`met=true` 必须带非空证据。完成后写
  `task/completed {snapshot:"swarm", verification}`，之后拒绝再 spawn。

**Advisor**：

- **Main**（`lead` 槽）保留客户端全部工具（含写与 shell），只排除 gateway 内部工具
  名。`on_demand` 模式额外得到无参数内部工具 `fusion_consult_advisor`：插件拦截
  调用（若同一步还混有外部工具则整步拒绝），把当前对话快照交给 Advisor，再把
  建议作为内部 `tool_result` 返回 Main，均不下发客户端。
- **`proactive` 模式**不暴露咨询工具：每 `reviewEverySteps` 个 Main 步（一次 Main
  LLM 请求算一步，同轮并行工具调用只算一步）触发中途审阅；连续 `autoOnFailures`
  次工具失败也可触发；Main 输出无工具的纯文本候选最终答复时先做最终审阅，发现
  实质问题时把 `<advisor-review>` 作为内部 user 消息注入主对话继续推进，最多
  `maxDeliveryReviews` 轮，达上限则带最后一轮意见交付并记 `delivery_review_cap`。
  该模式关闭 token 级流式（缓冲写出，避免未审阅的最终答复提前泄露给客户端）。
- **Advisor**（`worker` 槽）调用不带任何 tools、不流式，只收到
  `<transcript>...</transcript>` 快照与 `</transcript>` 之后的阶段说明（中途/最终
  文案分开以保住前缀缓存）。默认沉默 `NO_CONCERNS`（解析首个非空行，容忍 XML
  标签）；超时（`advisorTimeoutMs`）或不可用 fail-open 并记录
  `advisor_unavailable`；建议超 `maxAdviceChars` 截断加 `\n[truncated]`；快照超
  `maxSnapshotChars` 保留首条用户消息与最近消息并插入省略标记。
- **用量与状态**：Main 调用记 `role: "lead"`，Advisor 调用记
  `role: "advisor"`；`stateInfo/adminSnapshot` 暴露 workflow、模式、mainSteps、
  consultations、deliveryReviews、lastAdviceStatus 与分角色 usage。顾问不会以伪造
  工具调用出现在客户端，状态在控制服务 `/state` 与日志查看。

### 优先级：hot > 旧版选项 pairs > 旧版文件

优先级（高到低）：

1. **`pairs.json` 的 schema-v2 `hot:true` = 热保存事实源**：优先于所有插件选项；
   缺失/损坏则明确报错，绝不回退旧选项。见「热保存」。
2. **插件选项 `pairs`（非空数组）= 旧版运行时事实源**：只有旧版回退
   「保存组合」写它。非空时**整体遮蔽旧版 `pairs.json`**；schema-v2 `hot:true`
   文件始终先检查并优先，CLI 在 hot 模式的编辑仍然有效。列表按原样使用，不再
   注入或同步任何 auto 行；面板保存会把旧版 `leadModel`/`workerModel` 清空，
   避免它们覆盖显式 auto 行。手编进 `pairs` 的坏行会在面板上显示**行内错误**
   并阻止保存，不会无声丢行。
3. **`pairs: []`（空数组）= 旧版显式回到文件侧**（手编 options 或旧版面板留存的
   状态）；旧版选项保存拒绝把三个模式全部清空，避免误写 `[]` 意外解除遮蔽。写后
   宿主重启，`loadPairs` 回落到 `pairs.json`，遮蔽解除。
4. **旧版 `pairs.json` 文件**：读取时在内存中归一化成三模式形状。若文件里显式写了
   `auto` 且旧版 `leadModel`/`workerModel` 非空，仍按兼容规则覆盖该显式行（见下节），
   覆盖后该行并入 fusion 槽位；旧版选项保存清空这两个旧键后不再覆盖。

**空组合表**：hot 文件的 `pairs: []` 是合法空表（不注册模型，对模式 id 的请求得到
0.22.0 的「模式还没有配置」400）；旧版 `options.pairs = []` 仍是「回到文件侧」哨兵，
不是空表。

**旧版遮蔽期间 CLI 的边界**：`pairs-cli` 编辑的是文件侧。旧版面板保存过
（`pairs` 非空）之后，CLI 的 `set`/`remove` 不再影响实际路由，`list`
也读不到遮蔽态；要解除遮蔽（把旧版 `pairs` 选项置为 `[]` 并重启）或直接用面板
管理。反向陈旧性见「组合列表管理器」一节的 feed 说明。

**magpie 原生设置入口的显示**：magpie 插件设置的选项编辑器是**原始
JSON textarea**，`pairs` 数组会原文整段显示在里面。要改模式请用 Weave
面板（下拉选择、保存校验），不要在这里手编——手编的坏行虽然
不会 400，但会在面板上挂着行内错误直到修正。

### 旧选项覆盖显式 auto 行（兼容规则）

- **仅对旧式非 hot 文件里的显式 `auto` 行生效**：只有文件里本来就有
  `id: "auto"` 行且旧版 `leadModel`/`workerModel` 非空时才覆盖该行；覆盖后该行在
  归一化时并入 fusion 槽位。旧版选项保存会清空这两个旧键；一旦写出 hot 文件，
  文件优先级更高，本规则不再触及。
- 被覆盖时，显示名按**生效的 lead** 重算（0.22.0 起显示名永远是计算值），
  并打一行 log 说明覆盖了哪两个值。
- 被覆盖时 **不继承** 文件 auto 的 `contextLimit`/`outputLimit` —— 那两个
  上限是按旧模型算的，继续声明会让客户端发出新模型接不下的长度；改由解析器
  按「Lead 的目录窗口 → 默认 200000/8192」重算。`leadFallbacks`/`leadTimeoutMs`/`maxLeadSteps`/`leadCooldownMs`/`leadContextBudgetBytes` 属于编排与成本策略
  （换 lead、循环步预算、路由冷却、上下文老化），照文件保留。
- **选项为空 → 文件原样生效**（包括两个上限；文件里的自定义 `name` 在 0.22.0 起
  忽略，显示名永远按模式与 lead/worker 计算）。
- 只填了其中一个选项时按 key 各自覆盖：另一个仍用文件值。
- 选项值不是 `provider/model` 形式 → 忽略该值并 log；两个都非法则完全按文件。
  注意 `weave/...` 与旧 `fusion/...` 是合法形状，**不在加载期丢弃**：它们会在每次出站前被
  `routes.mjs` 断言拒绝（文案「lead/worker 不能指向 weave 自身」），这比
  静默忽略后继续用别的 lead 更容易发现。

### Lead 保险丝、步预算与自动换 lead（failover）

每个模式还有五个可选字段：

```json
{
  "pairs": [
    { "id": "fusion", "lead": "dumate/kimi-k31", "worker": "workbuddy/hy4flash",
      "leadFallbacks": ["dumate/kimi-k3", "glm/glm-5.3"],
      "leadTimeoutMs": 180000, "maxLeadSteps": 8, "leadCooldownMs": 60000,
      "leadContextBudgetBytes": 1000000 }
  ]
}
```

- **`leadFallbacks`**：备用 lead 的全限定 id 列表，**按序尝试**。校验：去重、
  排除本组合自己的 lead、拒绝 `weave/...` 或旧 `fusion/...` 段（自环）、最多 **4** 条。
  0.22.0 起**仅显式**：没有显式列表的组合只有自己的 lead 一条路由——旧的「卡住就换，
  正好换到另一组的 lead」跨组合派生已删除（一次单模式故障不该变成双模式账单）；
  显式列表会被清洗后原样使用，写了但全部非法时同样只剩自己的 lead。
- **`leadTimeoutMs`**：lead 单次出站调用的保险丝，毫秒，钳 5000–600000，
  **默认 180000（3 分钟）**。烧断即 abort 出站请求（顺带掐掉 magpie 自身
  的重试链），按超时处理走换 lead 路径。
- **`maxLeadSteps`**（2026-11-19）：Lead **单段内部循环的步数预算**，整数，
  钳 1–64，**默认 8**。Worker 续推不占预算；Worker 报告落定后重启的 Lead
  循环拿全新预算。一段内烧穿（例如编排工具与普通工具混用被拒、每次拒绝吃
  一步）会暂停本轮并记 `task/paused(lead_step_limit)`，提示文案里注明「步
  上限可通过组合配置调整」；死循环任务把它调大即可继续。改这个字段会重建
  该组合的引擎（缓存签名含步预算）。
- **`leadCooldownMs`**（2026-11-26）：lead 路由失败（可切换错误，或 degraded
  被切走）后的冷却窗口，毫秒，钳 **0–600000**，**默认 60000**，**`0` = 关闭**。
  冷却期内（含全新回合）先跳过该路由，改走上次成功回答的；全部路由都在冷却
  时回落原始顺序照常尝试。改这个字段会重建该组合的引擎（缓存签名含冷却值）。
- **`leadContextBudgetBytes`**（2026-11-26，阶段 3）：发往 Lead 的 **messages 数组**体积上限
  （字节；**不含 system/tools**），钳 **0–20000000**，**默认 1000000（1MB）**，**`0` = 关闭**。这是
  **成本上限，不是模型窗口**（两个 lead 实测窗口都是 1M tokens）。超预算时
  网关从**最旧的 tool_result** 开始，把内容换成固定占位符
  `[已省略的历史工具输出：<n> 字符；如仍需要请重新读取]`，直到请求回到预算内；
  `fusion_*` 编排结果、`is_error` 结果和**最近 12 条** tool_result 永不省略，
  消息与 tool_use/tool_result 配对也永不删改。占位符只含该块自身字符数（不含
  步数等变化量），所以同一块的省略结果是稳定的、可缓存的；省略只发生在
  **边界之后的历史**，稳定的前缀仍能命中 prompt cache。模型需要细节时可重读。
  `session.leadMessages` 永远保留全文（只改发给 Lead 的请求副本）；改这个字段
  会重建该组合的引擎（缓存签名含预算值）。

### 上下文 / 输出上限（contextLimit / outputLimit）

每个组合声明的窗口按**三级**解析：① 显式 `contextLimit`（上下文，钳
8000–4000000）/ `outputLimit`（输出，钳 256–65536）；② 目录快照
（`.generated/models.js`）里该组合 **Lead** 的真实窗口（同样经过钳制，
取不到或不是正数则跳过）；③ 历史默认 **200000 / 8192**。解析结果就是
Magpie 里 `weave/<id>` 模型条目的 `limit`：客户端按声明的上下文算预算与
压缩时机，声明小了会过早压缩。

- **声明反映的是主 Lead 的窗口，`leadFallbacks` 的窗口不反映**：客户端
  发来的整根历史落在 Lead 上，Worker 只收简报、从不承接客户端历史（旧规则
  取 `min(lead, worker)` 只会把 1M 的 Lead 误压到 Worker 的窗口，保护不到
  任何真实请求）。
- 快照由宿主**本地读取**（`config()` / `provider.models()` 都不发请求，见
  `models.mjs` 的死锁注释）；快照自身由 TTL 刷新（0.22.0 起 60 秒，失败后
  1s/2s/4s/8s/16s 退避再每 30s 重试）维护，所以成员窗口变化后，声明值要等
  **目录刷新 + Magpie 下次重读 `provider.models()`**（启动、每小时或手动
  「重新获取模型」）才更新。
- **显式值永远赢**：面板保存的值或 CLI `--context 960000` / `--output
  32000` 写在组合上时直接采用，不再看目录。`list` 的 context/output 列里
  带 `*` 的表示文件没有显式设置（走目录或默认）。

### 输入模态与图片转发（视网膜）

`weave/<id>` 声明的 `modalities.input` 不再硬编码 `["text"]`，而是按**数据
路径**派生（`pairs.mjs` 的 `resolveInputModalities` / `resolveImageForward`）：

- **基础 = 主 Lead 的输入模态**（客户端内容全部流向 Lead；目录里查不到时
  为 `["text"]`；`leadFallbacks` 不反映）。
- **图片转发开关**：主 Lead **已知**只收文本、且 Worker 收图片时为开。Lead
  一侧要求「已知」：目录条目没有 `input` 数组就不算「不收图片」——从一个
  模态未知的 Lead 上剥离像素，可能把它们发给一个纯文本模型。
- 开关为开时，声明里追加 `"image"`（`["text","image"]`）；此时图片是经
  Worker 路径进入组合的。
- **Lead 自己收图片 ⇒ 不转发**（无论 Worker 是否收图片）：图片原样留在
  Lead 路径，不剥离、不暂存，Worker 提示词不加视觉段。

**转发行为**（仅在开关为开时，`coordinator.mjs` + `session-bridge.mjs`）：

1. **新一轮用户回合**：把客户端消息里**用户消息自身的** `image` 块从 Lead
   路径剥离，暂存到会话的 `parkedImages`（**按回合赋值，绝不合并**）。
   URL 图片块（`source.type: "url"`，0.21.1 起由公开 http(s) 图片 URL 转成）与
   base64 图片一样剥离和转发，`source` 原样交给 Worker，Weave 不下载。
2. **Lead 路径留一段文字桩**，Lead 不会「看不见」：
   `[图片提示] 用户本轮附了 N 张图片，已转发给 Sidekick 视觉通道；需要视觉
   内容请通过 fusion_delegate 委派描述。` Lead 因此知道有图、可以主动委派。
3. **首次 `fusion_delegate`**：Worker 的开场消息从字符串升级为块数组
   `[{type:"text",text:简报}, ...图片]`，图片块紧随简报文本、原样透传；Worker
   系统提示词追加一段视觉说明。
4. **返工（rework）重新附带**：`worker.start()` 会**重置** Worker 上下文，
   所以带 `reworkFeedback` 再次启动时同一批暂存图片会再挂一次——返工的
   Worker 仍然看得到图，不必把视觉事实塞进反馈文字里。
5. **暂存的生命周期**：保留到**下一个新回合替换**它为止；未委派的回合不会
   把图片漏给之后的回合。中止路径（`abortSession`：新回合取代挂起的
   Worker、用户 Stop、客户端断开）同样清空暂存。
6. **不转发的部分**：`tool_result` 块**内部**的图片和 assistant 消息里的图片
   原样留在 Lead 路径，与没有本特性时完全一致。Lead 自己的工具回合
   （tool_result 续轮）不经过剥离步骤。

**旧快照的保守退化**：没有目录快照、或快照是旧格式（条目里没有 `input`
数组，由旧版插件写出）时，开关一律为关、每个组合声明 `["text"]`——即引入
本特性之前的行为。新快照落地后（目录 TTL 刷新）：**转发**在下一条请求时
跟上（转发开关是引擎缓存签名的一部分，目录翻转会让引擎按新开关重建，无需
重启宿主）；**声明**（`modalities.input`）要等 `provider.models()` 重算后才
更新（宿主启动、每小时或手动「重新获取模型」；目录侧 0.22.0 起 60 秒 TTL +
失败退避重试）。无目录时每个已配置组合仍回落
到内置的 `AUTO_MODEL` 默认值（`["text"]`）；没有已启用模式时不注册模型。

🔴 **客户端侧运维注意**：客户端配置里 `weave/<id>` 规则的
`supportsImage` 是**按配对成立的事实**，不是常量。该组合以后若换到纯文本
Lead，这条规则必须再翻回去（否则客户端会给一个不收图片的 Lead 发图，由成员
API 直接拒绝）。换组合后核对：`magpie provider refresh weave` 后看
`/v1/models` 里 `weave/<id>` 的 `modalities.input`，再同步规则。

🔴 **信任边界（转发开启时）**：图片像素改走 **Worker 的供应商**。当 Lead 与
Worker 属于不同厂商时，用户的图片会流向一个客户端本没有直接投递的第三方
（此前纯文本 Lead 只是拒绝图片，图片并不出网到第二个供应商）。需要图片只在
单一厂商内流转时，把 Lead 与 Worker 配成同一供应商，或让 Lead 自己收图片
（Lead 收图片即不转发）。

**图片累积（转发开启时的成本账）**：剥离取自客户端**每轮重发的完整历史**里
所有用户消息的图片块，返工又整批重附，所以长会话里每次 delegate/rework 都会
把本会话累计的图片再发给 Worker 一遍，请求体积与 token 随历史增长。这是设计
使然（保证 Worker 任何时候都看得见图），但重度贴图会话要留意成本。

**failover 语义**（只作用于 lead，Worker 路由不变）：

- 可切换的错误码：`llm_upstream_status`（HTTP 错）、`llm_upstream_unreachable`
  （连不上）、`llm_upstream_invalid_json`（返回不是 JSON）、`llm_timeout`
  （保险丝烧断）。命中即 log 一行 `lead failover A → B after <ms>: …`、记一条
  `lead_failover` 收据，然后试下一个路由。
- **软限流/退化响应（空 thinking 或无 text 块）也会触发换 lead**：上游返回
  HTTP 200 但 content 里没有任何可读文本（例如限流时只剩一个空 thinking 块、
  或 content 是空数组且 stop_reason 不是 tool_use）时，记 `lead_degraded`
  收据并走下一个路由；只有最后一条路由也退化时才把空响应原样透传（不编造）。
- **`llm_aborted`（客户端主动中止）不换路由**，按原样返回 502。
- **全部路由失败** → 502，消息里列出试过的每一个路由和各自错误。
- **回合内粘性**：本轮一旦某个备用 lead 成功接管，本轮后续步骤直接沿用
  它（不再每步重付主 lead 的整根保险丝）；下一个新回合重新从主 lead 开始。
- 每轮 `turn` 收据记录**实际使用**的 lead 路由（任务创建时的 `selection`
  记的是静态主 lead）。

🔴 **保险丝别调小**：`leadTimeoutMs` 太小会把健康的慢思考 lead 在回合中途
掐断，然后 failover 落到下一个 lead 上——症状是「换模型才出结果」，根因是
你把 fuse 剪短了。默认 180 s 就是为了避开健康长轮；确有把握再调。

四种切换方式（面板是首选）：

1. **用面板的组合列表管理器**（见下文「组合列表管理器」）：三张模式卡片各带
   模型下拉、启用开关与「清空此模式」，「保存组合」原子写入 hot `pairs.json`，
   不重启宿主。旧版服务不可用且非 hot 时才回退写 `pairs` 选项并重启。
2. **直接编辑**上面的 `pairs.json`（hot 模式直接生效；旧版非空 `pairs` 仍会遮蔽它）。
3. **用 CLI**（目标就是模式名；`set` 会原子写入：先写同目录临时文件再 rename）：

   ```bash
   node gateway/plugin/pairs-cli.mjs list
   node gateway/plugin/pairs-cli.mjs set fusion --lead dumate/kimi-k31 --worker workbuddy/hy4flash \
     --fallback dumate/kimi-k3 --fallback glm/glm-5.3 --timeout 180000
   node gateway/plugin/pairs-cli.mjs set fusion --lead dumate/kimi-k31 --worker workbuddy/hy4flash --lead-steps 16
   node gateway/plugin/pairs-cli.mjs set swarm --lead dumate/kimi-k31 --worker workbuddy/hy4flash \
     --workflow-options '{"maxWorkers":2}' --verifier-model dumate/kimi-k31
   node gateway/plugin/pairs-cli.mjs set advisor --lead workbuddy/hy4flash --worker dumate/kimi-k31 \
     --workflow-options '{"mode":"proactive","reviewEverySteps":8}'
   node gateway/plugin/pairs-cli.mjs disable swarm
   node gateway/plugin/pairs-cli.mjs remove advisor
   ```

   三个模式以外的 id 是用法错误；`--workflow` 被拒绝（模式名已经选了工作流）。
   `--fallback` 可重复、按给出顺序**替换**整条列表（不填 = 只用模式自己的 lead，
   0.22.0 起不再跨模式派生）；`--timeout` 是毫秒保险丝（钳 5000–600000）；
   `--lead-steps` 是 Lead 循环步预算（钳 1–64，默认 8；不填 = 回到默认）；
   `--context`/`--output` 是声明窗口。`--workflow-options` 接受 JSON 对象并用与插件
   相同的规则校验/clamp；`--verifier-model` 是 swarm 的语法糖（等价于
   `workflowOptions.verifierModel`，同样拒绝 `weave/...` 与旧 `fusion/...` 自环）。
   `list` 会显示每个模式的 `workflow`/`enabled` 列、fallback 链、timeout、steps 与
   context/output（带 `*` = 文件未显式设置）。CLI 套用同一份迁移备份；归一化带
   `auto` 行的文件时会警告（CLI 看不到插件选项，套不上选项覆盖）。退出码：0 成功、
   1 用法错误、2 IO/校验错误。
4. 到供应商页面点**「重新获取模型」**：`provider.models()` 会当场重读 pairs
   文件并合并新声明，模型列表立刻跟上，**不需要重启 Magpie**（`config()`
   只在宿主启动时跑一次，刷新按钮走的是 `models()` 这条同样的读取路径）。
   改已有模式的 `lead`/`worker` 也**只要点一次刷新**、不需要重启：`models()`
   重读文件后配对缓存已更新，下一个请求的引擎签名检查会重建引擎。签名按
   **解析后的有效 lead 路由列表 + timeout + 步预算（maxLeadSteps） + leadTools
   + workerTools + 图片转发开关** 计算（不是显式配置）。请求前和 `provider.models()`
   都会检查文件内容 SHA-256；外部编辑在下一条请求/刷新时生效。**只有改插件代码
   本身才必须重启 Magpie。**

   两个边界：健康态下注册表恰好等于已启用模式——停用或清空的模式在刷新后从列表
   消失，对旧 id 的请求得到 0.22.0 的 400 契约（绝不静默回落到其它模式）；hot 文件
   异常等降级态保持旧的只增行为（已注册模型不丢），pairs 文件损坏也不会让模型列表
   报错，旧的模型继续返回。

## 组合列表管理器（供应商面板）

`package.json` 的 `magpie.panels` 在**供应商编辑页**（`slot: "provider"`）
里挂了一块标题为「Weave」的面板（`panel.html`），由 `panel.js` 提供
**组合列表管理器**：

- **三张固定模式卡片（0.22）**：面板就是 Fusion / Swarm / Advisor 三张卡片，每张
  卡片是该模式的编辑器：Lead/Worker 两个模型下拉**顺排**（窄面板不并排），角色标签
  随模式切换为 Lead / Sidekick、协调者 / 工人、主模型 / 顾问；该模式的条件字段
  （advisor 显示模式下拉（按需 `on_demand` / 定期 `proactive`）与「每 N 步」
  （`reviewEverySteps`，默认 10）；swarm 显示「最大并发」（`maxWorkers`，默认 3）与
  「验证者模型」（可空 = Worker 路由）；fusion 无额外字段，
  `workflowOptions.maxVerifierSteps` 无 UI 项，未改动的槽位原样保留）；启用开关、
  「清空此模式」按钮，以及带「复制」按钮的调用 id `weave/<模式>`。卡片状态：
  加载中 / 未配置 / 草稿 / 已保存 / 停用 / 错误 / 不可用。id 输入框、新建/删除行
  按钮、12 条上限与 `-2` 后缀已随 0.22.0 移除。行内 label 与控件一一对应（a11y）。
  改字段、开关或清空同样计为编辑（推进 editVersion）、进入脏状态与热保存快照；
  各槽位只按对象原样保留未触碰的选项，不把未知字段或默认值偷偷写进
  `workflowOptions`；改动只是本地状态，「保存组合」才落盘（按钮旁注明）。
- **主题与动效（0.22）**：面板在浅色、深色与壁纸模式都跟随 Magpie 主题令牌
  （`--magpie-*`；壁纸下字段落在半透明 pane 上，弱文字重印为 fg-2）——包括导航到
  控制页之后（此前控制页完全没有主题）：启动器经 URL fragment 把主题交给控制页
  （302 会重建 query，所以用 fragment），实时主题监听随后重新应用变化。复制在启动器
  用 `magpie.copy`、控制页经 text.copy 中继，失败退化为选中该 id 并提示手动复制。
  衬线字体只用在三个模式名上；强调色只出现在小面积（rail、开关、焦点环、主按钮）；
  所有动效 ≤ 400 ms 并带 prefers-reduced-motion 降级；无内部滚动。
- **保存不丢在途编辑（0.15 P0）**：每次保存捕获 `editVersion` 快照；保存期间
  用户继续编辑/启停/清空会推进版本，热保存成功后只刷新与快照一致的槽位，保留
  更新的本地编辑并提示仍有未保存改动；保存中重复点击被 `state.saving` 拦住。
  控制页初始化按相位推进（`authorizing → loading → ready → error`），只有就绪后
  才启用保存/重新读取，服务未就绪、双缺、只读备用、外来 provider 或 401
  死令牌等失败态下写控件保持禁用，并给出对应原因。
- **加载校验**：读取 raw 行时 `workflow` 缺省 `fusion`、`workflowOptions` 浅拷贝
  对象；非法 workflow 枚举、非对象 `workflowOptions` 或非法 swarm
  `verifierModel`（非 `provider/model` 或 `weave/...` / 旧 `fusion/...`）显示**行内错误**并阻止
  保存，而不是静默改名或丢弃。
- **它写什么**：热模式写 schema-v2 `pairs.json`（整张表 + `expectedRevision`），
  写入是严格的：最多 3 条、`id === workflow`、固定 fusion/swarm/advisor 顺序、
  `enabled` 只写 `false`；第一次严格写入非空且非规范的文件时先备份原始字节
  （`pairs.json.legacy-<hash>.bak`，见「热保存」）。热保存不写
  `pairs`/`leadModel`/`workerModel` 选项。旧版回退仍把整份 options map
  合并后发回并清空 `leadModel`/`workerModel`，且拒绝把三个模式全部清空保存，并受
  Magpie 的 1 次写/秒限制。热保存**下一条请求生效**；进行中的
  请求沿用原组合，旧 engine 等响应流结束后才关闭。
- **往返无损**：没动过的槽位按载入对象**原样透传**——CLI 设的
  `contextLimit`/`outputLimit`/`leadFallbacks`/`leadTimeoutMs`/`maxLeadSteps`/`leadCooldownMs`/`leadContextBudgetBytes`
  全保留。改了 lead/worker 的槽位才重建：显示名按生效角色重算（0.22.0 起没有
  自定义名字）；**lead 变了或新配置的槽位都不写 `contextLimit`**——显式值会压过
  解析器按 Lead 目录窗口的声明
  （改一次 Lead 不应把声明悄悄降级），声明交给解析器（Lead 目录窗口 →
  200000），`outputLimit` 无从重算、同样不沿用；
  **只改 Sidekick 保留旧 limit**（limit 描述的是 lead，lead 没变）。
  `leadFallbacks`/`leadTimeoutMs`/`maxLeadSteps`/`leadCooldownMs`/`leadContextBudgetBytes` 是编排与成本策略，任何改动都
  照搬。Sidekick 留空 = 同 Lead（保存时物化成 lead）。no-op 判定使用
  **权威 revision + `id/lead/worker` 签名**；旧版迁移态仍恒视为改动。
- **渲染源**：控制页用 `GET /state` 的权威 pairs/revision；旧版回退才是
  `options.pairs`（非空）→ `.generated/pairs.js` feed → 空表。**双缺态**
  （`pairs` 缺 + feed 重试完毕仍无）：渲染空表但**保存禁用**，固定提示行显示
  「pairs.json 未能读取，保存已锁定，以免覆盖文件。请重试或重启 Magpie。」
  ——不许在看不见文件的情况下盲写。
- **模型清单从哪来**：面板沙箱 `connect-src 'none'`，读不到网关；宿主侧
  `models.mjs` 定时（0.22.0 起 TTL 60 秒，失败后 1s/2s/4s/8s/16s 退避再每 30s
  重试，单飞、fire-and-forget）从
  `<MAGPIE_ADDR>/v1/models`（默认 `http://127.0.0.1:3425`）取目录，过滤 `weave/*` 与旧 `fusion/*`（自环），按
  provider 分组排序后原子写入插件目录 `.generated/` 下的 `models.js`
  （`window.MAGPIE_FUSION_MODELS`）。刷新**不经过** `provider.models()`
  那条供应商列表路径，避免和网关互等。`models.js` 是运行时产物：落在
  点开头的 `.generated/` 子目录里，是因为 Magpie 的 pathsStamp 热重载
  巡检会跳过点开头目录（yetone/magpie#7198），避免 TTL 写盘触发宿主
  重启循环；`.generated/` 已在仓库 `.gitignore` 里，也不进 package.json
  的 `files` 打包清单。旧位置（插件根目录的 `models.js`/`pairs.js`）由
  插件加载时一次性迁移删除（预期内触发一次宿主重启）。
- **组合 feed（`pairs.js`）从哪来**：`config()` 与 `provider.models()` 每次
  重读组合后，宿主把**解析后的生效列表**原子写进插件目录 `.generated/`
  下的 `pairs.js`
  （`window.MAGPIE_FUSION_PAIRS`，本地写盘、不 fetch、失败只记一行 log）。
  **feed 陈旧性**：CLI 或手工改了 `pairs.json` 之后，控制页的 `GET /state`
  直接读权威文件，不依赖 feed；Magpie 模型列表仍需点一次「重新获取模型」。
  旧版回退面板仍应刷新后再保存，避免把旧 feed 固化进 `options.pairs`。
- **清单没生成时**：面板重试（带 cache-bust），仍失败就退化成每个模式两个
  可编辑文本框（提示填 `provider/model`），「已改为手填」文案聚合一次显示，
  不会留死下拉；坏字段给**行内可见错误**，修正前保存被拒。
- **停用/清空的边界**：停用或清空的模式不再注册（健康态下注册表恰好等于已启用
  模式）；已停用模式的 id 得到「…模式已停用…请在 Weave 面板启用后再试。」的 400，
  未配置模式得到「…模式还没有配置…」，旧自定义 id 得到未知 id 文案——绝不静默
  回落到其它模式。hot 模式可以保存空表；旧版 options 保存至少保留一个模式，
  避免写出 `[]` 触发回到文件。
- **与 DSH 的差异**：我们**没有独立的上下文压缩模型**——压缩由客户端按
  模型条目声明的上下文上限驱动，所以面板里没有那一栏，只有一行静态说明；模型也
  不声明 Magpie 的 `compaction` / `seals` 能力。

## 数据目录

插件数据独立落在 `~/.magpie-fusion/`：

- `pairs.json`（三个固定模式槽的事实源；可用 `FUSION_PAIRS_FILE` 覆盖路径）
- `pairs.json.legacy-<原字节 SHA-256 前 12 位 hex>.bak`（0.22.0 惰性迁移备份：
  第一次严格写入非空且非规范的文件时以 wx + fsync 创建，永不覆盖；不同字节的
  同名备份以 `pairs_backup_conflict` 中止写入）
- `gateway-fusion.db`（SQLite 任务状态、事件溯源记录与 Swarm board；本地
  `gateway_usage`/`gateway_worker_calls`/`gateway_receipts` 统计表在 0.20.1 起默认
  不写入、读模型返回空/全零，历史行保留；可用 `FUSION_MAGPIE_DATA_DIR` 覆盖目录）
- `gateway-samples/`（保留位，插件不写样本）

插件数据只落在 `~/.magpie-fusion/`，不读写任何其他数据目录。Fusion / Swarm /
Advisor 共用同一个库与 schema，未新增迁移版本。

## 状态在哪看

Weave 插件挂在 Magpie 宿主里，没有独立状态页：任务/工单/事件、Swarm 看板消息与
verdict 在数据库 `~/.magpie-fusion/gateway-fusion.db`，运行日志（含
`[weave-plugin]` 前缀行）写入 Magpie 自己的日志。控制服务 `GET /state` 暴露各
工作流状态（`workflow`、Fusion 的验证状态与委派计数、Swarm 的
workers/verifier/board、Advisor 的 mode/mainSteps/consultations/deliveryReviews/
lastAdviceStatus；分角色 usage 在默认关闭的本地统计下为全零/空）。旧的 3426
`/admin` 页面属于已弃用的独立网关，插件里不存在。

## 已知限制

- **共享宿主爆炸半径**：插件异常是单请求级的，但 Magpie 宿主 OOM/崩溃会
  连坐全部 Magpie 插件模型，Fusion 的内存态（挂起的 Worker）随之丢失。
  这类「归属表外」的 `tool_result` 有三种来源：宿主/进程重启、组合热保存时
  `retireReplacedEngines` 退役旧引擎、以及挂起条目 10 分钟
  （`PENDING_TIMEOUT_DEFAULT_MS`）过期。它们不再命中硬 400：协调器记一行
  `orphaned tool_result (N) treated as a fresh turn: <ids>` 后按新回合处理
  ——已死回合的编排态丢失，但 Lead 能看到完整消息历史并自行重定向。恢复的回合
  还会往 Lead 路径注入一行「执行状态已丢失」的提示块，让它确定性重定向而不是
  靠猜。代价是外来/畸形的 `tool_result` 形状同样会降级放行，结果取决于上游回答
  （可能是 502），而不是本地确定性的 400。
- **代码仍需重启**：改插件代码必须重启 Magpie；组合热保存不受此限制。
- **长轮次首字节**：HTTP 响应/SSE 提交推迟到首个真实输出或终态错误，首个输出前不返回 200（等待期间由 Magpie 的 held-stream 保活向客户端发注释）。提交后的 SSE 仍先发 `event: ping`，随后由引擎维持周期 ping。Fusion 单 Lead 路由会把上游 token 级 `text_delta` 实时写出；Swarm / Advisor 与 Fusion 的 Worker/verifier 路径先缓冲，再由 `writeAssistantStream` 合成标准 SSE 事件。
- **会话键**：优先请求头 `x-magpie-session`，其次
  `metadata.session_id` / `metadata.user_id`，最后按「system + 首条 user 文本」
  做 digest。该请求头同时透传到内部 Lead/Worker/verifier 回连调用，供 Magpie
  路由追踪与会话亲和使用。宿主不保留 metadata 时，两个 system 与首条 user 文本都相同的
  并发会话会撞同一个键——这是文档化的降级条件。
- **并发与负载**：`magpie.maxConcurrency = 2`，按 2 个并发会话保守设置。每个
  模式模型请求进入/释放时以 `input.magpie.load("weave", {<模式 id>: 百分比})`
  上报并发占用（2 个在途为 100%，空闲 0%），供 Magpie「Busy models last」路由
  读取；无该钩子或上报异常时静默降级，不影响响应。
- **客户端方言**：Anthropic 是默认且恒等方言（字节不变）。0.20 起模型声明
  `also: ["@ai-sdk/openai"]`，支持 `also` 的 Magpie（0.1.6912+/0.1.6923 实测）把
  `/v1/responses` 原样 relay 到插件原生 Responses 编解码；未声明 `also` 的旧插件/
  旧宿主或 `/v1/chat/completions` 仍由网关翻译或走 `client-codec` 防御层。两类部署的
  会话钉扎通道、识别规则与 is_error 约定见 `gateway/UPSTREAM.md`。
- **原生 Responses 的边界**：流式失败时 `response.failed.response.output` 固定为
  空数组（规范允许）；多个文本块合并进同一 message item 的多个 `output_text`
  content part；不声明 `compaction` / `seals`（Weave 不实现），宿主不会为
  `weave/*` 模型提供该能力。调用工具时工具仍由客户端执行，插件只转发
  `function_call`/`function_call_output` 并保留 `call_id`。
- **仅插件工作流模式**：旧网关的 echo / lead 模式不再提供（那是 Magpie 自身
  能力与测试开关），3426 独立网关在迁移验收后退役。三种工作流全部复用客户端
  原生工具面，插件不创建 worktree、不启动子进程、不执行本地命令（验收器与
  Swarm verifier 只能通过客户端 shell 工具执行冻结 checks，客户端拒绝/超时/
  审批都如实记 `error` / `skipped`，不绕过、不编造）。
- **Advisor 输出缓冲**：Advisor 的 Main 步骤（`on_demand` 与 `proactive` 相同）
  先缓冲聚合，再由 `writeAssistantStream` 合成标准 SSE 事件、由引擎维持 ping；
  proactive 之所以必须缓冲，是为了在交付前先审阅最终候选答复。
- **顾问不出现在客户端 UI**：Magpie provider 插件形态下 Advisor 只以内部调用
  返回建议，不会伪造工具调用或独立 UI 行；咨询次数/最近状态看 `/state` 与日志。
- **Swarm 的并发是 LLM 波次并发，不是并发写工具**：多个 worker 的读写仍由客户端
  在同一回合逐个执行；path gate 只检查工具输入里的写路径（`extractWritePaths`），
  无法阻止 shell 命令内部改写范围外文件，边界仍依赖客户端原生权限与工单约束。
- **Swarm 批次 verifier 需客户端 shell 工具**：无 shell 工具时 worker 标
  `unverified(no_shell_tool)`，不会假装验收通过；verifier 必须先通过客户端 shell
  实际调用工具后才允许调用 `fusion_submit_verification`（零工具调用提交会被拒绝）。
- **Swarm 看门狗未实现**：插件按请求-响应协议推进，挂起等待客户端工具结果期间
  没有后台计时器，因此不做主动「进度停滞」注入；长时间无进展依赖上游/客户端
  超时或用户中断。看板 `@name`/`@all` 未读提及会在对应 worker 下一步前注入。
- **图片转发不改变 Lead 的工具回合**：转发开启时，Lead 自己的工具返回的
  `tool_result` 里若带图片，仍走原有的续轮路径（`buildToolResultBlocks` →
  `toolResultText` 把内容拍平成文本），不会作为图片块送给 Lead，也不会被
  转发给 Worker——与没有本特性时一致。另外转发只在 Lead **确实委派**时才
  把图交给 Worker：纯文本直答的回合里，Lead 只拿到那段文字桩。

## 测试（0.22.0）

```bash
# 仓库根：引擎/工作流层
node --test test/*.test.mjs                        # 421/421 pass
# 本目录：插件层
node --test test/*.test.mjs                        # 327/327 pass
```

2026-12-21 实测，两项全绿，`git diff --check` 干净；零依赖视觉验收
（`node test/visual/run.mjs`，headless Edge 经 CDP 对 stub Magpie 窗口）`41/41`
截图干净；真机检查（Magpie 0.1.6944 web UI）供应商编辑页恰好三个模型芯片与套主题
面板；隔离 Magpie 0.1.6944 冒烟 `19/19` 通过（注册表恰好三个模式无旧 id；惰性迁移
到首次 CLI 保存才写规范文档与内容散列备份；保存后热加载；每模式经各自迁移后的 lead
对话；未知 id 与已退役 `weave/demo` 得 400 契约且无冷却；完整委派链 200；weave 跳转
开销 p50 ≈ 8–10 ms；回合中途保存在途回合留旧 lead；迁移前后相同回合执行两次；
0.21.1 的 5 项图片检查仍通过）。

## 冒烟（M3）

```bash
# 流式一次纯文本（weave/fusion 可换成任一已配置且已启用的模式 id）
curl -N http://127.0.0.1:3425/v1/messages \
  -H 'content-type: application/json' \
  -H 'x-magpie-session: smoke-1' \
  -d '{"model":"weave/fusion","stream":true,"max_tokens":128,"messages":[{"role":"user","content":"你好"}]}'

# 原生 OpenAI Responses（模型声明 also 后）
curl -s http://127.0.0.1:3425/v1/models | grep -A3 'weave/fusion'
curl -s http://127.0.0.1:3425/v1/responses \
  -H 'content-type: application/json' \
  -d '{"model":"weave/fusion","stream":false,"input":[{"role":"user","content":[{"type":"input_text","text":"你好"}]}]}'
```

首个输出到达后响应提交，首包为 `event: ping`，随后是
`message_start` → `content_block_*` → `message_delta` → `message_stop`。
首个输出前若上游拒绝，得到的是带真实状态码与重试头的 JSON 错误响应。
`/v1/models` 的 `weave/fusion.native_endpoints` 包含 `/v1/responses` 时，Responses 返回插件原生事件流
（`response.created` → `response.output_item.*` → `response.completed`）与原生顶层
响应 id（`msg_fusion_*`；message item id 形如 `msg_msg_fusion_*`）。多文本块合并为
同一 message item 的多个 `output_text` content part，`output_item.done` 在回合结束
时只发一次。
