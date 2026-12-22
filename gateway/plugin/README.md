# Weave（magpie-weave）

> 第一次用？先看根目录 [README.md](../../README.md) 的「新手入门」：三种模式的区别、怎么调用、常见问题与术语。本文件是插件层技术说明。

把 **Fusion / Swarm / Advisor 三种工作流**挂到 Magpie 上，只有
`weave/fusion`、`weave/swarm`、`weave/advisor` 三个固定调用 id：每个模式一组
Lead+Worker 组合，模式即身份（`id` 恒等于 `workflow`，用户不能改 id）。请求进入
Magpie 后，插件在本进程内完成编排：规划、委派、共享看板、独立验收、顾问审阅；
工具调用以 `tool_use` 注入客户端，由客户端原生执行后以 `tool_result` 续请求，
最后自己产出 Anthropic Messages 响应。插件不会连接任何远程端点：`api` 字段是
不可达哨兵 `http://127.0.0.1:1/weave`，所有响应由 `loader.fetch` 自产。

对外插件清单名称为 **Weave（织流）**；0.21.0 起 `provider id` 为 `weave`、模型前缀为
`weave/*`（旧 `fusion/...` 选择需重新选为 `weave/...`，并用 `magpie plugin login weave`
或 UI「本机 Weave（无需密钥）」重新登录一次）；SQLite 结构保持兼容。

各版本的变更记录统一在根目录 [README.md](../../README.md) 的「版本记录（更新日志）」里；本文件只写插件层当前实现与约束。

## 安装

仓库根目录的 `package.json` 就是 Magpie 插件包（`main` 指向
`gateway/plugin/index.mjs`，`magpie` 清单名称 `Weave` 并声明 Weave 面板 / 选项）：

