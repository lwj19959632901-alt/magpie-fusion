# magpie-fusion

把 Fusion 的 Lead + Worker 引擎作为 **Magpie 供应商插件**发布：每组预设对暴露一个
模型 id（内置 `fusion/auto`），请求进入 Magpie 后插件在本进程里跑完整的 Fusion
编排——强模型 **Lead** 规划、委派与验收，便宜模型 **Worker** 执行——再自己产出
Anthropic Messages 响应。

- 版本：`0.12.0`（**0.12.0：彻底的 Magpie 形状**——删除全部 ZCode 插件时代的
  历史代码（`.zcode-plugin/`、`hostpatch/`、`mcp/`、`hooks/`、`commands/`、
  `skills/`、`workflow/`、`recon/`、`bench/`、`docs/` 与对应测试），`src/` 只留
  引擎实际依赖的 `paths.mjs`/`state.mjs`（去掉全部 `ZCODE_*` 环境变量、
  `~/.zcode-fusion` 回退与旧目录迁移），引擎内残留的 ZCode 字样改为中性客户端表述；
  根 README 重写为纯 Magpie 插件说明。**0.11.5：移除侧边栏 Fusion 独立页面**，
  组合配置只保留供应商编辑页里的 Fusion 面板。）
- 运行时：Node.js ≥ 22.5（使用内置 `node:sqlite`，零第三方依赖）
- 许可证：Apache-2.0

## 安装（Magpie 插件）

仓库根目录的 `package.json` 就是 Magpie 插件包（`main` 指向
`gateway/plugin/index.mjs`，`magpie` 清单声明 Fusion 面板 / 选项）：

```bash
# 1. 装进 Magpie（GitHub 仓库；Bun 把它装进 ~/.config/magpie/plugins）
magpie plugin add github:lwj19959632901-alt/magpie-fusion

# 2. 登录一次（keyless 方法也要一条账号条目，Magpie 才会运行 loader）
magpie plugin login fusion
# 或在 Magpie UI 里点 Fusion -> 使用「本机 Fusion（无需密钥）」登录

# 3. 重启 Magpie 完成首次安装；之后改组合不需要重启
```

也可以在 Magpie 的 **插件 → 发现 → Unofficial, on GitHub** 里找到 Fusion 直接安装
（仓库带 `magpie-plugin` topic）。

安装后 `curl http://127.0.0.1:3425/v1/models | grep fusion` 应出现
`"id":"fusion/auto"`。详细说明与选项见
[gateway/plugin/README.md](gateway/plugin/README.md)。

> **代码布局依赖（必读）**：`gateway/plugin` 目录**不自包含**。`index.mjs` /
> `engine.mjs` / `routes.mjs` 用相对路径复用 `gateway/*.mjs` 与
> `src/paths.mjs|state.mjs`（不复制引擎，避免双份漂移）。根 `package.json` 的
> `files` 已把这些引擎文件列进包，所以从 GitHub / npm 安装后相对 import 仍然
> 有效；`magpie plugin add <本地路径>` 则原地运行。

## 配置（options）

前两个选项都是**全限定 Magpie 模型 id**（`provider/model`）：

| option | 含义 | 默认 |
| --- | --- | --- |
| `leadModel` | Lead 模型，例如 `dumate/kimi-k31` | 空（必填，未配置时请求返回 400） |
| `workerModel` | Worker 模型，例如 `workbuddy/hy4flash` | 空（回落 `leadModel`） |
| `pairs` | 旧版面板保存的组合表（数组）；**非空 = 旧版运行时事实源**，但被 `hot:true` 文件覆盖 | `[]`（= 文件侧生效） |
| `servicePort` | loopback 控制服务端口；只绑定 `127.0.0.1`，冲突时失败关闭 | `39427` |

🔴 **自环拒绝**：`fusion/...` 一律拒绝。出站调用固定走
`http://127.0.0.1:3425`（本机 Magpie 网关），用 `node:http` 直连。

## 仓库布局

```
magpie-fusion/
├── package.json            # Magpie 插件包清单（magpie 字段）
├── src/
│   ├── paths.mjs          # 共享路径/类型化错误（~/.magpie-fusion）
│   └── state.mjs          # node:sqlite 状态层（schema/迁移/任务/事件）
├── gateway/
│   ├── coordinator.mjs    # Fusion 编排核心（Lead 循环/委派/验收）
│   ├── worker.mjs         # Worker 工具循环
│   ├── session-bridge.mjs # 客户端 tool_use/tool_result 续请求协议
│   ├── llm.mjs            # 非流式 anthropic-messages 上游调用
│   ├── store.mjs          # 网关 SQLite 存储
│   ├── client-codec.mjs   # Anthropic/OpenAI 双方言编解码
│   ├── prompts.mjs        # 提示词装载
│   ├── UPSTREAM.md        # 参考来源与归属记录
│   ├── prompts/*.md       # 提示词正本
│   └── plugin/            # Magpie 插件面（index/engine/routes/models/pairs/panel…）
├── scripts/               # 辅助脚本
└── test/                  # 引擎测试（gateway/plugin 还有自己的 test/）
```

## 测试

```bash
node --test test/*.test.mjs                  # 引擎层（134 例）
cd gateway/plugin && node --test test/*.test.mjs   # 插件层（177 例）
```

## 状态

生产路径为 Magpie 插件（本机 `magpie 0.1.6785` 实测：模型列表有 `fusion/auto`、
真实 `/v1/messages` 请求 200、`magpie provider test fusion` ✓、热保存控制服务
`127.0.0.1:39427` ✓）。历史交付细节见各文件头注释与
`gateway/UPSTREAM.md`（归属记录）。
