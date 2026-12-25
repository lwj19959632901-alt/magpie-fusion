# Swarm（magpie-swarm）

> 第一次用？先看根目录 [README.md](../../README.md) 的「快速上手」：Swarm 是什么、怎么用、常见问题与术语。本文件是插件层技术说明。

把 **Swarm（蜂群）工作流**挂到 Magpie 上：调用 id 由模型组合派生（provider `swarm` + 唯一工作流 `swarm`），形如 `swarm/<模型组合短名>`（例：`swarm/kimi-k3+flash`）。
一组 Coordinator+Worker 组合对应一个调用 id；多个不同模型组合可并存，各自一个调用 id（0.28.0 起 `id` 字段废弃、由模型短名自动派生）。
它是 Google Antigravity 蜂群模式的移植。请求进入 Magpie 后，插件在本进程内完成编排：
拆片、命名工人并行、共享看板、独立验收；工具调用以 `tool_use` 注入客户端，由客户端
原生执行后以 `tool_result` 续请求，最后自己产出 Anthropic Messages 响应。插件除本机
回环 Magpie 网关外，唯一的对外网络是只读 GET GitHub Releases 公开元数据（无凭据、
无本机数据、失败静默，见「更新说明机制（0.50.0）」）；`api` 字段仍是不可达哨兵
`http://127.0.0.1:1/swarm`，所有响应仍由 `loader.fetch` 自产。

> 0.26.0 起只保留 Swarm。Fusion（强 Lead + 便宜 Worker）与 Advisor（主模型 + 无工具
> 顾问）两套编排已删除；旧调用 id `weave/fusion`、`weave/advisor` 得到明确 400。

对外插件清单名称为 **Swarm（蜂群）**；0.27.0 起 `provider id` 为 `swarm`、模型前缀为
`swarm/*`（旧 `weave/...` / `fusion/...` 选择需重新选为 `swarm/...`，并用
`magpie plugin login swarm` 或 UI「本机 Swarm（无需密钥）」重新登录一次）；旧
`magpie-weave` 安装需按新仓库重装为 `magpie-swarm` 并在面板重配组合（旧插件选项
不随包名/provider id 改名自动迁移）；SQLite 结构保持兼容（0.27.0 起数据目录
`~/.magpie-swarm/`、库名 `gateway-swarm.db`）。

各版本的变更记录统一在根目录 [CHANGELOG.md](../../CHANGELOG.md) 里
（0.27.0 的 Fusion/Weave→Swarm 命名统一改名记录见其中 0.27.0 条目）；本文件只写插件层当前实现与约束。

## 安装

仓库根目录的 `package.json` 就是 Magpie 插件包（`main` 指向
`gateway/plugin/index.mjs`，`magpie` 清单名称 `Swarm` 并声明 Swarm 面板 / 选项）：

```bash
# 1. 装进 Magpie（GitHub 仓库；Bun 把它装进 ~/.config/magpie/plugins/node_modules）
magpie plugin add github:lwj19959632901-alt/magpie-swarm

# 2. 登录一次（keyless 方法也要一条账号条目，Magpie 才会运行 loader）
magpie plugin login swarm
# 或在 Magpie UI 里点 Swarm -> 使用「本机 Swarm（无需密钥）」登录

# 3. 重启 Magpie 完成首次安装；之后改组合不需要重启
```

也可以在 Magpie 的 Plugins → Discover → **Unofficial, on GitHub** 里找到
Swarm 直接安装（仓库带 `magpie-plugin` topic）。本地开发时仍可
`magpie plugin add <仓库根目录或本目录路径>` 原地运行。

已装过旧版的升级路径：重跑 `magpie plugin update magpie-swarm`（或重跑上面的
`magpie plugin add` 命令）即可拿到新版本；各版本改动见根
[CHANGELOG.md](../../CHANGELOG.md)。

配置并启用后，`curl http://127.0.0.1:3425/v1/models | grep swarm` 应出现
`"id":"swarm/<模型组合>"`（如 `swarm/kimi-k3+flash`；只有已配置且已启用的组合才注册，调用 id 由模型组合短名自动派生）。

> **代码布局依赖（必读）**：`gateway/plugin` 目录**不自包含**。`index.mjs` /
> `engine.mjs` / `routes.mjs` 用相对路径复用仓库里的 `gateway/*.mjs` 与
> `src/paths.mjs|state.mjs`（不复制引擎，避免双份漂移）。根 `package.json` 的
> `files` 已把这些引擎文件列进包，所以从 GitHub / npm 安装后相对 import 仍然
> 有效；`magpie plugin add <本地路径>` 则原地运行（Magpie 的 `spec` 记录该路径）。
> 两份 `package.json`（根与本目录）的 `magpie` 块保持镜像：`name` / `icon` /
> `summary` / `maxConcurrency` / `panels.titles` 与 `options` 默认值两份一致
> （仅 `panels.file` 因包布局不同——根为 `gateway/plugin/panel.html`、插件包为
> `panel.html`——与 `files`/`exports` 等打包字段例外），
> `test/gateway-plugin-skeleton.test.mjs` 逐项钉死；新增 `magpie` 键先去那里加
> 对照断言。

**有意不声明的两项（0.48.0 起言明，Magpie 0.1.7503）**：两份 `magpie` 块都不写
`providers`，所以没有 `providers.swarm.localFolder`，也没有 `providers.swarm.risk`；
`index.mjs` 的 provider 注册对象（`config.provider[PROVIDER_ID]`）同样不带这两个键。
理由写在该注册处的注释里（package.json 不能写注释）：

- **不声明 `localFolder`**：宿主只认 `localFolder: true`，含义是「这个供应商在 Magpie
  所在电脑的某个目录里干活」（像插件代跑的厂商 CLI）。对不是直连本机的 agent（来自
  另一台电脑或经代理），路由组会跳过这类供应商，只剩它时直接回 403（`local_folder`）。
  Swarm 的出站虽走 `127.0.0.1:3425` 回环，但 provider 本身要应答远程 agent，读写与
  shell 也都借客户端原生工具执行，不是本机专用。
- **不声明 `risk`**：`risk` 是封号风险标记，面向经 Magpie 使用可能被封号的风险供应商；
  `true` 或一句纯文本说明（宿主最多显示 300 字）才会打标，缺字段、`false` 或空串都等于
  不声明。Swarm 不属于这类供应商。

## 配置（options）

配置事实是 Magpie 的 Swarm 插件选项 `options.pairs`（0.23 起唯一事实源；旧
`~/.magpie-fusion/pairs.json`、旧 `leadModel`/`workerModel` 选项键与
`servicePort` 均已删除且不再读取，断代声明见根 [CHANGELOG.md](../../CHANGELOG.md)
的 0.23.0 条目）。`pairs` 是数组，多条 swarm 组合可并存
（准入只查 `workflow`，同派生调用 id 去重、首个生效）。模型引用接受全限定 `provider/model`
（provider 段需是 Magpie 里已有供应商；模型 id 本身可以带 `/`，按第一个 `/` 切分）、
路由组引用 `group/<id>` / `auto/<model>`（可带 `:<effort>` / `[1m]` 后缀），或
`GroupFor` 接受的裸组名/id（如 `opus-anywhere`、`Opus anywhere`）、裸模型 id；
复用为 Coordinator 与 Worker 两个角色：

| 字段 | 含义 | 默认 |
| --- | --- | --- |
| `id` | 已废弃：0.28.0 起调用 id 由 `lead`/`worker` 短名派生（如 `dumate/kimi-k31` + `workbuddy/hy4flash` → `kimi-k31+hy4flash`）；选项行上的 `id` 被忽略 | 忽略 |
| `lead` | Coordinator 模型，例如 `dumate/kimi-k31` | 必填 |
| `worker` | 默认命名工人模型 | 必填非空 |
| `workflow` | 工作流枚举，只能是 `swarm`；缺省或空串按 `swarm` 归一化（等于默认值时省略不写） | `swarm` |
| `workflowOptions` | Swarm 的小 schema（见下表）；只在归一化后有键时写出 | 无 |
| `enabled` | 布尔；只在停用时写 `false`（已停用模式不注册、请求得到「已停用」400） | 启用 |

选型说明一句：角色槽就是成本路由旋钮——Coordinator 主槽用擅长拆解仲裁的强模型，
工人槽配更快更便宜的模型即可省钱；验证者（`verifierModel`）建议配与工人不同的模型
以保持对抗（缺省空 = 同 Worker 路由）；短任务与紧耦合编码不必硬开 Swarm。

空 `pairs`（或未设置）= **未配置**：不注册任何模型，对模式 id 的请求按 400 契约
拒绝；面板永不写出 `[]`（删除最后一个已设置的组合会被拒绝并解释）。

🔴 **`worker` 不能写空**：文件形状里 `worker` 必填非空——写 `"worker":""` 或不写
`worker`，整行会被校验拒掉（只记一行日志后跳过），该模式直接变成未配置。
「跟随 Lead」的写法是把 `worker` 写成**与 `lead` 相同的值**：面板保存时物化成
同值，读回显示 `〃`（同协调者）；引擎侧对已过校验的行按
`worker || lead` 取值，同值即跟随。

**图形入口只有一处**：供应商编辑页里的「Swarm」面板（`panel.html` +
`panel.js`，经典脚本、零依赖、无构建）——单列 Swarm 台账就是该模式的编辑器
（两个角色槽、条件字段、启用开关、「删除这个组合」、带「复制」的调用 id），保存走
列头的「保存」，经 Magpie 原生 `options.set` 落盘（见「保存与生效」）。模型下拉把健康
目录里的 `group/<id>`、`auto/<model>` 条目归到最前的「路由组」optgroup，其余仍按
provider 分组；裸组名/裸模型 id 不在下拉项里——可手改 `options.pairs` 录入，或在模型清单
缺失/为空时经面板手填（此时模型槽退化为手填框，见 `panel.js` `usesTyper`）。此系有意设计，
勿按 bug 上报。

### 工作流字段：`workflow` 与 `workflowOptions`

模式槽的 `workflow` 只能是 `swarm`（缺省或空串 = `swarm`）；
`workflowOptions` 是 Swarm 的小 schema：

| workflow | `lead` 槽 | `worker` 槽 | 额外模型 | `workflowOptions`（默认 / 钳制范围） |
| --- | --- | --- | --- | --- |
| `swarm` | Coordinator：只读规划/拆片/仲裁 | 默认命名工人模型 | `verifierModel` 可空（默认 Worker 路由，shell-only） | `maxWorkers` 3 / 1–4；`verifierMode` `auto\|off` / `auto`；`verifierModel` `""`；`maxWorkerSteps` 60 / 1–150；`maxReverify` 2 / 0–5；`maxReworkRounds` 3 / 0–10；`maxCoordinatorSteps` 64 / 1–200；`workerMaxTokens` / `verifierMaxTokens` 空 / 256–65536（按角色目录窗口，缺省 8192） |

verifierMode / maxWorkerSteps / maxReverify / maxReworkRounds / maxCoordinatorSteps / workerMaxTokens / verifierMaxTokens 这 7 个键面板没有控件，需在 Magpie 原生选项 JSON（设置页的原始 JSON textarea）里手改 workflowOptions；面板点「保存」会原样保留这些已知键。

校验与兼容规则：

- 非法 `workflow`（不是 `swarm`）的行在面板与引擎两侧都被丢弃（同一条承认
  规则 `strictSwarmFilter`，只查 `workflow`，选项行上的 `id` 从不读取）；
  引擎侧记一行日志，绝不改名后注册。
- `workflowOptions` 必须是对象；只保留 Swarm 的已知字段（未知字段忽略并 log），
  数字字段按表中范围 clamp，数字字符串也接受（面板表单值）。
- `workflowOptions.verifierModel` 非空时必须是可路由模型引用（`provider/model`、路由组引用或裸组名），且不能指向 `swarm` 自身（含裸 `swarm` 与后缀形式；旧 `weave` 与 `fusion` 同样拒绝）。
- **`workflow` 等于默认值 `swarm` 时省略不写**；`workflowOptions` 只在归一化后有键时
  写出；`enabled` 只在停用时写 `false`。
- 工作流、归一化选项与解析出的 verifier 路由都进入 `engineCacheKey`；改动后保存
  （宿主重载插件）或下一条请求重建 engine，在途请求继续旧 engine 直到流结束。
- 步数上限暂停与续跑：Coordinator 单轮达到 `maxCoordinatorSteps` 时暂停
  （`task/paused`），同会话的下一条用户消息会写 `task/resumed` 并继续原任务
  （保留 worker/verifier/requirements/board 与转录）；续跑依赖内存 session，
  空闲超过 `sessionTtlMs`（默认 30 分钟）被回收、网关重启、配置变更（面板保存
  触发宿主重载、内存 session 随旧引擎退役）或回合被中止后，暂停的任务不可
  恢复、另起新任务（另起前向 Coordinator 注入确定提示「上次暂停的任务已不可
  恢复（配置变更、网关重启或会话已回收），已另起新任务。」）。
- 调用方可读的响应信号头有三个：`x-swarm-turn: paused`（步数上限暂停的回合）、
  `x-swarm-verification`（finish 回合，取最近验证结论，枚举 `verified` /
  `unverified` / `failed`）、`retry-after`（lead
  全路由失败且最后一个错误自身无 retry 头时，按各失败路由最小正 `retryAfterMs`
  聚合成秒、向上取整）。回合内有未 completed 终态 worker 时，Anthropic 面正文
  另带 `{name, reason}` 数组——流式 `message_delta` 加 `worker_failures`、非流式
  JSON 加 `workerFailures`，无失败不出现；OpenAI / Responses 方言按有意设计不
  携带（0.40.0 起钉为契约）。
- 模型显示名按工作流前缀生成：`Swarm · lead+worker`（两角色同模型时折叠为
  `Swarm · lead`；0.22.0 起删除自定义 `name` 字段，显示名永远是计算值）；
  只有已配置且已启用的模式才注册模型。