```bash
# 1. 装进 Magpie（GitHub 仓库；Bun 把它装进 ~/.config/magpie/plugins/node_modules）
magpie plugin add github:lwj19959632901-alt/magpie-weave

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

配置事实是 Magpie 的 Weave 插件选项 `options.pairs`（0.23 起唯一事实源；旧
`~/.magpie-fusion/pairs.json`、旧 `leadModel`/`workerModel` 选项键与
`servicePort` 均已删除且不再读取，断代声明见上）。`pairs` 是最多三行的数组，
每行一个模式槽。模型引用接受全限定 `provider/model`
（provider 段需是 Magpie 里已有供应商；模型 id 本身可以带 `/`，按第一个 `/` 切分）、
路由组引用 `group/<id>` / `auto/<model>`（可带 `:<effort>` / `[1m]` 后缀），或
`GroupFor` 接受的裸组名/id（如 `opus-anywhere`、`Opus anywhere`）、裸模型 id；
并按模式的 `workflow` 复用为不同角色：

| 字段 | 含义 | 默认 |
| --- | --- | --- |
| `id` | 模式槽 id，恒等于 `workflow`，只能是 `fusion` / `swarm` / `advisor` | 必填 |
| `lead` | Lead（Fusion）/ Coordinator（Swarm）/ Main（Advisor）模型，例如 `dumate/kimi-k31` | 必填 |
| `worker` | Worker（Fusion）/ 默认命名工人（Swarm）/ Advisor（Advisor，无工具）模型 | 必填非空 |
| `workflow` | 工作流枚举，恒等于 `id`；缺省或空串按 `fusion` 归一化（所以 fusion 行不写出该字段） | `fusion` |
| `workflowOptions` | 该工作流的小 schema（见下表）；只在归一化后有键时写出 | 无 |
| `enabled` | 布尔；只在停用时写 `false`（已停用模式不注册、请求得到「已停用」400） | 启用 |

选型说明一句：角色槽就是成本路由旋钮——Lead/Coordinator/Main 主槽用强模型，工人与
顾问槽配更快更便宜的模型即可省钱；fusion/swarm 验证者（`verifierModel`）建议配与工人
不同的模型以保持对抗（缺省空 = 同 Worker 路由）；短任务与紧耦合编码不必硬开 Swarm。

空 `pairs`（或未设置）= **未配置**：不注册任何模型，对模式 id 的请求按 400 契约
拒绝；面板永不写出 `[]`（清空最后一个已配置模式会被拒绝并解释）。

🔴 **`worker` 不能写空**：文件形状里 `worker` 必填非空——写 `"worker":""` 或不写
`worker`，整行会被校验拒掉（只记一行日志后跳过），该模式直接变成未配置。
「跟随 Lead」的写法是把 `worker` 写成**与 `lead` 相同的值**：面板保存时物化成
同值，读回显示 `〃 跟随 <lead 显示名>`；引擎侧对已过校验的行按
`worker || lead` 取值，同值即跟随。

**图形入口只有一处**：供应商编辑页里的「Weave」面板（`panel.html` +
`panel.js`，经典脚本、零依赖、无构建）——Fusion / Swarm / Advisor 三列台账就是
三个模式的编辑器（两个角色槽、该模式的条件字段、启用开关、「清空此模式」、
带「复制」的调用 id），保存走各列列头的「应用」，经 Magpie 原生 `options.set`
落盘（见「保存与生效」）。

### 工作流字段：`workflow` 与 `workflowOptions`

每个模式槽的 `workflow` 恒等于其 id（`fusion` / `swarm` / `advisor`，缺省或空串 =
`fusion`）；`workflowOptions` 是该工作流的小 schema：

| workflow | `lead` 槽 | `worker` 槽 | 额外模型 | `workflowOptions`（默认 / 钳制范围） |
| --- | --- | --- | --- | --- |
| `fusion` | Lead：只读规划/审查/验收 | Worker：持久执行与返工 | `verifierModel` 可空（默认 Worker 路由，shell-only） | `maxVerifierSteps` 12 / 1–64；`verifierModel` `""` |
| `swarm` | Coordinator：只读规划/拆片/仲裁 | 默认命名工人模型 | `verifierModel` 可空（默认 Worker 路由） | `maxWorkers` 3 / 1–4；`verifierMode` `auto\|off` / `auto`；`verifierModel` `""`；`maxWorkerSteps` 60 / 1–150；`maxReverify` 2 / 0–5；`maxReworkRounds` 3 / 0–10；`maxCoordinatorSteps` 64 / 1–200 |
| `advisor` | Main：持全部客户端工具，负责实际工作与交付 | Advisor：无工具，只读快照 | — | `mode` `on_demand\|proactive` / `on_demand`；`reviewEverySteps` 10 / 1–50；`autoOnFailures` 0 / 0–10；`maxConsultations` 30 / 0–999；`advisorTimeoutMs` 300000 / 10000–600000；`maxAdviceChars` 6000 / 500–20000；`maxSnapshotChars` 120000 / 20000–500000；`maxDeliveryReviews` 2 / 0–5；`maxMainSteps` 64 / 1–200 |

校验与兼容规则：

- 非法 `workflow`（不是三模式枚举）或 id 与 workflow 不符的行在面板与引擎两侧
  都被丢弃（同一条承认规则）；引擎侧记一行日志，绝不改名后注册。
- `workflowOptions` 必须是对象；只保留该工作流的已知字段（未知字段忽略并 log），
  数字字段按表中范围 clamp，数字字符串也接受（面板表单值）。
- fusion/swarm 的 `workflowOptions.verifierModel` 非空时必须是可路由模型引用（`provider/model`、路由组引用或裸组名），且不能指向 `weave` 自身（含裸 `weave` 与后缀形式；旧 `fusion` 同样拒绝）；advisor 工作流里的 `verifierModel` 被忽略。
- **只有非 `fusion` 行写出 `workflow` 字段**；`workflowOptions` 只在归一化后有键时
  写出；`enabled` 只在停用时写 `false`。
- 工作流、归一化选项与解析出的 verifier 路由都进入 `engineCacheKey`；改动后保存
  （宿主重载插件）或下一条请求重建 engine，在途请求继续旧 engine 直到流结束。
- 模型显示名按工作流前缀生成：`Fusion · lead+worker` / `Swarm · ...` /
  `Advisor · ...`（0.22.0 起删除自定义 `name` 字段，显示名永远是计算值）；
  只有已配置且已启用的模式才注册模型。

🔴 **自环拒绝**：`weave/...` 与裸 `weave`（含 `:<effort>` / `[1m]` 后缀），以及旧
`fusion/...` 与裸 `fusion` 一律拒绝（Lead 与 Worker 两路、Swarm verifier，
构造时与每次出站 HTTP 前各断言一次），错误文案「lead/worker 不能指向
weave 自身」。把 `lead` 配成 `weave/...` 等于让插件递归调用自己。选项值若不是合法模型引用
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

## 保存与生效（原生 options，无需重启 Magpie）

面板保存走 Magpie 原生 `options.set`：每列列头的「应用」只提交该列那一行。

- **写整份 options**：`options.set` 替换整个 options 对象，所以应用前先重新
  `options.get`，把非 `pairs` 键原样写回；`pairs` 里其余两列取刚读到的新行
  （不是本地旧草稿），只有被应用列用面板草稿重建——该行只写字段表里的已知
  字段，手改进来的未知字段在这一列被丢弃，其余列原样透传。
- **生效**：宿主随即自动重载插件并刷新模型列表——不用手动刷新：新配置的
  模式 id 自动出现，停用的模式自动消失。正在进行的请求按旧配置跑完（旧 engine
  等响应流结束后才关闭），下一条请求用新配置。隔离沙箱 Magpie 0.1.7042 实测：
  保存 27ms，模型列表 372ms 自动更新（证据脚本 native-save-probe）。
- **限速**：Magpie 对 `options.set` 限速 1 次/秒；被拒（429）时面板保留草稿，
  不丢未保存编辑，稍后再点「应用」即可。
- **失败可见**：`options.get`/`options.set` 失败、或面板跑在外来环境（拿不到
  Weave provider 上下文）时，面板进入显式错误态并说明原因，绝不盲写。
- **客户端**：改模式不需要重启 Magpie。已经打开的会话
  若仍持有旧上下文窗口，新开一个会话即可使用新声明。

## 切换大脑 / 执行者 / 工作流

「一个模式 = 一个固定调用 id」：`weave/fusion`、`weave/swarm`、`weave/advisor` 各对应
一组 Lead+Worker 组合，在模型列表里换一个 id 就是换一种模式。三组组合都在
**供应商编辑页的 Weave 面板**里改（三列台账就是三个模式的编辑器：两个角色槽 +
该模式的条件字段 + 启用开关 + 「清空此模式」+ 逐列「应用」，见下文
「组合列表管理器」）。

组合表只存在 Weave 插件选项 `options.pairs` 里（0.23 起唯一事实源，无文件、
无 CLI），规范形状（`id` 恒等于 `workflow`，最多 3 条，固定
fusion/swarm/advisor 顺序；`workflowOptions` 与 `enabled` 可选，`enabled` 只在
停用时写 `false`）：

```json
{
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

上面示例就是这条旋钮的两种配法：fusion/swarm 行强 `lead` + 便宜 `worker`，
advisor 行把两者对调（便宜 Main 动手、强 Advisor 把关）。

`lead`/`worker` 必须是可路由模型引用形式的非空 id；provider 段是
`weave` 或旧 `fusion` 的条目会被跳过（自环拒绝）。读取走严格三模式过滤：
id 是三模式名且 `workflow` 缺省或等于 id 的行才被承认，`id: "auto"` 等任意
id、id/workflow 不符的行一律记日志丢弃（与面板同一条承认规则），绝不改名
注册。`options.pairs` 为空（或未设置）时组合表为空：不注册模型，对模式 id 的
请求按 400 契约拒绝，文案指向断代（配置在 Weave 插件选项里，旧 pairs.json 与
旧选项键不再读取）。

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
  `allowedPaths` 检查，越界整步拒发并记错重试；shell 命令与 diff 型写工具
  （`apply_patch`/`patch` 等，参数里提不出路径）不拦但记
  `out_of_scope_shell_warning` / `unguarded_write_warning` 警告回执与日志
  （参数只留截断预览）；多个 worker 的外部 tool_use 在同一客户端回合里由多 owner
  bridge 归属回各自 owner。
- **独立批次 verifier**：`verifierMode: auto`（默认）在 completed implement worker
  有冻结 checks 且未验证时启动（shell-only 工具面 + 批量提交）；对每个 worker 判
  `pass` / `fix` / `needs_human`。`fix` 自动把 findings 作为返工反馈重开同一 worker，
  最多 `maxReverify` 次，用尽转 `needs_human`；`off` 标
  `unverified(verifier_disabled)`，无 shell 工具标 `unverified(no_shell_tool)`。
- **`swarm_finish` 门禁**：summary 必填；有活跃 worker 或运行中 verifier 时拒绝；
  任一 `failed` 且没有实质 `verificationOverride`（去空白后 ≥12 字符且非占位词）
  时拒绝并列出失败项；`unverified` 允许但如实记录。各 worker 的 `requirements`
  在 `swarm_spawn` 时按首次出现顺序去重冻结为任务级清单（spawn 结果与
  `swarm_wait` 摘要回显）；清单非空时 `swarm_finish` 必须为每个 index 给出
  `{index, met, evidence}`：`met=true` 的 evidence 至少 12 字符，`met=false`
  需非空说明；缺失、越界或重复会被拒绝并回显冻结清单；没有任何 worker 冻结要求时
  `requirements` 仍为可选。完成后写 `task/completed {snapshot:"swarm", verification}`，
  之后拒绝再 spawn。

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
  `role: "advisor"`；`stateInfo` 暴露 workflow、模式、mainSteps、
  consultations、deliveryReviews、lastAdviceStatus 与分角色 usage。顾问不会以伪造
  工具调用出现在客户端，状态在数据库与日志查看；每次回执记录（咨询/审阅，以及
  回合结束时 kind=`turn` 与 `advisor_error` 等）还会以 `receipt/recorded` 元数据
  事件（kind/stage/status/chars/truncated/noConcerns/durationMs，绝不含建议正文）
  追加到 `gateway_events`，telemetry 默认关闭时也能看到各 kind 的次数与结果类型。
- **按需还是定期**：默认 `on_demand`（按需咨询）由 Main 自己决定何时问、顾问
  只答不产出，最接近「子代理只回答问题、不写代码」的合规形态，短任务与不需要
  强制把关的任务用它；`proactive`（定期审阅）是 critic-loop 风味——每
  `reviewEverySteps` 步多一次顾问调用、关闭 token 级流式、最终答复有
  `maxDeliveryReviews` 轮硬上限，适合想要强制把关的长任务，短任务不必为它白付
  顾问调用与流式损失。

### 事实源与空表语义

0.23 起没有优先级问题：`options.pairs` 是唯一事实源，读取路径上不存在任何文件
或旧选项键兜底（旧 `pairs.json`、旧 `leadModel`/`workerModel` 一概不读）。

**空组合表**：`options.pairs` 为空（或未设置）就是未配置——不注册模型，对模式
id 的请求得到「模式还没有配置」400，文案指向断代。面板永不写出 `[]`：清空
最后一个已配置模式会被拒绝并解释。

**magpie 原生设置入口的显示**：magpie 插件设置的选项编辑器是**原始
JSON textarea**，`pairs` 数组会原文整段显示在里面。要改模式请用 Weave
面板（下拉选择、保存校验），不要在这里手编——手编的坏行虽然
不会 400，但会在面板上挂着行内错误直到修正。

### Lead 保险丝、步预算与路由（内置常量）

0.23 起这些编排与成本策略不再是组合字段，而是 `pairs.mjs` 里的内置常量
（手改进 options 的同名旧字段被忽略，不进引擎缓存签名）；引擎行为与 0.22 的
默认组合逐字节一致：

- **Lead 路由**：每个模式只有组合自己的 `lead` 一条路由——0.22 的
  `leadFallbacks` 显式备用列表字段已删除，不再有任何跨 lead 切换（一次单
  模式故障不会变成双模式账单）。
- **保险丝 180s**：lead 单次出站调用的保险丝固定 **180000 ms（3 分钟）**。
  烧断即 abort 出站请求（顺带掐掉 magpie 自身的重试链），按超时处理。
  180 s 是为了避开健康的长思考轮；它不可调，健康慢 lead 不会在回合中途被掐断。
- **步预算 8**：Lead **单段内部循环的步数预算**固定 **8**。Worker 续推不占
  预算；Worker 报告落定后重启的 Lead 循环拿全新预算。一段内烧穿（例如编排
  工具与普通工具混用被拒、每次拒绝吃一步）会暂停本轮并记
  `task/paused(lead_step_limit)`。
- **冷却 60s**：lead 路由失败（可切换错误，或 degraded 被切走）后的冷却窗口
  固定 **60000 ms**。单路由下冷却不改变选路——全部路由（即这一条）都在冷却
  时按原序照常尝试。
- **上下文预算 1MB**：发往 Lead 的 **messages 数组**体积上限固定
  **1000000 字节（不含 system/tools）**。这是**成本上限，不是模型窗口**
  （两个 lead 实测窗口都是 1M tokens）。超预算时网关从**最旧的 tool_result**
  开始，把内容换成固定占位符
  `[已省略的历史工具输出：<n> 字符；如仍需要请重新读取]`，直到请求回到预算内；
  `fusion_*` 编排结果、`is_error` 结果和**最近 12 条** tool_result 永不省略，
  消息与 tool_use/tool_result 配对也永不删改。占位符只含该块自身字符数（不含
  步数等变化量），所以同一块的省略结果是稳定的、可缓存的；省略只发生在
  **边界之后的历史**，稳定的前缀仍能命中 prompt cache。模型需要细节时可重读。
  `session.leadMessages` 永远保留全文（只改发给 Lead 的请求副本）。

### 上下文 / 输出上限（目录窗口 → 默认）

0.23 起组合上的显式 `contextLimit`/`outputLimit` 字段已删除（手改进来的被
忽略）。每个组合声明的窗口按**两级**解析：① 目录快照
（`.generated/models.js`）里该组合 **Lead** 的真实窗口（上下文钳
8000–4000000、输出钳 256–65536，取不到或不是正数则跳过）；② 历史默认
**200000 / 8192**。解析结果就是
Magpie 里 `weave/<id>` 模型条目的 `limit`：客户端按声明的上下文算预算与
压缩时机，声明小了会过早压缩。

- **声明反映的是主 Lead 的窗口**：客户端
  发来的整根历史落在 Lead 上，Worker 只收简报、从不承接客户端历史（旧规则
  取 `min(lead, worker)` 只会把 1M 的 Lead 误压到 Worker 的窗口，保护不到
  任何真实请求）。
- 快照由宿主**本地读取**（`config()` / `provider.models()` 都不发请求，见
  `models.mjs` 的死锁注释）；快照自身由 TTL 刷新（60 秒，失败后
  1s/2s/4s/8s/16s 退避再每 30s 重试）维护，所以成员窗口变化后，声明值要等
  **目录刷新 + Magpie 下次重读 `provider.models()`**（启动、每小时、保存
  options 触发的插件重载，或手动刷新模型列表）才更新。

### 输入模态与图片转发（视网膜）

`weave/<id>` 声明的 `modalities.input` 不再硬编码 `["text"]`，而是按**数据
路径**派生（`pairs.mjs` 的 `resolveInputModalities` / `resolveImageForward`）：

- **基础 = 主 Lead 的输入模态**（客户端内容全部流向 Lead；目录里查不到时
  为 `["text"]`）。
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
更新（宿主启动、每小时、保存 options 触发的插件重载，或手动刷新模型列表；
目录侧 60 秒 TTL + 失败退避重试）。无目录时每个已配置组合仍回落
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

**单路由错误语义**（0.23 起每个模式只有自己的 lead 一条路由，Worker 路由不变）：

- 可切换的错误码：`llm_upstream_status`（HTTP 错）、`llm_upstream_unreachable`
  （连不上）、`llm_upstream_invalid_json`（返回不是 JSON）、`llm_timeout`
  （保险丝烧断）。单路由下没有「下一个路由」可切：错误直接成为终态错误，
  保留真实上游 HTTP 状态码与重试头（无状态时 502），进入 60s 冷却窗口
  （单路由冷却不改变选路，下一条请求照常尝试同一条 lead）。
- **软限流/退化响应（空 thinking 或无 text 块）**：上游返回 HTTP 200 但
  content 里没有任何可读文本（例如限流时只剩一个空 thinking 块、或 content
  是空数组且 stop_reason 不是 tool_use）时，记 `lead_degraded` 收据；唯一
  路由退化即最后路由退化，空响应原样透传（不编造）。
- **`llm_aborted`（客户端主动中止）** 按原样返回 502。
- 每轮 `turn` 收据记录**实际使用**的 lead 路由（任务创建时的 `selection`
  记的是静态主 lead）。

改配置只有一条路：**用面板的组合列表管理器**（见下文「组合列表管理器」）。
三列台账各带角色槽、启用开关与「清空此模式」，列头「应用」经原生
`options.set` 保存，宿主自动重载插件、模型列表自动跟上，**不需要重启
Magpie、也不需要手动刷新模型**。引擎签名按 **解析后的有效 lead 路由 +
保险丝 + 步预算 + leadTools + workerTools + 图片转发开关** 计算（不是显式
配置），保存后下一个请求即按新签名重建引擎；在途请求沿用旧 engine 直到流
结束。**只有改插件代码本身才必须重启 Magpie。**

边界：健康态下注册表恰好等于已启用模式——停用或清空的模式在保存后从列表
消失，对旧 id 的请求得到 400 契约（绝不静默回落到其它模式）。

## 组合列表管理器（供应商面板）

`package.json` 的 `magpie.panels` 在**供应商编辑页**（`slot: "provider"`）
里挂了一块标题为「Weave」的面板（`panel.html` + `panel.js`，经典脚本、零
依赖、无构建、无内联脚本），0.23 起是一张**三列台账**：

- **三列就是三个模式**：Fusion / Swarm / Advisor 三列恒显（含未配置列），行
  自上而下为：列头（模式名 + 「应用」按钮）、调用 id（`weave/<模式>`，首帧
  可见、点击复制）、两个角色槽（Lead / Sidekick、协调者 / 工人、主模型 /
  顾问）、两个条件字段槽（swarm = 验证者 + 并发工人；advisor = 审阅方式
  （按需咨询 `on_demand` / 定期审阅 `proactive`）+ 每隔几步；fusion 无）、
  状态（在线 / 停用 / 未配置 / 草稿，外加加载中与错误两个瞬态）与一行备注。
  行内 label 与控件一一对应（a11y）。
- **一个游动的原生 `<select>`**：全页没有一排静态下拉，只有一个透明 select
  跟随指针悬停或焦点落在哪个格子上就接管哪个格子（格子签名命中时连 DOM 都
  不换）；纯键盘 Tab 也能把它带到每个可编辑格。原生弹出列表，零自绘控件。
- **逐列显式保存**：点列头「应用」只提交该列。应用前重新 `options.get`，非
  `pairs` 键原样写回，其余两列取刚读到的新行透传；被应用列按草稿重建，只写
  字段表里的已知字段（手改进来的未知字段在该列被丢弃）。按钮旁注明「保存会
  重载插件，正在运行的请求会完成；模型列表会自动更新，下一条请求生效」。
  Magpie 对 `options.set` 限速 1 次/秒：被 429 拒绝时草稿原样保留，不丢编辑。
- **跟随与 〃**：worker 与 lead 相同即「跟随 Lead」——读回显示 `〃 跟随
  <lead 显示名>`，保存时物化成与 lead 同值；swarm 的验证者留空显示 〃（跟随
  上一格工人路由）。
- **两步清空**：状态格选「清空（移除这个模式）」先把该格变成「确认清空」
  待确认态（选其它词取消），再选一次才暂存清空，「应用」后该模式行从
  `pairs` 里移除。清空最后一个已配置模式会被拒绝并解释——空表等于未配置，
  面板永不写出 `[]`；想停用请选「停用（保留配置）」。
- **加载校验**：与引擎同一条承认规则——id 是三模式名且 `workflow` 缺省或
  等于 id 的行才显示；`workflowOptions` 必须是对象，swarm 验证者必须是可
  路由模型引用且不能指向 `weave`/旧 `fusion`。坏值给**行内可见错误**，修正
  前「应用」被拒，绝不静默改名或丢行。
- **渲染源只有 options**：面板经 `window.magpie.options.get` 读组合；没有
  feed、没有文件、没有控制服务（模型清单与只读回执是插件目录 `.generated/` 下的
  同源脚本，只用于展示，不参与配置写回）。`options.get` 失败或拿不到 Weave
  provider 上下文时进入显式错误态并说明原因，写控件不可用，绝不盲写。
- **最近一次运行回执条（只读）**：每回合收尾时，引擎按**本引擎本回合的
  session→task** 关系取任务状态元数据（phase、验证状态与检查通过/失败计数、
  审查结论、reworkRounds、updatedAt；绝不含 goal / summary / sessionKey /
  report 正文），原子写入插件目录 `.generated/receipt-<mode>.js`（内容不变不重写，
  写失败静默降级、不影响回合）。面板启动时尽力加载三份脚本，在台账下方按模式显示
  一行「最近一次」用户语言摘要；没有快照的模式不显示，也不新增任何 HTTP/控制服务/
  协议。
- **主题与动效**：只用 Magpie 主题令牌（`--magpie-*`，浅色/深色/壁纸都
  跟随，壁纸下字段落在半透明 pane 上）；背景透明、无内部滚动条；衬线字体
  只用在三个模式名上；强调色只在小面积（焦点环、主按钮、状态点）；所有
  动效 ≤ 400 ms 并带 prefers-reduced-motion 降级；300px 窄面板不横向溢出。
  复制用 `magpie.copy`，失败退化为选中该 id 并提示手动复制。就绪/错误/外来
  三个终态都会置 `data-weave-ready="1"`（验收探针用）。
- **模型清单从哪来**：面板沙箱 `connect-src 'none'`，读不到网关；宿主侧
  `models.mjs` 定时（TTL 60 秒，失败后 1s/2s/4s/8s/16s 退避再每 30s
  重试，单飞、fire-and-forget）从
  `<MAGPIE_ADDR>/v1/models`（默认 `http://127.0.0.1:3425`）取目录，过滤 `weave/*` 与旧 `fusion/*`（自环），按
  provider 分组排序后原子写入插件目录 `.generated/` 下的 `models.js`
  （`window.MAGPIE_FUSION_MODELS`）。刷新**不经过** `provider.models()`
  那条供应商列表路径，避免和网关互等。`models.js` 是运行时产物：落在
  点开头的 `.generated/` 子目录里，是因为 Magpie 的 pathsStamp 热重载
  巡检会跳过点开头目录（yetone/magpie#7198），避免 TTL 写盘触发宿主
  重启循环；`.generated/` 已在仓库 `.gitignore` 里，也不进 package.json
  的 `files` 打包清单。`.generated/` 下的生成物只有 `models.js` 与只读回执
  `receipt-fusion.js` / `receipt-swarm.js` / `receipt-advisor.js`（旧
  `pairs.js`/`control.js` 随控制服务一并删除）。
- **清单没生成时**：面板重试（带 cache-bust），仍失败就退化成每个模式两个
  可编辑文本框（提示填 `provider/model`），不会留死下拉；坏字段给**行内可见
  错误**，修正前应用被拒。
- **停用/清空的边界**：停用或清空的模式不再注册（健康态下注册表恰好等于
  已启用模式）；已停用模式的 id 得到「…模式已停用…请在 Weave 面板启用后
  再试。」的 400，未配置模式得到「…模式还没有配置…」并指向断代，旧自定义
  id 得到未知 id 文案——绝不静默回落到其它模式。
- **与 DSH 的差异**：我们**没有独立的上下文压缩模型**——压缩由客户端按
  模型条目声明的上下文上限驱动，所以面板里没有那一栏，只有一行静态说明；模型也
  不声明 Magpie 的 `compaction` / `seals` 能力。

## 数据目录

0.23 起 `~/.magpie-fusion/` **不再保存配置**：组合表只存在 Magpie 的 Weave
插件选项里（宿主自己的 plugins.json），旧 `pairs.json` 与 `.legacy-*.bak`
备份不再读取、也不再产生。该目录只剩引擎的运行时数据：

- `gateway-fusion.db`（SQLite 任务状态、事件溯源记录与 Swarm board；本地
  `gateway_usage`/`gateway_worker_calls`/`gateway_receipts` 统计表在 0.20.1 起默认
  不写入、读模型返回空/全零，历史行保留；可用 `FUSION_MAGPIE_DATA_DIR` 覆盖目录）
- `gateway-samples/`（保留位，插件不写样本）

除此之外插件不读写任何其他数据目录（插件目录 `.generated/` 下的 `models.js` 与
只读回执 `receipt-<mode>.js` 是面板资源，不属于用户数据目录）。Fusion / Swarm /
Advisor 共用同一个库与 schema，未新增迁移版本。

## 状态在哪看

Weave 插件挂在 Magpie 宿主里，没有独立状态页：任务/工单/事件、Swarm 看板消息与
verdict 在数据库 `~/.magpie-fusion/gateway-fusion.db`，运行日志（含
`[weave-plugin]` 前缀行）写入 Magpie 自己的日志。面板台账下方有一行只读的
「最近一次」运行回执条，来自插件目录 `.generated/receipt-<mode>.js` 的元数据快照
（无快照则隐藏；只含 phase、验证状态、检查通过/失败计数、审查结论、返工轮数与
updatedAt，不含 goal/summary/sessionKey）。Advisor 的每次回执记录（咨询/审阅、
kind=`turn`、`advisor_error` 等）除在 telemetry 开启时写 `gateway_receipts` 外，
还会向 `gateway_events` 追加一条 `receipt/recorded` 元数据事件
（kind/stage/status/chars/truncated/noConcerns/durationMs；建议正文不入库），
默认配置下也能查到审阅次数与结果类型。0.23 起
控制服务已删除，不再有 `GET /state` 端点（各工作流状态看数据库与日志：Fusion 的
验证状态与委派计数、Swarm 的 workers/verifier/board、Advisor 的
mode/mainSteps/consultations/deliveryReviews/lastAdviceStatus；分角色 usage
在默认关闭的本地统计下为全零/空）。旧的 3426
`/admin` 页面属于已弃用的独立网关，插件里不存在。

## 已知限制

- **共享宿主爆炸半径**：插件异常是单请求级的，但 Magpie 宿主 OOM/崩溃会
  连坐全部 Magpie 插件模型，Fusion 的内存态（挂起的 Worker）随之丢失。
  这类「归属表外」的 `tool_result` 有三种来源：宿主/进程重启、保存 options 触发
  宿主重载插件时 `retireReplacedEngines` 退役旧引擎、以及挂起条目 10 分钟
  （`PENDING_TIMEOUT_DEFAULT_MS`）过期。它们不再命中硬 400：协调器记一行
  `orphaned tool_result (N) treated as a fresh turn: <ids>` 后按新回合处理
  ——已死回合的编排态丢失，但 Lead 能看到完整消息历史并自行重定向。恢复的回合
  还会往 Lead 路径注入一行「执行状态已丢失」的提示块，让它确定性重定向而不是
  靠猜。代价是外来/畸形的 `tool_result` 形状同样会降级放行，结果取决于上游回答
  （可能是 502），而不是本地确定性的 400。
- **代码仍需重启**：改插件代码必须重启 Magpie；改组合不受此限制
  （`options.set` 后宿主自动重载插件并刷新模型列表）。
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
  返回建议，不会伪造工具调用或独立 UI 行；咨询次数/最近状态看数据库与日志。
- **Swarm 的并发是 LLM 波次并发，不是并发写工具**：多个 worker 的读写仍由客户端
  在同一回合逐个执行；path gate 只检查工具输入里的写路径（`extractWritePaths`），
  无法阻止 shell 命令内部改写范围外文件，也无法静态检查 diff 型补丁
  （`apply_patch`/`patch`）；这些调用只留 `out_of_scope_shell_warning` /
  `unguarded_write_warning` 警告回执与日志，边界仍依赖客户端原生权限与工单约束。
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

## 测试（0.23.0）

```bash
# 仓库根：引擎/工作流层
node --test test/*.test.mjs                        # 421/421 pass
# 本目录：插件层
node --test test/*.test.mjs                        # 159/159 pass
```

2026-12-22 实测，两项全绿，`git diff --check` 干净；零依赖视觉验收
（`node test/visual/run.mjs`，headless Edge 经 CDP 对 stub Magpie 窗口）`38/38`
截图干净（浅色/深色/亮壁纸/暗壁纸 × 720/480/300 px，加空配置/加载中/外来供应商/
无目录手填/429 保草稿/已保存状态；机器检查无横向滚动、无裁切文字、三个调用 id
首帧可见可点、状态不靠颜色区分、对比度、加载与就绪几何一致、主题令牌与透明底、
衬线只在模式名、reduced motion、键盘焦点环与目标尺寸、全页恰好一个原生
`<select>`、worker 跟随显示 〃）。性能（perf.mjs，5 次中位，17 与 257 模型
目录）：就绪 48/89ms、DOM 153/153 节点、字节 60.4KB/18.5KB gz、480/300px 高
496/570px、可聚焦控件 14——全部低于 0.22 基线硬线。真机检查（隔离 Magpie web
UI，headless Edge）：面板在 `.plugin-panel-body` 的就绪、三调用 id、无横向溢出、
复制可点、无帧异常，亮暗两主题截图通过（REALHOST 0.23 PASS）。隔离 Magpie
0.1.7042 冒烟 `18/18` 通过（注册表恰好三个模式无旧 id；**断代实证**——种入的
垃圾 pairs.json 字节不动、无备份/锁/feed 生成物；每模式经各自配置的 lead 对话；
未知 id 与已退役 `weave/demo` 得 400 契约且无冷却；完整委派链 200；weave 跳转
开销 p50 ≈ 11ms；经宿主 web API 的 `options.set`（同面板写路径）持久化到
plugins.json 且下一条请求用新 lead；0.21.1 的 5 项图片检查仍通过）。
native-save-probe（隔离沙箱 Magpie 0.1.7042）：保存 27ms、模型列表 372ms
自动更新、在途流按旧配置跑完、下一条请求用新配置（GATE native-save PASS）。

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