🔴 **自环拒绝**：`swarm/...` 与裸 `swarm`（含 `:<effort>` / `[1m]` 后缀），以及旧
`weave/...` / 裸 `weave`、旧 `fusion/...` 与裸 `fusion` 一律拒绝（Coordinator 与
Worker 两路、verifier，构造时与每次出站 HTTP 前各断言一次），错误文案「lead/worker
不能指向 swarm 自身」。把 `lead` 配成 `swarm/...` 等于让插件递归调用自己。选项值若不是合法模型引用
（例如手改 `plugins.json` 写成 `kimi-k31/` 或 `/kimi-k31`），加载时会 **忽略该值并打
一行 log**，不会让每个请求都 400；裸组名/裸模型 id（如 `kimi-k31`、`opus-anywhere`）
是合法引用，会保留。⚠ 路由组成员盲点：Magpie 的
`/v1/models` 不暴露路由组成员清单，插件无法在运行时判断某个路由组是否包含
`swarm/*`（及旧 `weave/*`、`fusion/*`）模型；把这样的组配成 Lead/Worker/verifier
会回连本插件并递归——配置路由组时请排除 swarm 自身。

出站调用按宿主注入的 `MAGPIE_ADDR` 定位本机 Magpie 网关（默认
`http://127.0.0.1:3425`；通配地址归一回环，非法值回落默认），用 `node:http`
直连，不复用被 Magpie 打补丁的全局 `fetch`（那会剥掉 `x-magpie-*` 头并按
账号代理由宿主处理）。loopback 免密钥，`x-api-key` 固定为 `magpie`；若宿主开启
「本机也要求密钥」，宿主 preload 会替换成本机密钥。模型槽位支持 `provider/model`、
路由组引用 `group/<id>` / `auto/<model>` 与裸组名/id（可带 `:<effort>` / `[1m]`）；
内部调用透传 `x-magpie-session`，并按模式 id 用
`input.magpie.load` 上报并发占用（`maxConcurrency = 2` 为 100%）。

## 保存与生效（原生 options，无需重启 Magpie）

面板保存走 Magpie 原生 `options.set`：列头的「保存」提交 Swarm 那一行。

- **写整份 options**：`options.set` 替换整个 options 对象，所以保存前先重新
  `options.get`，把非 `pairs` 键原样写回；`pairs` 用面板上改好的值重建 Swarm 行——
  该行只写字段表里的已知字段，手改进来的未知字段被丢弃。
- **生效**：宿主随即自动重载插件并刷新模型列表——不用手动刷新：新配置的
  模式 id 自动出现，停用的模式自动消失。正在进行的请求按旧配置跑完（旧 engine
  等响应流结束后才关闭），下一条请求用新配置。隔离沙箱 Magpie 0.1.7042 实测：
  保存 27ms，模型列表 372ms 自动更新（证据脚本 native-save-probe）。
- **限速**：Magpie 对 `options.set` 限速 1 次/秒；被拒（429）时面板保留改动，
  不丢未保存编辑，稍后再点「保存」即可。
- **失败可见**：`options.get`/`options.set` 失败、或面板跑在外来环境（拿不到
  Swarm provider 上下文）时，面板进入显式错误态并说明原因，绝不盲写。
- **客户端**：改模式不需要重启 Magpie。已经打开的会话
  若仍持有旧上下文窗口，新开一个会话即可使用新声明。

## 切换大脑 / 执行者

「一个组合 = 一个调用 id」：`swarm/<模型组合短名>`（如 `swarm/kimi-k3+flash`）对应一组 Coordinator+Worker 组合。
组合在**供应商编辑页的 Swarm 面板**里改（单列 Swarm 台账就是该模式的编辑器：
两个角色槽 + 条件字段 + 启用开关 + 「删除这个组合」+ 列头「保存」，见下文
「组合列表管理器」）。

组合表只存在 Swarm 插件选项 `options.pairs` 里（0.23 起唯一事实源，无文件、
无 CLI），规范形状（0.28.0 起 `id` 废弃——调用 id 由 `lead`/`worker` 的模型短名自动派生；
多条 swarm 组合可并存；`workflowOptions` 与 `enabled` 可选，`enabled` 只在停用时写 `false`）：

```json
{
  "pairs": [
    { "lead": "dumate/kimi-k31", "worker": "workbuddy/hy4flash",
      "workflowOptions": { "maxWorkers": 2, "verifierModel": "dumate/kimi-k31" } }
  ]
}
```

上面示例就是成本路由旋钮的配法：强 `lead`（Coordinator）+ 便宜 `worker`。

`lead`/`worker` 必须是可路由模型引用形式的非空 id；provider 段是
`swarm`（或旧 `weave`、`fusion`）的条目会被跳过（自环拒绝）。读取走严格 Swarm 过滤
（`strictSwarmFilter`）：`workflow` 为 `swarm`（缺省按 `swarm`）的组合行才被承认，
多条组合并存、同派生调用 id 去重（首个生效）；workflow 非 swarm 的行记日志丢弃
（与面板同一条承认规则），绝不改名注册。`options.pairs` 为空（或未设置）时组合表为空：不注册模型，
对模式 id 的请求按 400 契约拒绝，文案指向断代（配置在 Swarm 插件选项里，旧
pairs.json 与旧选项键不再读取）。

### Swarm 工作流细节

**Swarm**：

- **Coordinator**（`lead` 槽）工具面 = 只读客户端工具（`leadToolsFor`）+
  `swarm_spawn` / `swarm_wait` / `swarm_post` / `swarm_read` / `swarm_verify` /
  `swarm_finish` + `swarm_read_state`。它在 worker 运行期间不能直接输出最终答复，
  必须用 `swarm_wait` 等待或 `swarm_finish` 收口。
- **命名 Worker**：工具面 = 客户端工具（`workerToolsFor`；`explore` / `text` 模式
  机械去掉写工具）+ `swarm_submit_result` + `swarm_post` / `swarm_read` /
  `swarm_read_state`。每个 worker 独立上下文、独立步数上限、独立 `allowedPaths`
  与冻结 `checks`；`dependsOn` 构成 DAG（拒绝自依赖与环），依赖失败时标
  `blocked(dependency_failed)`；可选 `workerModel` 经自环哨兵解析成独立路由。
- **共享 board**：`swarm_post` / `swarm_read` 与 worker 报告、verdict 都落 SQLite
  `gateway_swarm_posts` 表，`swarm_wait` 返回最新看板摘要；消息是数据，提示注入
  类文字不作为指令。发帖寻址是显式契约（0.43.0 起）：@名入列前统一小写
  （去重、已知收件人核对与提及投递同一域），省略 `to` 默认 @all，显式给出
  但没有有效收件人的 `to` 拒绝为 `swarm_post_invalid`；去重后超 32 的收件人
  被截断并以 `droppedRecipients` 回报砍掉条数，非 @all/@coordinator/会话内
  工人名的收件人以 `unknownRecipients` 回报（帖子仍按原址落库），回执回显
  最终 `recipients`。
- **并发与路径门**：每波最多 `maxWorkers` 个 worker 并行 `Promise.allSettled` 推进，
  单个失败不拖死其它；implement 模式的写工具调用先经 `extractWritePaths` 与
  `allowedPaths` 检查，越界整步拒发并记错重试；shell 命令与 diff 型写工具
  （`apply_patch`/`patch` 等，参数里提不出路径）不拦但记
  `out_of_scope_shell_warning` / `unguarded_write_warning` 警告回执与日志
  （参数只留截断预览）；多个 worker 的外部 tool_use 在同一客户端回合里由多 owner
  bridge 归属回各自 owner。
- **独立批次 verifier**：`verifierMode: auto`（默认）在 completed 且带冻结 checks 的
  worker（implement / text / explore）尚未验证时启动（shell-only 工具面 + 批量
  提交）；对每个 worker 判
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

### 事实源与空表语义

0.23 起没有优先级问题：`options.pairs` 是唯一事实源，读取路径上不存在任何文件
或旧选项键兜底（旧 `pairs.json`、旧 `leadModel`/`workerModel` 一概不读）。

**空组合表**：`options.pairs` 为空（或未设置）就是未配置——不注册模型，对模式
id 的请求得到「模式还没有配置」400，文案指向断代。面板永不写出 `[]`：删除
最后一个已配置模式会被拒绝并解释。

**magpie 原生设置入口的显示**：magpie 插件设置的选项编辑器是**原始
JSON textarea**，`pairs` 数组会原文整段显示在里面。要改模式请用 Swarm
面板（下拉选择、保存校验），不要在这里手编——手编的坏行虽然
不会 400，但会在面板上挂着行内错误直到修正。例外：上面 7 个面板无控件的
workflowOptions 已知键可以在这里手编——已知键会被校验/钳制，坏值忽略
并记日志，未知键忽略。

### Lead 路由与保险丝（内置常量）

0.23 起这些编排与成本策略不再是组合字段，而是 `pairs.mjs` 里的内置常量
（手改进 options 的同名旧字段被忽略，不进引擎缓存签名）；引擎行为与 0.22 的
默认组合逐字节一致：

- **Lead 路由**：Swarm 只有组合自己的 `lead`（Coordinator）一条路由——0.22 的
  `leadFallbacks` 显式备用列表字段已删除，不再有任何跨 lead 切换。
- **保险丝 180s**：lead 单次出站调用的保险丝固定 **180000 ms（3 分钟）**。
  烧断即 abort 出站请求（顺带掐掉 magpie 自身的重试链），按超时处理。
  180 s 是为了避开健康的长思考轮；它不可调，健康慢 lead 不会在回合中途被掐断。

0.26.2 起 Fusion 时代的**步预算（8）/冷却（60s）/上下文老化（1MB）**常量连同
实现（`elideOldToolResults`）已删除：Swarm 协调器只用 `maxCoordinatorSteps`
（默认 64，钳 1–200）作单轮步数上限；不再有 Lead 上下文省略车道（Fusion 的
`driveLead` 已随 `coordinator.mjs` 在 0.26.0 删除）。

### 上下文 / 输出上限（目录窗口 → 默认）

0.23 起组合上的显式 `contextLimit`/`outputLimit` 字段已删除（手改进来的被
忽略）。每个组合声明的窗口按**两级**解析：① 目录快照
（`.generated/models.js`）里该组合 **Lead** 的真实窗口（上下文钳
8000–4000000、输出钳 256–65536，取不到或不是正数则跳过）；② 历史默认
**200000 / 8192**。解析结果就是
Magpie 里 `swarm/<id>` 模型条目的 `limit`：客户端按声明的上下文算预算与
压缩时机，声明小了会过早压缩。路由组引用的匹配层级：去后缀精确 id、裸 id/名、slug、
`auto-<slug>`、显示名/slug；歧义或查不到一律回落默认 **200000 / 8192**，不猜成员、无面板
信号。唯一的日志信号：快照命中而 Lead 的裸名/路由组引用查不到条目时打一行 log（引原文，
请核对拼写）；全限定 `provider/model` 的 miss 不打，那通常只是供应商条目缺席。

- **声明反映的是主 Lead 的窗口**：客户端
  发来的整根历史落在 Lead 上，Worker 只收简报、从不承接客户端历史（旧规则
  取 `min(lead, worker)` 只会把 1M 的 Lead 误压到 Worker 的窗口，保护不到
  任何真实请求）。
- **`maxContext` 广告**：目录快照里主 Lead 另有正的 `maxContext` 且**大于**该组合
  解析出的上下文上限时，钳入上下文范围后随模型条目广告；钳回不再更大或取不到值
  时省略该字段（models.mjs 只把正值带进目录快照，保持无该字段的快照与旧形状字节
  一致）。
- 快照由宿主**本地读取**（`config()` / `provider.models()` 都不发请求，见
  `models.mjs` 的死锁注释）；快照自身由 TTL 刷新（60 秒，失败后
  1s/2s/4s/8s/16s 退避再每 30s 重试）维护，所以成员窗口变化后，声明值要等
  **目录刷新 + Magpie 下次重读 `provider.models()`**（启动、每小时、保存
  options 触发的插件重载，或手动刷新模型列表）才更新。

- **单次输出上限 vs 回合合计**：客户端 `max_tokens`（OpenAI 方言的
  `max_completion_tokens` / `max_output_tokens` 经归一）只限制每个 lead 步骤的
  单次输出，缺省 8192；一个客户端回合最多 `maxCoordinatorSteps`（默认 64）个
  lead 步骤，所以回合总 output 可以远超 `max_tokens`。worker/verifier 不继承
  客户端值，使用各自角色预算：按各自角色模型（`workerModel` 覆盖时按覆盖模型）
  在目录快照里的输出窗口取值（缺省 8192），`workflowOptions.workerMaxTokens` /
  `verifierMaxTokens` 可显式下调（与目录窗口取较小值），`config.maxTokens` 仅作
  上限/测试覆盖。响应的 `usage` 是本次 HTTP 请求内 lead + worker + verifier 调用的
  合计，不是上下文占用。cache 用量口径：上游报告的 `cache_read_input_tokens` /
  `cache_creation_input_tokens` 一并计入合计；Anthropic 方言仅在值有限时原样透传
  这两个字段，OpenAI 方言把 `cache_read_input_tokens` 映射为
  `prompt_tokens_details.cached_tokens`（cache creation 无 OpenAI 对应字段，不透传；
  `cached_tokens` 独立携带、不并入 `prompt_tokens` / `total_tokens`，调用方不要重复累加）。

### 推理档位（variants 与 X-Magpie-Effort）

0.48.0 起（适配 Magpie 0.1.7503）档位分两段处理：声明哪些档位、请求用哪个档位。

- **声明哪些档位（`variants`）**：模型条目仍声明 `reasoning: true`。`models.mjs` 刷新
  目录时读每个 `/v1/models` 条目的 `reasoning_levels`，没有再读
  `supported_reasoning_levels[].effort`（去空白、按原顺序去重），非空时写进快照条目的
  `reasoningLevels`；注册时每个组合的 `variants` 按其 **Lead** 条目的档位顺序生成
  `{<档位>: {}}`（例如 `{low:{}, high:{}, max:{}}`），条目匹配与窗口同一套
  `catalogEntryFor` 规则。Lead 条目没有档位、查不到条目或没有快照时保持历史默认
  `{max:{}}`；不借用 Worker 的档位，`AUTO_MODEL` 常量本身不改。没有档位的快照与旧
  形状字节一致。档位声明与窗口一样，要等目录刷新 + Magpie 下次重读
  `provider.models()` 才更新。
- **请求用哪个档位**：宿主经请求头 `X-Magpie-Effort` 告知所选档位。`index.mjs` 在方言
  归一之后、交给引擎之前调用 `client-codec.mjs` 的 `applyMagpieEffort`（纯函数，不改
  入参）：档位来源依次为该请求头、原始请求体的 `reasoning_effort`、`reasoning.effort`，
  取第一个非空字符串（去空白、转小写）。`minimal` / `low` / `medium` / `high` / `xhigh` /
  `max` 写成 `output_config.effort` 并打开 thinking（已是 `enabled` / `adaptive` 时原样
  保留，其它值改为 `{type:"enabled"}`）；`none` / `off` / `disabled` 写
  `thinking: {type:"disabled"}` 并只去掉 `output_config.effort`；`output_config` 的其它
  键两种情况都保留。没有来源或遇到未知词（如 `turbo`）时 body 原样不动，未知词也不会
  落到后面的来源。
- **贯穿三路出站**：`swarm.mjs` 把归一后的 `output_config` 交给 worker、verifier 与 lead
  三处调用，`worker.mjs` 再转给 `callLlm`；`llm.mjs` 出站 `/v1/messages` 只在 `effort`
  是非空字符串时写 `output_config: {effort}`（`format` 等其它键不转发），thinking 仍按
  原规则只透传 `enabled` / `disabled`。GLM、DeepSeek 等只认 `output_config.effort` 的
  供应商，所选档位因此真正生效。

### 输入模态与图片

每个组合的调用 id 声明的 `modalities.input` 严格等于 **Coordinator（Lead 槽）在目录
快照里的输入模态**（`pairs.mjs` 的 `resolveInputModalities`；目录里查不到时为
`["text"]`）。客户端内容全部流向 Coordinator，且 Swarm 没有 Lead→Worker 图片
转发车道（Fusion 的 `parkedImages` / `fusion_delegate` 逻辑随 `coordinator.mjs`
在 0.26.0 删除；工人经 `swarm_spawn` 只收文字简报），所以 Worker 的模态**不会**
撑宽声明——0.26.0 期间遗留的旧 `resolveImageForward`（Coordinator 纯文本 + 工人
收图 ⇒ 声明追加 `image`）已在 0.26.1 删除，声明与运行时能力重新一致。

🔴 **Coordinator 纯文本 ⇒ 调用 id 纯文本**：Magpie 在网关层按声明的
`modalities.input` 拒图，客户端不会给纯文本 Coordinator 发图。客户端配置里
该规则的 `supportsImage` 是**按配对成立的事实**，不是常量。换组合后
核对：`magpie provider refresh swarm` 后看 `/v1/models` 里对应 `swarm/<模型组合>` 的
`modalities.input`，再同步规则。

**旧快照的保守退化**：没有目录快照、或快照是旧格式（条目里没有 `input` 数组）时
声明 `["text"]`。**声明**（`modalities.input`）要等 `provider.models()` 重算后才
更新（宿主启动、每小时、保存 options 触发的插件重载，或手动刷新模型列表；目录侧
60 秒 TTL + 失败退避重试）。无目录时回落到内置 `AUTO_MODEL` 默认值（`["text"]`）；
没有已启用模式时不注册模型。目录模态翻转只影响声明，不再重建引擎（引擎缓存键
不含图片转发标志）。

**图片 URL 与 base64**：公开 http(s) 图片 URL（0.21.1 起，字符串或 `{url}` 对象）与
base64 `data:` 图片转成 Anthropic 图片块交给 Coordinator；本机/私网/保留地址、带用户
名或密码的 URL、非 http(s) 协议、非 base64 的 `data:` URL 只留文字占位、不转发，
Swarm 从不下载图片。图片不转给工人。

**单路由错误语义**（Swarm 只有自己的 Coordinator 一条路由，Worker 路由不变）：

- 可切换的错误码：`llm_upstream_status`（HTTP 错）、`llm_upstream_unreachable`
  （连不上）、`llm_upstream_invalid_json`（返回不是 JSON）、`llm_timeout`
  （保险丝烧断）。单路由下没有「下一个路由」可切：错误直接成为终态错误，
  保留真实上游 HTTP 状态码与重试头（无状态时 502）。（0.26.2 起没有 lead
  冷却窗口——那属于已删除的 Fusion 常量；下一条请求照常尝试同一条 lead。）
- **软限流/退化响应（空 thinking 或无 text 块）**：上游返回 HTTP 200 但
  content 里没有任何可读文本（例如限流时只剩一个空 thinking 块、或 content
  是空数组且 stop_reason 不是 tool_use）时，记 `lead_degraded` 收据；唯一
  路由退化即最后路由退化，空响应原样透传（不编造）。
- **`llm_aborted`（客户端主动中止）** 按原样返回 502。
- 每轮 `turn` 收据记录**实际使用**的 lead 路由（任务创建时的 `selection`
  记的是静态主 lead）。

改配置只有一条路：**用面板的组合列表管理器**（见下文「组合列表管理器」）。
单列 Swarm 台账带角色槽、启用开关与「删除这个组合」，列头「保存」经原生
`options.set` 保存，宿主自动重载插件、模型列表自动跟上，**不需要重启
Magpie、也不需要手动刷新模型**。引擎签名按 **解析后的有效 lead 路由 +
保险丝 + leadTools + workerTools** 计算（不含 0.26.1 删掉的图片转发标志与
0.26.2 删掉的步预算/冷却/上下文常量；不是显式
配置），保存后下一个请求即按新签名重建引擎；在途请求沿用旧 engine 直到流
结束。**只有改插件代码本身才必须重启 Magpie。**

边界：健康态下注册表恰好等于已启用模式——停用或删除的模式在保存后从列表
消失，对旧 id 的请求得到 400 契约（绝不静默回落到其它模式）。

## 组合列表管理器（供应商面板）

`package.json` 的 `magpie.panels` 在**供应商编辑页**（`slot: "provider"`）
里挂了一块标题为「Swarm」的面板（`panel.html` + `panel.js`，经典脚本、零
依赖、无构建、无内联脚本）。0.30.0 起是一张**分区台账**，0.50.0 起自上而下六个分区：
**更新说明 / 组合管理 / 当前组合 / 选项与状态 / 最近一次运行 / 使用说明**（0.51.0
起由「说明」改名），每区带小标题与右侧摘要；台账与回执装进 `.card` 卡片，台账内以
「角色」「选项与状态」两条分隔带分区，状态格带「状态」小标（0.26 起曾是单列 Swarm
台账）：

- **导语与格内提示（0.51.0）**：组合管理上方一句话「让几个模型组队干活：一个拆
  任务，几个动手，一个检查。比只用一个模型更费额度。」；协调者、工人、验证者、
  并发工人四格各带一行提示（「拆任务、做验收，建议用最聪明的模型」「动手干活，
  建议用便宜快的模型」「检查工人的结果，建议和工人用不同模型」「越多越快，也越费
  额度」），提示写进格子的读屏名称，加载骨架里也带着。别家 provider 时导语隐藏。
- **使用说明（0.51.0）**：默认只露一个「展开详细说明」按钮（`aria-expanded`），
  12 条列表留在 DOM 里只是 `hidden`；展开状态只由这个按钮改，重绘不收回。按钮在
  确认是 Swarm 供应商后才生成。列表写清调用 id 派生规则、〃 语义、停用与删除的
  区别、保存会重载插件与暂停任务怎么续跑。三个角色的模型怎么挑，见根 [README.md 的「怎么选模型」教程](../../README.md#怎么选模型)。
- **更新说明条（0.50.0）**：分区顶部一条折叠的「更新说明」条，只在有新版本时出现、
  默认折叠；点开显示每个 Release 的版本/日期/纯文本 notes/更新方法与 GitHub 按钮
  （`api.open` 同步打开，非 `https://github.com/` 链接回退到 Releases 页，宿主没有
  `open` 时状态行提示手动打开）；更新到最新版本后自动消失；loading / error / 外来
  provider 时隐藏；数据来自 `.generated/update.js`（见「更新说明机制（0.50.0）」）。
- **组合管理区（0.29.0 起）**：台账上方一行「组合」条——每个已配置组合一枚 chip
  （标签为派生调用 id 后缀、title 完整调用 id、当前编辑的 chip 高亮、`aria-pressed`），
  点 chip 切换；「＋ 新建组合」开一个空组合（保存后追加进 `options.pairs`）；有未保存
  的改动时切换/新建会提示先「保存」或「撤销」（不静默丢改动）；删除走状态格的
  「删除这个组合」。摘要显示「共 N 个，点一下切换」。
- **当前组合区**：Swarm 列恒显（含未设置态），行自上而下为：列头
  （模式名 + 「保存」「撤销」按钮）、调用 id（`swarm/<模型组合>`，首帧可见、点击复制）、
  两个角色槽（协调者 / 工人）、两个条件字段槽（验证者 + 并发工人）、
  状态（启用 / 停用 / 需修复 / 未设置 / 删除，外加加载中与错误两个瞬态）与一行备注。
  行内 label 与控件一一对应（a11y）。
- **一个游动的原生 `<select>`**：全页没有一排静态下拉，只有一个透明 select
  跟随指针悬停或焦点落在哪个格子上就接管哪个格子（格子签名命中时连 DOM 都
  不换）；纯键盘 Tab 也能把它带到每个可编辑格。原生弹出列表，零自绘控件。
- **显式保存与写路径守卫（0.30.0）**：点列头「保存」提交当前组合。保存先
  `await options.get` 取新鲜快照再重建 `pairs`（不用加载期快照，不吞宿主并发新增
  的行）；目标行按保存态派生 id 定位（绝不用跨 get 的对象引用；0.30.1 起存量重复
  派生 id 的候选行先按保存内容、再按组合序号定位，第二行也能编辑/删除）；同组合在
  别处被改或删 → 拒写（不触发 `options.set`）、改动保留，banner 给出唯一「重新
  读取（放弃我的改动）」入口（0.30.1 起冲突只由 banner 承载、status 不重复，保存中
  隐藏该按钮）；其它行（其它 swarm 行与非 swarm 行）原样带过；结果里引擎会接纳的
  swarm 行数为 0 即拒（外来行在场时删除最后组合同样被拒，仅剩坏行也拒）；新建组合
  走显式 append 分支；`workflowOptions` 整份透传（引擎认识的 `verifierMode` /
  `maxWorkerSteps` / `maxReverify` / `maxReworkRounds` / `maxCoordinatorSteps` /
  `workerMaxTokens` / `verifierMaxTokens` 不再被吞，只覆盖 `maxWorkers` 与
  `verifierModel`）；`workflow` 等于默认值 `swarm` 时省略不写（0.33.0 起），
  `enabled` 只在停用时写 `false`。改动未保存时备注写明「点「保存」后生效。保存时
  插件会重新加载，正在跑的请求会先跑完；模型列表自动更新，下一条请求用新设置」。Magpie 对
  `options.set` 限速 1 次/秒：被 429 拒绝时改动原样保留，不丢编辑（0.30.1 起只在
  带限速措辞——once a second / per second / rate limit / too many requests /
  throttl / 每秒 / 限流——时判为限速，裸 429 不误报；「at most 4 workers」
  「too many」也不误报）。
- **〃（同协调者 / 同工人）**：worker 与 lead 相同即工人同协调者——读回显示 `〃`
  与「同协调者」，保存时物化成与 lead 同值；swarm 的验证者留空显示 〃（同工人）。
- **两步删除（0.30.0 改可见确认按钮）**：状态下拉恒为三个选项、文案不改写；
  选「删除这个组合」只进入待确认态（不暂存、不出「保存」），台账内出现
  可见的「确认删除」与「取消」两个 24px 按钮，点确认才暂存整列
  划线，「保存」后该模式行从 `pairs` 里移除；取消或改选其它词即复原。删除最后
  一个已设置的组合会被拒绝并解释——空表等于未配置，面板永不写出 `[]`；想停用请选
  「停用（保留设置）」。0.30.1 起未保存的组合「删除」选项禁用并说明「还没保存，
  保存后才能删除」；0.34.0 起最后一个组合（`admittedOthers() === 0`）在
  列表步骤就由状态行拒绝，不再进入待确认态；确认行按删除前该 id 是否被服务与删除后
  是否仍由另一行提供区分四种文案（仍由另一个组合提供 / 改由另一个组合提供（重新出现
  在模型列表里）/ 从模型列表里消失 / 仍然不在模型列表里）。
- **加载校验与准入前置（0.30.0）**：与引擎同一条承认规则——`workflow` 缺省或
  等于 `swarm` 且字段校验通过的行才显示；`workflowOptions` 必须是对象，验证者必须是
  可路由模型引用且不能指向 `swarm`/旧 `weave`/`fusion`。坏值给**行内可见错误**，
  修正前「保存」被拒，绝不静默改名或丢行。0.30.0 起准入规则也前置到面板：派生
  id 重名（含 slug 折叠，只算引擎会接纳的行）、派生 id 超 64 字符、非法 id、自环
  → 行内备注 + 「保存」置灰 + 不触发 `options.set`；面板与引擎的准入规则由
  `test/panel-parity.test.mjs` 机械对拍，写路径由 `test/panel-write.test.mjs` 覆盖。
  0.30.1 起空协调者、非字符串 lead/worker/verifierModel 也按准入拒绝并给 must
  备注（「先选协调者」或「模型写法不对」）。0.33.0 起存量行里的非布尔
  `enabled`、非字符串 `workflow`、非普通对象 `workflowOptions` 与空 `worker`
  显示「需修复」并阻塞无关编辑，只在显式改选对应格后修复（选「启用」/「停用」
  会把坏 `workflow` 行标脏，保存时按 `swarm` 规范写）；重复派生 id 区分「本组合
  会被忽略」与「保存后另一个会失效」并都拒写（banner 均含「重新读取（放弃我的
  改动）」）；非 ASCII 短名派生不出调用 id 时报 `empty-id`，不再误报超过 64 字符；
  默认 `workflow` 省略不写。0.34.0 起坏 `workflow` 行只在重选「状态」后放行
  （`bad-workflow`），改协调者不再清空 `worker` 坏值——空 `worker` 行须先选具体
  工人再选回「〃 同协调者」，或点备注里的「改为同协调者」按钮；被更早组合遮住的
  重复行显示「需修复」并在状态格说明占位组合启用与否，组合 chip 标「· 重名」；
  备注点名出错的字段（`enabled` / 工人 / `workflow` / `workflowOptions`）。
- **渲染源只有 options**：面板经 `window.magpie.options.get` 读组合；没有
  feed、没有文件、没有控制服务（模型清单、只读回执与更新说明是插件目录
  `.generated/` 下的同源脚本，只用于展示，不参与配置写回）。`options.get` 失败或拿不到 Swarm
  provider 上下文时进入显式错误态并说明原因，写控件不可用，绝不盲写。
- **最近一次运行回执条（只读）**：每回合收尾时，引擎按**本引擎本回合的
  session→task** 关系取任务状态元数据（phase、验证状态与检查通过/失败计数、
  审查结论、reworkRounds、updatedAt；0.49.0 起另带产生该回执的组合名 `combo`
  与验证失败的真实原因 `failureReason`——失败检查标识或批次失败原因码，验证
  通过时省略；绝不含 goal / summary / sessionKey / report 正文），原子写入插件
  目录 `.generated/receipt-swarm.js`（内容不变不重写，
  写失败静默降级、不影响回合）。面板启动时尽力加载该脚本，在「最近一次运行」
  分区单独成卡显示一行用户语言摘要（含「组合 …」与「原因：…」两段；`fmtWhen`
  带 try/catch：宿主无可用 Date
  构造器或时间戳畸形时只丢时间，不让面板挂掉）；没有快照则不显示，也不新增
  任何 HTTP/控制服务/协议。
- **主题与动效**：只用 Magpie 主题令牌（`--magpie-*`，浅色/深色/壁纸都
  跟随，壁纸下字段落在半透明 pane 上）；背景透明、无内部滚动条；衬线字体
  只用在模式名上；强调色只在小面积（焦点环、主按钮、状态点）；所有
  动效 ≤ 400 ms 并带 prefers-reduced-motion 降级；窄屏 <400px 与宽屏 ≥600px
  两档重排间距与字号，300px 窄面板不横向溢出。0.30.1 起深色与暗壁纸的次级
  文字回落到 `fg-2`、亮壁纸 accent 向 `fg` 混合以过 4.5:1；分区/band 标题
  11.5px、cap/pv 12px，调用 id 不折行。每个可聚焦元素都有焦点环规则（含列头
  `.hd`、0.30.1 补 `.typer`，`:has()` 缺失时以 `.focused` 类兜底；0.33.0 起
  `:has(>.roam:focus-visible)` 与 `.focused` 拆成独立规则，`change` 重绘后保留
  `.focused`，指针 arming 不加该类）。复制用
  `magpie.copy`，失败退化为选中该 id 并提示手动复制（兜底不再往 `.t` 插
  `<wbr>`；加载中、读取失败、未选协调者或派生不出调用 id 时禁用并给出对应 title；
  复制提示区分设置有问题 / 还没保存 / 当前改动有问题 / 已停用）。
  就绪/错误/外来三个终态都会置
  `data-swarm-ready="1"`（验收探针用）。
- **模型清单从哪来**：面板沙箱 `connect-src 'none'`，读不到网关；宿主侧
  `models.mjs` 定时（TTL 60 秒，失败后 1s/2s/4s/8s/16s 退避再每 30s
  重试，单飞、fire-and-forget）从
  `<MAGPIE_ADDR>/v1/models`（默认 `http://127.0.0.1:3425`）取目录，过滤 `swarm/*` 与旧 `weave/*`/`fusion/*`（自环），按
  provider 分组排序后原子写入插件目录 `.generated/` 下的 `models.js`
  （`window.MAGPIE_SWARM_MODELS`；Lead 档位非空的条目另带 `reasoningLevels`，见
  「推理档位（variants 与 X-Magpie-Effort）」）。0.48.0 起按 Magpie 0.1.7503 的分页
  契约读取：每次请求带 `limit=1000`，响应为 `has_more: true` 时以该页 `last_id`
  （缺省取最后一个非空 `data[].id`）作 `after_id` 续翻，最多 20 页，合并后只解析一次；
  裸数组或没有 `has_more: true` 的响应就是完整目录，只发一次请求。第 20 页仍
  `has_more`、或续翻页 `data` 为空 / 取不到 id 时本次刷新按失败处理（照常退避重试），
  不写半截目录，已有 `models.js` 字节不变；所有页共用一个中止信号（同一个 8 秒超时，
  `close()` 一并中止），多于一页时记一行「models: 模型目录已分页拉取（N 页）」日志。
  刷新**不经过** `provider.models()`
  那条供应商列表路径，避免和网关互等。`models.js` 是运行时产物：落在
  点开头的 `.generated/` 子目录里，是因为 Magpie 的 pathsStamp 热重载
  巡检会跳过点开头目录（yetone/magpie#7198），避免 TTL 写盘触发宿主
  重启循环；`.generated/` 已在仓库 `.gitignore` 里，也不进 package.json
  的 `files` 打包清单。`.generated/` 下的生成物只有 `models.js`、只读回执
  `receipt-swarm.js` 与更新说明快照 `update.js`（旧 `pairs.js`/`control.js` 随控制
  服务一并删除）。
- **清单没生成时**：面板重试（带 cache-bust），仍失败就退化成两个
  可编辑文本框（提示填 `provider/model`），不会留死下拉；坏字段给**行内可见
  错误**，修正前保存被拒。0.30.1 起 `typer` 支持 Enter/Space/F2 打开、Enter
  提交、Escape 放弃输入、blur 提交（「保存」节点常驻，不被重绘换掉）。
- **停用/删除的边界**：停用或删除的模式不再注册（健康态下注册表恰好等于
  已启用模式）；已停用模式的 id 得到「…模式已停用…请在 Swarm 面板启用后
  再试。」的 400，未配置模式得到「…模式还没有配置…」并指向断代，旧自定义
  id 得到未知 id 文案——绝不静默回落到其它模式。
- **0.30.1 前端优化**：provider 握手失败或外来 provider 时只留两行说明，台账、
  使用说明与回执隐藏、台账控件不可用；状态/提示移到台账下方（使用说明之前），状态格
  恒带「状态」小标；空态与无模型清单给出可点击提示；分区标题为 `role=heading`、band
  加 `scope=row`、section 补 `aria-label`；改过的 chip 标签随改动并带 dirty 圆点、
  待新建态隐藏「新建组合」，冲突重载后按派生 id 恢复选中，删除后保留「调用 id 已
  删除」备注；空态锁定格点击给提示，`undo` 重置 cleared/clearArm/conflict/status，
  `sameValue` 键序无关。
- **0.33.0 前端优化**：空模型清单与「还没生成」分开提示并保留重试，`usesTyper`
  按 `NO_CAT || CAT.length === 0` 退化为手填，重试只在拿到非空清单后恢复下拉；
  冲突重载重新读取目录并重建模型 option；状态格原因前置（待确认删除 / 存量坏行
  「这个组合有问题」/ 未保存新组合），状态选项在保存后按 `off` 标志重建；删除
  被拒按是否存量坏行区分文案；保存时清掉待确认删除（落盘行不带 `clearArm`）；
  重复 id 删除提示按 `servedIds(next)` 区分「由另一个组合接着提供 / 仍由另一个组合
  提供」，停用先保存行被删后后段启用行提示「新的调用 id」；写前 `admits(written)` 兜底。
- **0.34.0 前端优化**：重复派生 id 定位只把同内容行计入 `rank`，新鲜快照无同内容
  孪生行即拒写；`slotVerdict` / `shadowAt` / `dupOrdinal` / `slotClash` 统一状态格
  与 chip 的重复提示（停用优先，chip 标「· 重名」）；派生 id 变更时备注点名新旧 id
  （id 变了 / 新的调用 id / 已停用 / 已删除），`mergeNote` 丢弃旧备注；`BY` / `catOpt` / `byProv`
  改用 `Object.create(null)`，`toString` / `constructor` 等原型键名不再撞
  `Object.prototype`；`apply` 写成功后的收尾包在 `try/catch` 里，失败提示「已保存，
  但面板没刷新成功，请重新打开这一页。」并清掉残留冲突与「保存中…」；冲突 banner 优先于
  无模型清单提示，重载加载帧隐藏旧草稿并显示 `swarm/…` 占位；`focusLost` 统一
  `paint` / `apply` / `undo` / `confirmClear` / `cancelClear` 的焦点回落，新建组合
  聚焦待新建 chip。
- **与 DSH 的差异**：我们**没有独立的上下文压缩模型**——压缩由客户端按
  模型条目声明的上下文上限驱动，所以面板里没有那一栏，只有一行静态说明；模型也
  不声明 Magpie 的 `compaction` / `seals` 能力。

## 更新说明机制（0.50.0）

面板运行在 Magpie 的沙箱里（`connect-src 'none'`），自己不能访问 GitHub；但它能加载
插件目录里的脚本。宿主侧 `gateway/plugin/updates.mjs` 因此在插件加载时（宿主启动、
保存设置后重载）读一次、运行中每 6 小时再读一次（失败 1 小时后重试；间隔只在进程内
记时、不落盘），做**只读 GET GitHub Releases 公开元数据**，把快照写到
`.generated/update.js`，面板启动时尽力加载
并渲染顶部折叠的「更新说明」条。这是插件除本机回环 Magpie 网关外唯一的对外网络；
GitHub 安装的插件默认不自动更新，Magpie 社区插件列表的「What's new」（`changes.json`）
也不覆盖它，所以由插件自己补上等价提示。

**导出常量**（`updates.mjs`）：

- `UPDATE_GLOBAL`（`"MAGPIE_SWARM_UPDATE"`）、`UPDATE_FILENAME`（`"update.js"`）、
  `RELEASES_API_URL`（`https://api.github.com/repos/lwj19959632901-alt/magpie-swarm/releases?per_page=20`）、
  `RELEASES_PAGE_URL`（GitHub Releases 页面）；
- `UPDATE_TTL_MS` 6 小时（成功后的复查间隔）、`UPDATE_RETRY_MS` 1 小时（失败后的重试
  间隔）、`UPDATE_REQUEST_TIMEOUT_MS` 8 秒、`UPDATE_MAX_BYTES` 512 KiB、
  `UPDATE_MAX_RELEASES` 10（快照最多带几个新版本）、`UPDATE_NOTES_MAX_CHARS` 4000
  （每版 notes 上限，超出加省略号）、`UPDATE_INITIAL_DELAY_MS` 1500（宿主启动后延迟
  首次检查，让 `config()` 先返回）。

**文件与渲染**：

- `defaultUpdateFile()` 返回 `import.meta.url` 旁的 `.generated/update.js`（与
  `models.mjs` 相同的目录规则：点开头目录被 Magpie pathsStamp 跳过、已 gitignore、
  不进 `files` 打包清单）。
- `parseVersion` / `compareVersions`：只认 `X.Y.Z`（容忍单个前导 `v`），预发布/构建
  元数据/其它形状返回 `null`；比较返回 `-1/0/1`。
- `plainNotes(markdown)`：CRLF/CR 归一为 LF，去掉标题标记、`**` 与反引号，3 个以上
  连续空行压成一个空行，trim 后按 `UPDATE_NOTES_MAX_CHARS` 截断加 `…`。
- `selectUpdateInfo(payload, currentVersion, nowMs)`：payload 不是数组则抛错（调用方
  按失败处理，绝不写假的「已是最新」）；跳过 draft、prerelease、非法或非更新的 tag；
  新版本按版本号降序、按版本去重（先到先得）、最多 10 个；`html_url`/`url` 只保留
  `https://github.com/` 链接，否则回退 `RELEASES_PAGE_URL`；返回
  `{ current, latest, upToDate, releases, checkedAt }`。
- `renderUpdateJs(data)`：`window.MAGPIE_SWARM_UPDATE = <json>;\n`，JSON 里的 `<` `>`
  `&` 与 U+2028/U+2029 转义成 `\uXXXX`（避免 `</script>` 逃逸与行分隔符问题）。
- `writeUpdateFile(file, data, fsImpl)`：内容与现有文件相同直接返回 `false`；否则
  `mkdir -p` 后写同目录临时文件再 `rename` 原子覆盖，失败清理临时文件并抛出；返回
  `true`。`fsImpl` 可注入（测试用）。

**请求门禁**：

- `assertSafeUpdateUrl(url)`：仅 `https:`；拒绝 userinfo（username/password）与
  fragment；hostname 必须精确 `api.github.com`（大小写不敏感）；pathname 必须精确
  `/repos/lwj19959632901-alt/magpie-swarm/releases`；query 只允许空或
  `?per_page=20`；另以 `isPrivateOrReservedHostname` 拒绝 localhost / 环回 / 私有 /
  link-local / CGNAT / 组播 / 保留地址（含 IPv6、IPv4-mapped 与整数/十六进制写法）。
- `fetchReleasesJson({ url, userAgent, timeoutMs, maxBytes, requestImpl, signal })`：
  默认传输用 `node:https`（不用被 Magpie 补丁过的全局 `fetch`）；请求头只有
  `Accept: application/vnd.github+json`、`User-Agent: magpie-swarm/<版本>`、
  `X-GitHub-Api-Version: 2022-11-28`——无凭据、无本机数据；只接受 HTTP 200，不跟随
  3xx；响应超过 `maxBytes` 或 8 秒超时即中止；`requestImpl` 可注入（测试用假响应），
  外层 `signal` 一并传播。

**检查器与宿主接线**：

- `createUpdateChecker({ log, fetchImpl, file, currentVersion, now, ttlMs, retryMs,
  scheduleImpl, clearImpl, initialDelayMs, requestTimeoutMs, maxBytes, fsImpl })`：
  - `touch()` 同步写基线 `{ current, latest: null, upToDate: false, releases: [],
    checkedAt: null }`（文件缺失或 `current` 变化才重写），到期后延迟
    `initialDelayMs` 调度一次检查；`check()` 单飞，成功写数据并按 `ttlMs` 再查，
    失败只记一行日志（`update check failed: ...`）、保留旧快照并按 `retryMs` 重试，
    永不抛出；`read()` 返回最近快照；`close()` 清 timer、中止在途请求、幂等，close
    后不再写文件。所有 timer 都 `unref()`。
- `index.mjs` 接线：`config()` 里调 `touchUpdates()`（`input.updateCheck === false`
  禁用）；构造时注入 `updateCheckFetch`、`updateFile`、`now`；返回对象暴露 `updates`；
  `dispose()` 调 `updates.close()`。`currentVersion` 取根 `package.json` 的 `version`。

## 数据目录

0.27.0 起数据目录是 `~/.magpie-swarm/`（旧 `~/.magpie-fusion/` 硬改名、不迁移、
不再读取，旧目录原样保留）。0.23 起该目录**不再保存配置**：组合表只存在 Magpie
的 Swarm 插件选项里（宿主自己的 plugins.json），旧 `pairs.json` 与
`.legacy-*.bak` 备份不再读取、也不再产生。该目录只剩引擎的运行时数据：

- `gateway-swarm.db`（SQLite 任务状态、事件溯源记录与 Swarm board；本地
  `gateway_usage`/`gateway_worker_calls`/`gateway_receipts` 统计表 0.36.0 起默认写入
  （0.20.1-0.35.x 默认不写入、读模型返回空/全零；仅本机排障、不联网），历史行保留；
  可用 `SWARM_MAGPIE_DATA_DIR` 覆盖目录）。
  spawn/报告/验收/收尾会写 `work-order/prepared`、`report/submitted`、
  `verification/completed`、`work-order/reworked`、`review/completed` 与
  `task/completed` 事件，面板回执的 checks/review/reworkRounds 从任务状态读出；
  任务级 `reworkRounds` = spawn 返工批次数 + verifier fix 批次数，状态投影只反映
  当前/最近一个 work order，历史以事件表为准。
- `gateway-samples/`（保留位，插件不写样本）

除此之外插件不读写任何其他数据目录（插件目录 `.generated/` 下的 `models.js`、
只读回执 `receipt-swarm.js` 与更新说明快照 `update.js` 是面板资源，不属于用户
数据目录）。Swarm 沿用原有 SQLite schema、未新增迁移版本（数据库文件随 0.27.0
改名新建，旧库不读取）。

## 状态在哪看

Swarm 插件挂在 Magpie 宿主里，没有独立状态页：任务/工单/事件、Swarm 看板消息与
verdict 在数据库 `~/.magpie-swarm/gateway-swarm.db`，运行日志写入 Magpie 自己的
日志，前缀 `[swarm]`（gateway/plugin/index.mjs:205 宿主日志挂钩统一加的前缀；
`[swarm-plugin]` 仅宿主无 log 挂钩时的 console 回落前缀）。面板台账下方有一行只读的
「最近一次」运行回执条，来自插件目录 `.generated/receipt-swarm.js` 的元数据快照
（无快照则隐藏；只含 phase、验证状态、检查通过/失败计数、审查结论、返工轮数与
updatedAt，0.49.0 起另带组合名 combo 与验证失败原因 failureReason，不含
goal/summary/sessionKey/报告正文）。0.23 起
控制服务已删除，不再有 `GET /state` 端点（Swarm 状态看数据库与日志：
workers/verifier/board、验证状态与返工轮数；分角色 usage
见本地统计表（0.36.0 起默认写入；0.20.1-0.35.x 默认关闭时为全零/空））。旧的 3426
`/admin` 页面属于已弃用的独立网关，插件里不存在。

信号地图：lead 层看 `lead_error` / `lead_failover` / `lead_degraded` 回执与
`swarm coordinator LLM error`、截断日志；worker 层看
`swarm worker <name>: <state> (<reason>)` 日志行（failWorker 统一出口，激活期
dependency_failed/path_overlap 的 blocked 亦走此形）、`swarm_worker_failed` /
`swarm_worker_blocked` 回执与看板 worker_failed / blocked 帖；verifier 层看
`swarm verifier error` / `ended without submitting a batch report` /
`reached the step limit` / `batch interrupted` / `report invalid` 日志行、
`swarm_verdict` 回执与看板 verdict 帖；store 层看 schema_version 不一致与保留清理
失败警告（有宿主挂钩时经 `[swarm]` 日志输出，无挂钩时 console.warn 回落）及
`swarm session evicted` 回收日志。

## 已知限制

- **共享宿主爆炸半径**：插件异常是单请求级的，但 Magpie 宿主 OOM/崩溃会
  连坐全部 Magpie 插件模型，Swarm 的内存态（挂起的 Worker）随之丢失。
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
- **长轮次首字节**：HTTP 响应/SSE 提交推迟到首个真实输出或终态错误，首个输出前不返回 200（等待期间由 Magpie 的 held-stream 保活向客户端发注释）。提交后的 SSE 仍先发 `event: ping`，随后由引擎维持周期 ping。Swarm 的 Coordinator/Worker/verifier 路径先缓冲，再由 `writeAssistantStream` 合成标准 SSE 事件（不做 token 级实时透传）。
- **会话键**：按优先级取——请求头 `x-magpie-session` → `x-swarm-session` →
  `x-session-id` → `x-client-session`，其次 metadata 四键 `session_id` /
  `sessionId` / `user_id` / `userId`，再其次 OpenAI 方言的 `user` 字段，最后按
  「system + 首条 user 文本」做 digest（首条 user 无文本时掺入块结构摘要防碰撞）。
  其中只有 `x-magpie-session` 会透传到内部 Lead/Worker/verifier 回连调用，供
  Magpie 路由追踪与会话亲和使用。宿主不保留 metadata 时，两个 system 与首条
  user 文本都相同的并发会话会撞同一个键——这是文档化的降级条件。
- **并发与负载**：`magpie.maxConcurrency = 2`，按 2 个并发会话保守设置。每个
  模式模型请求进入/释放时以 `input.magpie.load("swarm", {<模式 id>: 百分比})`
  上报并发占用（2 个在途为 100%，空闲 0%），供 Magpie「Busy models last」路由
  读取；无该钩子或上报异常时静默降级，不影响响应。
- **客户端方言**：Anthropic 是默认且恒等方言（字节不变；0.48.0 起三种方言归一后都
  再过一道 `applyMagpieEffort`，只在给出已知档位时改写 thinking / `output_config`，见
  「推理档位（variants 与 X-Magpie-Effort）」）。0.20 起模型声明
  `also: ["@ai-sdk/openai"]`，支持 `also` 的 Magpie（0.1.6912+/0.1.6923 实测）把
  `/v1/responses` 原样 relay 到插件原生 Responses 编解码；未声明 `also` 的旧插件/
  旧宿主或 `/v1/chat/completions` 仍由网关翻译或走 `client-codec` 防御层。
  方言识别优先级：显式标记（`x-swarm-client` / `x-swarm-dialect` 头或 body 的
  `dialect` / `format` 字段带方言词）> 形状标记（Responses 先于 OpenAI Chat）>
  端点路径（`/responses`、`/chat/completions`）> 默认 Anthropic。无标记陷阱：
  不带任何标记的 OpenAI 客户端（纯文本、无工具）必须自识别（`x-swarm-client: openai`、
  `x-swarm-dialect: openai` 或 body 字段 `dialect`/`format` = `openai`），否则按
  Anthropic 服务。is_error 约定：OpenAI 方言 role:`tool` 的字符串内容以 `[error]` /
  `[cancelled]` 前缀标记；会话钉扎通道见上一条「会话键」。
- **原生 Responses 的边界**：流式失败时 `response.failed.response.output` 固定为
  空数组（规范允许）；多个文本块合并进同一 message item 的多个 `output_text`
  content part；不声明 `compaction` / `seals`（Swarm 不实现），宿主不会为
  `swarm/*` 模型提供该能力。调用工具时工具仍由客户端执行，插件只转发
  `function_call`/`function_call_output` 并保留 `call_id`。
- **仅插件工作流模式**：旧网关的 echo / lead 模式不再提供（那是 Magpie 自身
  能力与测试开关），3426 独立网关在迁移验收后退役。Swarm 复用客户端
  原生工具面，插件不创建 worktree、不启动子进程、不执行本地命令（Swarm verifier
  只能通过客户端 shell 工具执行冻结 checks，客户端拒绝/超时/
  审批都如实记 `error` / `skipped`，不绕过、不编造）。
- **Swarm 的并发是 LLM 波次并发，不是并发写工具**：多个 worker 的读写仍由客户端
  在同一回合逐个执行；path gate 只检查工具输入里的写路径（`extractWritePaths`），
  无法阻止 shell 命令内部改写范围外文件，也无法静态检查 diff 型补丁
  （`apply_patch`/`patch`）；这些调用只留 `out_of_scope_shell_warning` /
  `unguarded_write_warning` 警告回执与日志，边界仍依赖客户端原生权限与工单约束。
- **Swarm 批次 verifier 需客户端 shell 工具**：无 shell 工具时 worker 标
  `unverified(no_shell_tool)`，不会假装验收通过；verifier 必须先通过客户端 shell
  实际调用工具后才允许调用 `swarm_submit_verification`（零工具调用提交会被拒绝）。
- **Swarm 看门狗未实现**：插件按请求-响应协议推进，挂起等待客户端工具结果期间
  没有后台计时器，因此不做主动「进度停滞」注入；长时间无进展依赖上游/客户端
  超时或用户中断。看板 `@name`/`@all` 未读提及会在对应 worker 下一步前注入
  （@名大小写不敏感；一条注入至多展示最近 20 条，洪泛时如实标注未展示的
  较早条数并指向 `swarm_read` 翻页）。
- **Swarm 不向工人转发图片**：Fusion 的 Lead→Worker 图片暂存/转发车道随
  `coordinator.mjs` 一并删除（见「输入模态与图片」）。Swarm 的客户端图片块留在
  Coordinator 路径，工人经 `swarm_spawn` 只收文字简报；Coordinator 工具返回的
  `tool_result` 里若带图片，仍走原有续轮路径（`buildToolResultBlocks` →
  `toolResultText` 拍平成文本）。0.26.1 起声明只反映 Coordinator 自身模态
  （纯文本 Coordinator ⇒ 调用 id 纯文本），旧的 `resolveImageForward`
  已删除——声明与运行时能力一致，没有遗留的不一致。

## 测试（0.51.0）

```bash
# 仓库根：引擎/工作流层
node --test test/*.test.mjs
# 本目录：插件层
node --test test/*.test.mjs
```

2026-12-25 0.52.0 面板视觉整体重设计：字阶、间距、组件、断点统一，功能与文字不变。

2026-12-25 0.51.0 面板说明收起来、文字换成直接的说法、本机用量记录开关改名为
`localUsageStats`、版本记录单独成文本轮改动的测试：

- 插件层 `test/panel.test.mjs`（24 → 28，+4 条）：原 15 条说明用例换成「默认收起、
  点开/收起与 `aria-expanded`、重绘不收回」和「12 条逐字」两条；新增导语位置与
  文字、四格提示（单独一行与读屏名称）、加载骨架与未设置台账也带提示；别家
  provider 时导语隐藏。
- 插件层 `test/panel-combos` / `panel-modes` / `panel-write` / `panel-theme`：逐字
  断言换成新文案；状态下拉值改为「启用 / 停用 / 删除」。
- 面板视觉 `test/visual/run.mjs`（64 → 66，+2 张）：s-help 300 light / 480 dark 打开
  使用说明；新增 HELP 检查（不重叠、不出分区、不被遮挡），IA-SECTIONS 检查导语位置。
- 本机用量记录：`test/gateway-plugin-engine.test.mjs` 与插件层 `test/workflow.test.mjs`
  改用 `localUsageStats`；root 427 不变 / plugin 334 → 338 / visual 64 → 66。

2026-12-25 0.50.0 面板顶部「更新说明」折叠条、说明卡扩到 15 条小白解释、更新检查安全
口径本轮新增测试（网络一律假 fetch、文件一律临时目录，不起真实网关）：

- 插件层 `test/updates.test.mjs`（新增 27 条）：版本比较（`parseVersion` /
  `compareVersions`）；`plainNotes` 去标记/压空行/截断；`selectUpdateInfo` 跳过
  draft/prerelease/非更新 tag、排序去重、链接回退；`renderUpdateJs` 转义；
  `writeUpdateFile` 原子写/内容相同跳过；`assertSafeUpdateUrl` 接受常量 URL 并拒绝
  所有越界形状（http、localhost、环回/私网/保留 IP 与 IPv6、外部域名、仿冒域名、
  userinfo、其它仓库/路径、超页数 query、fragment、非 URL）；`fetchReleasesJson`
  注入 `requestImpl`（头、仅 200、不跟重定向、超时、字节上限、非 JSON）；
  `createUpdateChecker`（基线、单飞、TTL/重试、失败一行日志、close 幂等与中止）；
  `SwarmPlugin` 集成（`config()` 写基线、暴露 `updates`、`updateCheck:false` 关闭）。
- 插件层 `test/panel.test.mjs`（20 → 24，+4 条）：说明 15 条；更新条在无数据/已是最新
  /加载中隐藏；有新版本时折叠、点开展开 notes/日期/更新方法与 GitHub 按钮；GitHub
  按钮同步调 `api.open`（非 github.com 回退、无 `open` 时状态行提示）；外来 provider
  隐藏更新条。
- 面板视觉 `test/visual/run.mjs`（61 → 64，+3 张）：s-update 480 light/dark +
  300 expanded（UPDATE-BAR 检查）。
- 既有调用 `config()` 的 lead-failover / models / workflow 测试补 `updateCheck:false`，
  不写真实 `.generated/update.js`；root 427 不变 / plugin 303 → 334（+31）/
  visual 61 → 64（+3）。

2026-12-25 0.49.0 验证失败回执真实原因与组合名、worker_failures reason 32 值机读
词表、swarm_pairs_all_invalid（组合行全部无效与未配置区分）、image 块透传注释钉点
本轮新增测试（网络一律假 fetch、文件一律临时目录，不起真实网关）：

- 引擎层 `test/gateway-swarm.test.mjs`（115 → 120，+5 条）：`SWARM_WORKER_REASONS`
  导出词表钉死（冻结 32 值，每个终态 worker reason 都在表内）；`failWorker` 把词表外
  抛出码归一为 `worker_error`（`worker_failures` 不出现临时词，细节留在
  `worker.error`）；自报 blocked 的 reason 保持固定 `"blocked"`；验证失败把真实原因
  （批次结论 + 失败检查标识）写进 `state.verificationReport.reason`；验证器批次失败把
  机器原因码写进同一字段（非占位符）。
- 插件层 `test/mode-contract.test.mjs`（5 → 7，+2 条）：组合行全部畸形拒绝为
  all-invalid（新 code `swarm_pairs_all_invalid`，与 unconfigured 区分）；部分畸形的
  列表仍服务有效行（既有行为不变）。
- 插件层 `test/pairs.test.mjs`（31 → 32，+1 条）：`loadPairs` 的 `droppedCount`
  计数校验丢掉的行（all-invalid vs 部分畸形）。
- 插件层 `test/receipts.test.mjs`（8 → 10，+2 条）：verified 报告不带
  `failureReason`、failed 报告带真实原因；`comboId` 投影为 `combo`、缺省时省略字段。
- 插件层 `test/panel.test.mjs`（19 → 20，+1 条）：快照带组合 id 时回执条显示组合名、
  `failureReason` 渲染为文本。

root 422 → 427 / plugin 297 → 303 / 面板仅回执条文本变化（新增组合名与失败原因两段）。

2026-12-25 0.48.0 Magpie 0.1.7503 适配（`/v1/models` 分页续翻、variants 跟随 Lead 目录
档位、X-Magpie-Effort 贯穿 worker/verifier/lead 出站、有意不声明 localFolder / risk）
本轮新增测试（网络一律假 fetch、文件一律临时目录，不起真实网关）：

- 插件层 `test/models.test.mjs`（38 → 46，+8 条）：`catalogFromModelsPayload` 的
  `reasoningLevels` 解析（`reasoning_levels` 去空白、保序、去重，缺省读
  `supported_reasoning_levels[].effort`，无档位时省略字段、渲染结果与旧形状字节一致）；
  三页合并（`after_id` 依次为 null / `p/beta` / `q/delta`，每页 `limit=1000`、其它查询
  参数保留、各页共用一个 signal，写出的文件等于合并目录的渲染结果）；单对象、`has_more`
  非 true 与裸数组都恰好一次请求、目录不变；第 20 页仍 `has_more` 时恰好 20 次请求、
  返回 null、新文件不创建、已有文件字节不变；续翻页 `data` 为空或取不到 id 时什么都不写；
  第 2 页前 `close()` 不再发请求、不写文件；Lead 目录档位派生的 variants 依次为
  `{low:{},high:{},max:{}}` 且 `AUTO_MODEL` 不被改写；Lead 无档位时保持 `{max:{}}`、
  不借用 Worker 的档位。
- 引擎层 `test/gateway-client-dialect.test.mjs`（32 → 40，+8 条）：`applyMagpieEffort`
  ——请求头 `high` 打开 thinking 并在新对象上写 `output_config.effort`；无请求头时体内
  `reasoning_effort: max`（openai）与 `reasoning.effort: low`（responses）生效；请求头
  `none` / `off` / `disabled` 关闭 thinking、只去掉 `output_config.effort`；未知词
  `turbo` 原样返回同一对象；带 budget 的 enabled thinking 在无档位来源时不臆造档位；
  请求头 `high` 压过体内 `low` 且保留 `output_config` 其它键；开档时 adaptive 保留、
  disabled 或未知 thinking 改为 `{type:'enabled'}`；外加插件面往返——真实 `llm.mjs`
  `callMessages` 经假 fetch，出站 JSON 带 `thinking.type=enabled` 与
  `output_config: {effort:'high'}`，无档位来源时什么都不加。
- 引擎层 `test/gateway-llm.test.mjs`（54 → 55，+1 条）：出站 JSON 带
  `thinking.type='enabled'` 且 `output_config` 恰为 `{effort:'high'}`；空白或非法
  `outputConfig` 不发 `output_config`。
- 引擎层 `test/gateway-worker-retry.test.mjs`（9 → 10，+1 条）：`createWorkerLoop` 把
  `thinking` 与 `outputConfig` 透传给 `callLlm`。
- **适配基线**：四条契约依 Magpie 0.1.7482 锁定；7482→7513（上游最新 tag，最新 release 为 0.1.7504）逐项对账，/v1/models 分页、X-Magpie-Effort 与 variants、risk 封号声明、localFolder 四面插件契约零变化；真机验收跑在本机 0.1.7503 上。
- **图标润色**：沿用原版黑底中心枢纽 + 六卫星布局与原配色，仅调比例——连线 2.5→3.2（圆角线帽）、不透明度 0.8→0.85、卫星 r4→r5、枢纽 r6→r7.5、环半径 18→19；16px 下亮点占比 4.9%→12.3%、轮辐中点亮度 0.08→0.13+，小尺寸可读性达标。

root 412 → 422 / plugin 289 → 297 / 无面板视觉改动。

2026-12-25 0.47.0 面板交互收尾（目录重试在途反馈与双击防护、保存中备注收起、
保存中组合切换点击反馈、引擎初始化失败 400 文案补 [swarm] 指引）本轮新增测试：

- 插件层 `test/panel-modes.test.mjs`（+1 条）：目录重试在途——点击「重试」后
  按钮同步消失、改显「正在重试读取模型清单…」，双击（含强制派发到已分离节点）
  不起并行加载梯；失败复位回原 banner 与按钮，成功则清单落地、banner 隐藏。
- 插件层 `test/panel-write.test.mjs`（+1 条）：保存进行中「待应用」备注收起
  （列头显示「应用中…」期间备注为空，不再指引点一个此刻不可用的动作），保存
  落地后「已保存」备注出现。
- 插件层 `test/panel-combos.test.mjs`（+1 条）：保存中点组合 chip 与「＋ 新建
  组合」各在状态行给出「正在保存，请稍候再切换组合。」/「正在保存，请稍候再
  新建组合。」反馈，不再静默吞掉；保存落地后回执覆盖提示。

root 412 不变 / plugin 286 → 289 / 无面板视觉改动。

2026-12-25 0.46.0 可观测性与生命周期收尾（finish 同步耗尽不误置暂停、返工简报不抬
boardCursor、OpenAI 方言流式取消传播、熄火会话回到 TTL/LRU、worker/verifier/store
三层静默分支补日志、blocked reason 定值、degraded usage 双通道、kind 定长截断、
看板 seq 高水位）本轮新增/扩展测试：

- 引擎层 `test/gateway-swarm.test.mjs`（105 → 115，+10 条、扩写 3 处既有断言）：
  finish 与步数上限同一步耗尽时关闭任务（无暂停文案、无 `pausedByStepLimit`、无
  `task/paused`，收尾文案带验证状态与 finish 摘要）；返工简报不抬 cursor 越过
  评审窗口（@name 与 @all 帖各恰好投递一次）；无挂起 bridge 条目的中途熄火会话
  被 `sessionTtlMs` 清扫（不被其 queued worker 钉住）；verifier 批次失败
  `report_invalid` / `step_limit` / `interrupted` 各写一行宿生日志（既有
  incomplete 用例扩写补「ended without submitting a batch report」日志断言）；
  自报 blocked 的 worker 在 stateInfo 与 `worker_failures` 中 reason 为固定
  `"blocked"`；degraded 兜底回答的 lead usage 同时计入回合响应与 store
  `usageByRole`；`swarm_post` 的 kind trim 后截到 64 字符定长（content/寻址纪律
  不变）；会话内删帖后新帖不复用 seq、后续提及仍送达。既有 dependency_failed /
  path_overlap 两个 blocked 用例扩写补 failWorker 同形日志断言
  （dependency_failed 另钉看板帖）。
- 引擎层 `test/gateway-client-dialect.test.mjs`（30 → 32，+2 条）：OpenAI 方言
  流式取消传播——空闲上游上的下游 cancel 恰好到达 source 一次且不 reject；EOF 后
  的 cancel 不 reject 也不重复 cancel。
- 引擎层 `test/gateway-store.test.mjs`（17 → 18，+1 条）：schema_version 与保留
  清理警告经 `options.log` 输出，无宿主 log 时才 `console.warn`。
- 引擎层 `test/gateway-swarm-store.test.mjs`（14 → 15，+1 条）：stale-open prune
  删帖后 board seq 不再复用。
- 引擎层 `test/gateway-plugin-engine.test.mjs`（17 → 18，+1 条）：自建 store 的
  schema_version 警告经 engine 透传的 log 输出、不走 `console.warn`。

root 397 → 412 / plugin 286 不变 / 无面板视觉改动。

2026-12-25 0.45.0 健壮性与口径收尾（引擎构造失败关自建 store、覆盖模型 output 预算
活读目录、includeStaleOpen 修剪 opt-in、退役排空/强制关闭日志、注册条目接线与
provider.models() 原地刷新钉点、400 重试头与词表守卫补强、清单 summary 镜像）本轮
新增/扩展测试：

- 引擎层 `test/gateway-store.test.mjs`（+2 条）：`pruneOldTasks` 的
  `includeStaleOpen` opt-in——默认路径只清旧终态、旧 PLANNING 存活；
  `includeStaleOpen: true` 清掉旧 PLANNING（含 `gateway_events` 子行与 session
  映射、`loadState` 为 null），STOPPING / PAUSED / 保留期内的新开放任务全部存活；
  与 `includePaused` 组合清 3 个（终态 + PAUSED + 开放），非 PAUSED 等待相位仍不
  资格。
- 插件层 `test/io-lifecycle.test.mjs`（+4 条）：引擎构造失败关自建 store
  （swarmFactory 抛错后 dbFile 无 force 可删除；注入 `options.store` 时
  `store.close` 计数为 0）；退役排空日志（开着响应体翻转 live.pairs 触发退役，
  退役行恰好 1 条且含组合 id，排空后 dispose 无强制关闭行）；`disposeDrainMs: 30`
  + 永不就绪响应体，超时强制关闭行恰好 1 条（30ms / 1 个引擎字样）。
- 插件层 `test/workflow.test.mjs`（+1 条）：`createEngine` 入参钉点——
  `resolveOutputLimit` 为函数、读到目录值 4000、未知 id 得 null；`writeModelsFile`
  改写目录后同一 resolver 得 64000 且引擎未重建（captured 恒 1）。
- 插件层 `test/models.test.mjs`（+3 条）：注册条目接线——目录快照里 Lead 的
  context/output/maxContext/input 逐项进入注册条目的 limit/maxContext/modalities；
  无快照回落 {200000, 8192}、无 maxContext 键、modalities.input 为 [text]；
  `provider.models()` 原地刷新——返回值与传入对象同一引用、幽灵 id 被 delete、
  启用组合翻转后 Object.keys 恰为新组合。
- 插件层 `test/mode-contract.test.mjs`（条数不变）：prompt-error 与非 prompt 两个
  400 用例补 `x-should-retry: "false"` 与无 `retry-after` 头部断言；词表守卫
  variants 新增 5 类实际 body——setup 固定文案、loadPrompts 失败的 basename 文案、
  body 不可读 / 非 JSON / 非对象（后三类各覆盖 anthropic/openai/responses 三方言、
  抓取时断言 status 400）；抽取 makeSetupFailPlugin 共享夹具，MISSING_PROMPTS_DIR
  提升模块级。
- 引擎层 `test/gateway-plugin-skeleton.test.mjs`（条数不变）：清单用例补 summary
  镜像断言——两份 package.json 的 magpie.summary deepEqual、en/zh 非空字符串、
  root 侧 magpie.name 钉「Swarm」；镜像规则成文进注释。

root 395 → 397 / plugin 278 → 286 / 无面板视觉改动。

2026-12-24 0.44.0 插件可观测性补盲与文档口径收尾（快照命中下 Lead 裸名/路由组引用查无
条目打一行日志、路由组成员盲点警告、裸模型 id 枚举、面板侧裸名可达路径）本轮新增/扩展
测试：

- 插件层 `test/models.test.mjs`（+1 条）：目录快照命中时 Lead 引用 miss 的日志面——裸名
  （`team-pol`）与路由组引用（`group/nope`）查无条目各打一行 log（引用原文照录），全限定
  `provider/model` miss（`p/absent`）与命中（`team-pool`）保持静默；miss 仍声明默认
  200000/8192，命中仍声明目录窗口。
- 插件层 `test/pairs.test.mjs`（既有 catalogEntryFor 用例 +4 断言）：非 ASCII 组名的 slug
  残骸参与裸名匹配的现行语义——`模型A` 组的 ASCII 残骸 `a` 经 tier4 nameSlug 命中、精确
  显示名 `模型A` 经 tier3 命中、slug 蒸发为空的 `模型B` 各层均 miss、同残骸双组（`模型A` 与
  `甲A`）查 `a` 歧义不猜。

root 395 不变 / plugin 277 → 278 / 无面板视觉改动。

2026-12-24 0.43.0 后端优化（看板发帖寻址三处静默改为显式回报、worker 路由死面删除、
看板提及洪泛标注未展示条数、裸模型引用剥后缀后再过自环哨兵、verifierModel 解析守住
同步契约、两处陈旧注释修正）本轮新增测试：

- 引擎层 `test/gateway-swarm.test.mjs`（+7 条）：`selfRouteProblem` 对裸 magpie 引用先按
  Magpie 顺序剥 `[1m]` 与 `:<effort>` 后缀再比对自环域（`swarm:high` / `swarm[1m]` /
  `weave:max[1m]` / `Fusion:off` 拒绝，真实模型引用放行，比较保持大小写不敏感）；发帖
  @名大小写归一（`@W1` 归一为 `@w1` 落库并投递到该 worker 的下一步注入，回执回显
  `recipients`，不带 `unknownRecipients` / `droppedRecipients` 键）；显式空 `to`
  （`""` 与 `[]` 两形）拒绝为 `swarm_post_invalid`（消息点名「省略 to 才是默认
  @all」），被拒帖不落库；未知收件人回报（@all/@coordinator/会话内工人名为已知地址，
  `@ghost` 进 `unknownRecipients`，帖子仍按原址落库）；去重后超 MAX_RECIPIENTS（32）
  截断并回报 `droppedRecipients`（40 → 32，dropped=8）；未读提及洪泛注入封顶最近 20 条
  并追加「另有 5 条较早提及因上限未展示，可用 swarm_read 翻页」（25 条中最早 5 条不
  注入）；`workflowOptions.verifierModel` 解析点拒绝 thenable（`swarm_route_invalid`，
  消息含「同步」与模型引用）。

root 388 → 395 / plugin 277 不变 / 无面板视觉改动。

2026-12-24 0.42.0 全栈优化（三份 README 补全调用者参考登记、swarm_read_state 工具面契约
收尾、面板规格对拍补 default 与 enum 值域且 commit 按 kind 分派、shell 告警回执命令提取
对齐 verifier 三键规则、paintValue 漏登记键可行动报错、两处不实注释登记修正）本轮
新增/扩展测试：

- 引擎层 `test/gateway-swarm.test.mjs`（+1 条）：implement worker 的 cmd 键 shell 调用按
  verifier 同一三键规则（command / cmd / input）提取命令进 `out_of_scope_shell_warning`
  回执，payload 四键（name / tool / command / allowedPaths）精确对拍。
- 引擎层 `test/gateway-verification-primitives.test.mjs`（既有用例 +2 断言）：prompt loader
  契约断言 swarm-coordinator.md 与 swarm-worker.md 点名 `swarm_read_state`。
- 插件层 `test/panel-parity.test.mjs`（+1 条，既有 1 条扩展）：paintValue 对漏登记选项键抛
  可行动报错（非裸 TypeError，消息指回触点清单）；规格对拍扩展——int 行 `default` 对拍
  引擎 fallback（`normalizeSwarmOptions({})`），enum 行 `values` 对拍
  WORKFLOW_OPTION_SPECS 值域。

root 387 → 388 / plugin 276 → 277 / 无面板视觉改动。

2026-12-24 0.41.0 全栈优化（三份 README 补全调用者参考、可编辑 workflowOption 规格驱动
round-trip 测试与两处键集枚举拷贝消除、verifier 批次失败补主机日志与错误码透传、
verifier prompt 工具面穷举补 swarm_read_state）本轮新增/扩展测试：

- 引擎层 `test/gateway-swarm.test.mjs`（既有用例扩展，无新增条数）：verifier LLM 失败用例的
  拒绝错误改为携带 `code`，新增断言——`swarm_wait` 摘要 `verification.code`、`stateInfo`、
  `swarm_verdict` 回执 `payload.code` 与 verdict 看板帖含 `code: <code>` 行四处可按 code
  对拍；并断言主机日志出现 `swarm verifier error: <消息>[task 短码]`。
- 引擎层 `test/gateway-verification-primitives.test.mjs`（既有用例 +1 断言）：prompt loader
  契约断言 swarm-verifier.md 点名 `swarm_read_state`。
- 插件层 `test/panel-write.test.mjs`（+1 条）：规格驱动 round-trip——由 panel.js 自身
  OPT/MODES 字面量驱动，逐可编辑槽位改值并断言只重写对应键、袋内其余键原样保留
  （int 槽取区间上限、model 槽取既非 lead 也非 worker 的目录模型，未知 kind 直接失败
  并提示补课）。
- 插件层 `test/panel-parity.test.mjs`（无新增条数）：`liftVarLiteral` 移入 fake-dom.mjs
  供 parity 与 write 两个套件共享（本地拷贝删除）；OPT.swarm 可编辑键集断言消息不再
  硬写个数。

root 387 不变 / plugin 275 → 276 / 视觉无面板视觉改动（61/61 由统一门禁复跑确认）。

2026-12-24 0.40.0 全栈优化（验收器 passed 须绑定冻结命令逐字执行证据、面板选项规格对拍、
worker_failures 方言不对称钉契约、retryAfterMs 逐项断言、README 遥测口径改写、UPSTREAM
断代注记）本轮新增/扩展测试：

- 引擎层 `test/gateway-swarm.test.mjs`（+1 条）：passed check 的冻结命令未逐字执行 →
  is_error 软拒绝（点名 check id 与命令原文），补跑后通过且 outcome=verified；既有 verifier
  pass 用例适配为先跑 npm test 再跑 npm run lint（t3/t4 断言迁移、用量计数同步）；Retry-After
  聚合约两处分组新增 details.failures[] 逐项 retryAfterMs 断言。
- 引擎层 `test/gateway-client-dialect.test.mjs`（+1 条）：openai 聚合 JSON 与流式块均不含
  worker_failures（先正向断言 anthropic 面携带）。
- 引擎层 `test/gateway-responses-codec.test.mjs`（+1 条）：responses 聚合体与事件流均不含
  worker_failures。
- 插件层 `gateway/plugin/test/panel-parity.test.mjs`（+1 条）：OPT 字面量提取并与
  WORKFLOW_OPTION_SPECS.swarm 逐键对拍（kind/min/max 与可编辑键集）。

root 384 → 387 / plugin 274 → 275 / 视觉 61/61 不变。

2026-12-24 0.39.0 面板前端优化（错误与回退文案句末标点补齐与握手失败下一步指引、
触点清单补登五处文案措辞点、撞号状态格提示与备注措辞去重统一、panel.html 四条
死 CSS 规则删除）本轮新增/扩展测试：

- `panel.test.mjs`：握手失败横幅断言同步为「与 Magpie 握手失败：…。请重新打开
  本页。」（句末标点 + 下一步指引）。
- `panel-theme.test.mjs`：两条复制回退断言（无 magpie.copy 选中回退 / 抛错回退）
  同步为补句末「。」的状态行文案。
- `panel-write.test.mjs`：三条撞号断言（shadow 占位在线/停用、dup-displace 拒写）
  同步为「会被静默丢弃，请改模型组合或清空这一行。」统一措辞。

面板六个测试文件合计 146 条不变（断言同步，无新增）；视觉 61/61 不变。

2026-12-24 0.38.0 面板前端优化（组合管理 chip 停用/需修复状态词、新增选项行/状态词
触点清单登记与 ROWS/OPT 派生散点、禁用态复制按钮光标与 hover、banner 纳入 400/600
媒体查询与单元格左缘对齐、fmtCtx 显示精度统一、apply 置灰 title CJK 前多余空格、
README 验收者→验证者措辞、commit 死分支清理、parity 提取前提标注、空清单与坏行夹具
300px 镜头）本轮新增/扩展测试：

- `panel-combos.test.mjs`：未选中 chip 的「· 停用」/「· 需修复」状态词（text/title/
  aria-label 三处同步，「已停用」/「需修复」；选中 chip 不带、状态归其状态格）；reload
  只把另一组合 `workflowOptions` 变坏时 chip 条仍重绘（sig 覆盖状态词），且写冲突横幅
  拒写、重载后选中组合保持。
- `panel-modes.test.mjs`：fmtCtx 单精度专项（1_000_000 与 1_048_576 都显示 `1M`，选项
  列表任何处不再出现 `x.yM` 尾巴）；apply 置灰 title 断言同步为「应用前要先选协调者」
  （CJK 角色名前无空格）。
- 视觉：`empty`（空清单横幅）与 `s-nocatalog`（坏行编辑面）各补 300px 镜头，覆盖
  ≤400px 断点下 banner 与单元格的左缘对齐；镜头 59 → 61。

面板六个测试文件合计 143 → 146 条。

2026-12-24 0.37.0 面板前端优化（长 id 折行防溢出、状态行与说明区间距、加载骨架状态行对齐、
说明卡补调用/验证者/暂停三问、禁用态复制无图标、清空确认与回执文案去重、单组合指引收口、
chip 草稿脏点与已保存标签回落、错误/撞号/长 id 视觉夹具）本轮新增/扩展测试：

- `panel.test.mjs`：loading 与读取失败两态的状态格 cap「状态」+ 占位值、「当前组合」sec-x
  锁定隐藏与解锁恢复、复制按钮 disabled/未配置/失败时无 SVG 且可用时恢复、「说明」列表 8 条
  专项（首条派生规则不动，调用/跟随/验证者/暂停各就其位）；回执两处钉死断言同步为合并文案
  （「自动检查共 N 项全部通过」/「自动检查共 N 项，通过 P 项」）并断言「自动检查」只出现一次。
- `panel-modes.test.mjs`：clearArm 状态格改断言「在下方确认。」，确认行新增仍含完整
  「点『确认清空』才会移除…」断言，取消后短文案消失。
- `panel-combos.test.mjs`：chip 脏点（草稿未应用时选中 chip 带 `dirty`、其余 chip 不带）、草稿
  派生不出 id 时回落已保存派生 id 且不含「未配置」、sec-x 计数三态（2/1/0）。
- `panel-theme.test.mjs`：复制 SVG 正/反断言、`.banner`/`.nt`/`#status` 的 `overflow-wrap:anywhere`、
  `.hint`/`#status` 上下 8px margin、`.chip.dirty .ct::after` 与 `.chip.on.dirty` currentColor 两条
  CSS 规则。
- 视觉：`s-error`（错误横幅，ERROR-BANNER，480×2 + 300×1）、`s-dup`（撞号态，DUP-SCENE，480×2）、
  `s-longid`（64 字母 id 300px，LONGID-SCENE，300×2）；镜头 52 → 59。

面板六个测试文件合计 138 → 143 条。

2026-12-24 0.36.0 后端优化（验收器冻结命令告警、缺省 lead tool_use id 配对、telemetry
默认透传与任务短码、worker 失败与暂停/验收信号透出、Retry-After 聚合与错误摘要、缓存
用量透传、长文本截断与看板字节分页、暂停任务不可恢复提示、防御调度路径统一
failWorker）本轮新增/扩展测试：

- 引擎层 `test/gateway-swarm.test.mjs`（+13 条）：非冻结命令写
  `frozen_command_mismatch` 回执并在下一步验收前注入告警；冻结原文命令无告警无回执；
  缺 / 非字符串 command 归一为 `{_raw}` 走 mismatch；上游缺 tool_use id 铸造
  `toolu_swarml_` 并回补 transcript 使下一回合配对；task 短码在客户端错误与主机日志
  一致、无 taskId 省略；最小正 `retryAfterMs` 重建 `retry-after` 且最后错误自带头
  优先；worker 失败错误拼接 body 摘要与 Retry-After 秒数且收据键集不变；超长
  findings 截断并加标记、返工简报有界；超长 coordinator `reworkFeedback` 截断；
  看板按字节分页可续拉、wait 摘要截断 report 文本；暂停后 abort 再新回合出现不可恢复
  提示且仅一次、可续跑不提示，COMPLETED 任务与新会话不提示；防御路径 `queued` /
  `waiting_tool` 经 `failWorker` 写 `swarm_worker_failed` 回执与 `worker_failed`
  看板帖；既有 incomplete 用例补 `worker_failed` 看板帖断言，4 处 lead 错误精确文案
  断言加入 task 短码。
- 引擎层 `test/gateway-plugin-engine.test.mjs`（+2 条）：内部错误带 `code` 时文案含
  code 与主机日志指引、无 code 时不出现 undefined；`x-swarm-turn=paused` 与
  `x-swarm-verification` 响应头，流式 `message_delta` 带 `worker_failures`、非流式
  JSON 带 `workerFailures`。
- 引擎层 `test/gateway-session-bridge.test.mjs`（+2 条）：`writeAssistantStream`
  有失败时 `message_delta` / 非流式正文带 worker 失败、无失败省略；
  `writeAssistantStream` 与 `createStreamWriter` 仅在有限值时透传 cache 用量字段。
- 引擎层 `test/gateway-client-dialect.test.mjs`（+1 条）：`openAiCompletionBody` /
  `openAiStreamFromAnthropic` 把 `cache_read_input_tokens` 映射为
  `prompt_tokens_details.cached_tokens`。
- 插件层 `test/workflow.test.mjs`（+1 条）：`ensureEngine` 默认传 `telemetry: true`
  且 `engineOptions` 仍可覆盖。

2026-12-24 0.35.0 后端优化（中止与会话隔离、路径门根与盘符相对拒绝、流式整包聚合与
工具入参归一、写工具别名补盲、验收范围扩展与 requirements 校验收紧、客户端标签净化与
错误脱敏、lead tool_use id 冲突、stateCache 上界与保留清理、步数去重计数、SSE 字节与
chunks 收口）本轮新增/扩展测试：

- 引擎层 `test/gateway-plugin-engine.test.mjs`（+2 条）：同会话排队中止（A 正常完成、
  B 499、`abortSession` 0 次、`session.aborted` 为 null）；预中止请求打
  `pausedByStepLimit` 会话（499 且 `pausedByStepLimit` 仍为 true）；既有在途 abort
  用例保持通过。
- 引擎层 `test/gateway-path-gate.test.mjs` / `test/gateway-properties.test.mjs`：
  `normalizePath` 拒绝 `C:foo` / `C:` 并保持相对盘符样段幂等，`isPathAllowed` 拒绝 `/`
  与 `C:/` 根；`test/gateway-swarm.test.mjs`（+10 条）：`swarm_spawn` 拒绝
  `['/']`、`['C:/']`、`['C:']`、`['C:foo']` 且孤立 `['.']` 可接受，畸形
  `requirements` 拒绝，`verifierMode:off` 下 implement/text/explore 均落
  `unverified` 且 finish 报 `unverified`，text worker 自动验证通过，implement
  verified + text unverified 时 finish 必须 `unverified`，lead 混合 404+500 固定
  文案且不命中本地 ModelUnserved 正则，lead tool_use id 跨会话 pending 冲突与同一
  响应重复 id 均生成 `toolu_swarml_` 并还原上游 id，传输错误重试一次 steps=1、
  返工第二轮 steps=2，`pausedByStepLimit` 会话带 queued worker 超 TTL 被回收且
  queued worker 取消。
- 引擎层 `test/gateway-llm.test.mjs`（+4 条）：`event: message` 整包帧与无 `event`
  行 `data.type=message` 两条流式聚合（`result.text` 与
  `result.message.content[0].text` 均为整包答案）；buffered 与 streamed 的
  content/toolUses/message.content 三处 `{_raw}` 一致归一；非数组
  `message.content` 保留且不误判 degraded。
- 引擎层 `test/gateway-tool-face-alias.test.mjs`（+1 条）：写工具别名与近似名正负例；
  `test/gateway-client-dialect.test.mjs`（+2 条）：`normalizeClientLabel` 净化 /
  截断 / 白名单 / 回退与 CJK 保留，引擎级直传含换行 `clientLabel` 被净化且 prompt
  带免责声明；`test/gateway-store.test.mjs`（+3 条）：`stateCache` 读写上界、命中复用
  与 `forgetState`，默认 256 上界，`createTask` 按 `pruneIntervalMs` 周期清理（超
  1 小时清、10 分钟不清、`env SWARM_RETENTION_DAYS=0` 关闭）。
- 插件层 `test/io-sse-sink.test.mjs`（+1 条及既有断言补充）：`activate()` 后
  `chunks.length===0`；`jsonError` 流 activate 后 `text()` 仍返回正文且按 UTF-8
  字节计数。插件层 `test/mode-contract.test.mjs`（+1 条）：三方言非提示词 setup
  失败固定 400 且不回显宿主路径 / 数据库名 / 原始错误。

2026-12-24 0.34.0 面板前端优化（重复行精确定位与重复提示、原型键安全、冲突优先与重载
加载帧、id 变更备注、最后一个组合列表步骤拒绝、确认行四态、坏行修复与「确认跟随」、
焦点收口）本轮新增/扩展测试：

- 插件层 `test/panel-write.test.mjs`（+12 条及既有用例更新）：同 id 不同内容行在前
  时编辑中间 / 最后重复行都写到所选行；两行重复行都在别处被改时 `matches` 为空拒写；
  只改中间重复行时并发改动保留且编辑写到最后一行；`toString` / `constructor` 裸路由
  组名保存成功且收尾完成、目录 provider 名为 `toString` / `constructor` 可建
  optgroup；`setTimeout` 抛错时清掉残留冲突、状态行提示「已保存，但界面刷新失败，
  请重新加载。」且不停在「应用中…」；被丢弃重复行显示「需修复」与占位提示、改唯一
  模型后草稿在线并报「刚注册」；停用首行仍遮住启用重复行；清空无人提供的停用行报
  「调用 id 保持未注册」；无关编辑不能归一存量 `workflow:42`、改协调者不修复空
  `worker`；undo / 确认清空 / 取消清空后焦点回到列头）；既有用例更新：空工人用例改为
  「确认跟随」修复，位移拒写与清空让位用例补「需修复」状态格断言，最后一个组合清空
  改为在列表步骤即拒绝且不进入确认态。
- 插件层 `test/panel-modes.test.mjs`（+5 条及既有断言更新）：改模型并停用报旧 id
  「已移除」；停用态改模型清掉旧「已停用」must；改重复首行模型只报新 id「刚注册」；
  后续 id 变更替换旧「刚注册」must；冲突优先于无模型清单提示，重载加载帧隐藏旧草稿、
  备注清空、调用 id 显示 `swarm/…`、不显示脏点与已复制，恢复后回到无清单提示；
  既有改模型备注用例改为换派生 id 的 must 点名新旧 id、同 id 编辑仍是 should。
- 插件层 `test/panel-combos.test.mjs`（+2 条）：重复 chip 标「· 重复」且 title /
  aria-label 点名更早行，改草稿后标记清除，停用首行不标而启用重复行仍标，待新建 chip
  撞号也标；「＋ 新建组合」聚焦待新建 chip，草稿改标签重建 strip 后焦点回到新 chip。
- 插件层 `test/panel-parity.test.mjs`（+1 条）：`keptRows` / `servedIds` 与
  `sanitizePairs` + `strictSwarmFilter` + `servedPairs` 的 16 组对拍矩阵（启用 / 停用
  重复、坏行、非字符串 `workflow`、非对象 / 自环 `workflowOptions`、非布尔
  `enabled`、null / 字符串 / 数组行、空白重复）。
- 插件层 `test/panel-theme.test.mjs` 既有复制用例补状态格「需修复」与占位提示断言；
  `test/fake-dom.mjs` 增 `confirmFollowButtonOf`；视觉新增 `s-last`（last-clear
  drive，`LAST-REFUSED`），`s-arm` / `s-cleared` 改两组合夹具，`confirm-clear`
  drive 改校验 `CLEAR-STAGED`。

2026-12-24 0.33.0 面板前端优化（存量坏行可见与显式修复、默认 workflow 省略、清空确认态在应用时清掉、空清单退化与冲突重载刷新、重复 id 位移判定、状态格提示与复制标题、空派生 id、焦点环规则拆分）本轮新增/扩展测试：

- 插件层 `test/panel-write.test.mjs`（+14 条）：存量非布尔 `enabled` / 非字符串
  `workflow` / 畸形 `workflowOptions` / 空 `worker` / 自环显示「需修复」并阻塞
  无关编辑，显式修复后可保存；`workflow` 为 null 或空串、`workflowOptions` 为
  null 仍是合法默认；默认 `workflow` 省略写出的组合通过 `validatePair` 与
  `strictSwarmFilter`；应用时清掉待确认清空；重复派生 id 首条可编辑（改并发工人 /
  停用）、`[A4,A3,B2]` 与 `[坏行,A]` 位移拒写、清空第二 / 第一条重复行、停用重复
  行接管与新鲜快照位移拒写。
- 插件层 `test/panel-theme.test.mjs`（+7 条及既有焦点环断言加强）：复制提示区分
  引擎不会接纳 / 未保存 / 草稿还不能用 / 另一行已停用 / 非 ASCII 派生不出 id，
  另一行提供同一 id 时重复行或坏行静默复制；既有焦点环用例改为断言 `panel.html`
  中 `:has(>.roam:focus-visible)` 与 `.focused` 为独立规则，且任何 `:has(`
  选择器列表不含 `.focused`。
- 插件层 `test/panel-modes.test.mjs`（+5 条及既有断言加强）：未保存组合状态格
  提示；新建组合保存后「清空」可用并出确认按钮；存量坏行提示「这一行引擎不接纳」
  且清空禁用；空模型清单走手填 + 重试恢复下拉且无重试阶梯；冲突重载拿到新目录
  并重建模型 option；非 ASCII 短名报「派生不出调用 id」而非超过 64 字符；既有
  焦点用例断言 `change` 重绘后 `.focused` 仍在、指针 arming 不带 `.focused`。
- 插件层 `test/panel-parity.test.mjs`（+1 条）：非 ASCII 短名两侧均派生空 id；
  `test/panel.test.mjs` 补加载 / 错误态复制按钮 title 断言，`panel-combos` /
  `panel.test` / `panel-write` 既有期望随默认 `workflow` 省略更新；视觉 `P4`
  允许状态词「需修复」。

2026-12-24 0.32.0 后端优化（并行写路径互斥、lead 错误映射、工人失败可见化、事件溯源
与冻结需求持久化、步数上限暂停续跑、工具面/schema 路径键补盲、按角色输出预算、usage
合计）本轮新增/扩展测试：

- 引擎层 `test/gateway-swarm.test.mjs`：返工重叠原子拒绝、同路径双 fix 激活闸
  `path_overlap` 阻塞与回执/看板/投影、lead 404→400 + `x-should-retry:false`、
  429/401/400 类型与头、JSON/非 JSON 摘要与单/多路由文案、worker 429 与
  `maxWorkerSteps:1` 的失败日志/看板/回执与 `error`/`reasonText`、事件 seq 连续与
  reduceAll 重放、fix→reworked→重报→二次验收、`swarm_finish` 收尾事件、暂停续跑与
  五类重置边界/二次暂停、schema 路径键与混合键告警、角色预算优先级（目录窗口/旋钮/
  `config.maxTokens` 上限/`workerModel` 覆盖）、3 请求精确 usage 合计。
- 引擎层 `test/gateway-plugin-engine.test.mjs`：B4 `telemetry:false` 仍写
  `gateway_events`/`gateway_work_orders` 且面板回执 checks/review/reworkRounds 非空
  （`gateway_receipts` 仍为 0）；B8 JSON/SSE 响应 usage 含 worker/verifier token 与
  lead `max_tokens` 原样透传。
- 引擎层 `test/gateway-path-gate.test.mjs` / `test/gateway-tool-face-alias.test.mjs`：
  `isPathLikeKey`/`schemaPathKeys`/`uncoveredPathKeys`/`findAllowedPathsOverlap`、
  `extractWritePaths` 的 `extraKeys`、`write_to_file`/`run_terminal_cmd` 及 MCP 正负例。
- 插件层 `test/workflow.test.mjs` / `test/pairs.test.mjs` / `test/lead-failover.test.mjs`：
  `WORKFLOW_OPTION_SPECS.swarm` 与 `normalizeSwarmOptions` 键集/钳制对拍、
  `resolveModelOutputLimit`/`resolveRoleOutputBudgets`、`engineCacheKey` budgets、
  目录 output 变化触发引擎重建。

2026-12-24 0.31.0 后端优化（工具面别名、路径门补键与 win32 重叠检测、提示词装载错误
脱敏、连续越界计数、上下文预算省略、SSE 泵共用、spawn 输入上限、citations 线性追加）
本轮新增/扩展测试：

- 插件层 `test/mode-contract.test.mjs`：新增 engine setup 失败（提示词不可读）的三方言
  400 用例——status 400、响应体不含假目录/绝对路径/原始 fs 错误文本、无 `details`
  字段、message 含 `swarm-coordinator.md`。
- 引擎层 `test/gateway-properties.test.mjs`：上下文预算属性测试（输入不被改、配对保持、
  字节记账精确、保护/最近窗口逐字保留、占位符显式、低于高水位返回原引用、幂等字节
  稳定）与 `NAMES` 扩充；`test/gateway-tool-face-alias.test.mjs`：正负例别名分类；
  `test/gateway-path-gate.test.mjs`：`PATH_KEYS` 逐字钉住、move/混合键提取与 win32
  分支用例；`test/gateway-swarm.test.mjs`：越界整步拒绝/混合键/Read 不受影响/Bash
  只警告/`apply_patch` 仍警告、连续越界与 verifier-fix 清零、依赖简报逐字断言、
  coordinator 上下文预算、5 类 spawn 超限与 64 累计上限；
  `test/gateway-verification-primitives.test.mjs`：提示词装载脱敏单测与 worker loop
  大结果省略集成用例；`test/gateway-llm.test.mjs`：citations 顺序追加；
  `test/gateway-responses-codec.test.mjs` / `test/gateway-client-dialect.test.mjs`：
  逐字节投递、CRLF 跨 chunk 拆分与线性扫描 tripwire。

2026-12-23 0.30.1 面板前端优化（深色/暗壁纸对比度与 P5 真实宿主卡面、provider 门禁
前置与外来台账隐藏、反馈位置与冲突文案收敛、准入/清空/重复 id/字符串/429 边界、
焦点环与 :has 降级、屏幕阅读器语义与 IA/band 锚点、草稿标签/重载选择/字号与防呆）
后复跑四门禁全绿：引擎/工作流层 `304/304`、插件层 `212/212`、`git diff --check`
干净；零依赖视觉验收 `50/50`（新增 `s-off` / `s-cleared` 夹具共 4 张，新增
`FOREIGN-ONLY` / `LAST-COMBO` / `TYPER-BAD` / `HOST-GROUND` 断言，P4 命中停用/清空
划线，P7 等待加载骨架并稳定 frame 高度）。

2026-12-23 0.30.0 面板前端重新设计（分区台账视觉重设计 + 写路径加固 + 新增
`test/panel-parity.test.mjs` 10 条对拍与 `test/panel-write.test.mjs` 15 条写路径
门禁 + 429/fmtWhen 修复）后复跑四门禁全绿：引擎/工作流层 `304/304`、插件层
`191/191`、`git diff --check` 干净；零依赖视觉验收 `46/46`（新增 `s-arm` /
`s-conflict` 两个夹具共 4 张，新增 `IA-SECTIONS` / `ARM-VISIBLE` /
`CONFLICT-REFUSED` 断言，P12 扩到 `role=button`）。

2026-12-23 0.29.0 面板补多组合管理条（组合 chip 切换 / ＋ 新建组合 / 清空移除）后复跑四门禁全绿：
引擎/工作流层 `304/304`、插件层 `163/163`（+4 条 panel-combos）、`git diff --check` 干净；
零依赖视觉验收 `42/42`（+ s-multi 浅/深两张多组合截图）。

2026-12-23 0.28.0 调用 id 改为模型组合派生 + 多组合并存后复跑四门禁全绿：
引擎/工作流层 `304/304`、插件层 `159/159`、`git diff --check` 干净；零依赖视觉验收
`40/40` 截图干净（调用 id 格改显派生 id，未配置时显示 `swarm/…`）。

2026-12-23 0.27.1 六项修复/收紧（spawn checks 前置校验、verifier pass 不变量、
finish requirements 聚合拒绝、read_state 载荷补全与描述如实、lead 退化 failover、
截断摘要措辞）后复跑四门禁全绿：引擎/工作流层 `304/304`（较 0.27.0 新增 5 条用例）、
插件层 `159/159`、`git diff --check` 干净；零依赖视觉验收
（`node test/visual/run.mjs`，headless Edge 经 CDP 对 stub Magpie 窗口）`40/40`
截图干净（面板无改动，复跑确认；单列 Swarm 台账，浅色/深色/亮壁纸/暗壁纸 × 720/480/300 px，
加空配置/加载中/外来供应商/无目录手填/429 保草稿/已保存/失败回执状态；机器检查无横向滚动、
无裁切文字、调用 id 首帧可见可点、状态不靠颜色区分、对比度、加载与就绪几何一致、
主题令牌与透明底、衬线只在模式名、reduced motion、键盘焦点环与目标尺寸、全页恰好
一个原生 `<select>`、worker 跟随显示 〃）。真机冒烟见根 README「测试」一节的
0.26.0 记录与下文「冒烟（M3）」。

## 冒烟（M3）

```bash
# 流式一次纯文本（model 换成已配置且启用的调用 id，如 swarm/kimi-k3+flash）
curl -N http://127.0.0.1:3425/v1/messages \
  -H 'content-type: application/json' \
  -H 'x-magpie-session: smoke-1' \
  -d '{"model":"swarm/kimi-k3+flash","stream":true,"max_tokens":128,"messages":[{"role":"user","content":"你好"}]}'

# 原生 OpenAI Responses（模型声明 also 后）
curl -s http://127.0.0.1:3425/v1/models | grep -A3 'swarm/kimi-k3+flash'
curl -s http://127.0.0.1:3425/v1/responses \
  -H 'content-type: application/json' \
  -d '{"model":"swarm/kimi-k3+flash","stream":false,"input":[{"role":"user","content":[{"type":"input_text","text":"你好"}]}]}'
```

首个输出到达后响应提交，首包为 `event: ping`，随后是
`message_start` → `content_block_*` → `message_delta` → `message_stop`。
首个输出前若上游拒绝，得到的是带真实状态码与重试头的 JSON 错误响应。
`/v1/models` 里该调用 id 的 `native_endpoints` 包含 `/v1/responses` 时，Responses 返回插件原生事件流
（`response.created` → `response.output_item.*` → `response.completed`）与原生顶层
响应 id（`msg_swarm_*`；message item id 形如 `msg_msg_swarm_*`）。多文本块合并为
同一 message item 的多个 `output_text` content part，`output_item.done` 在回合结束
时只发一次。
