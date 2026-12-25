# Internet应用开发作业 2：FrontAgent 前端编码智能体与实证 Harness 重构

作业方向：**AI Agent 项目**。`FrontAgent` 是面向真实前端工程仓库的开源 AI 编程智能体（支持 CLI、Node 运行时、MCP 工具链、VS Code 扩展与桌面宿主），通过规划、工具调用、仓库结构感知与执行反馈完成前端开发任务，并正在结合本人 Agent Harness 实证研究结论（[`ceilf6/paper`](https://github.com/ceilf6/paper) 与在线阶段研究看板 [`wangjinghong.com/creation/harness-study`](https://www.wangjinghong.com/creation/harness-study)）推进从固定重型多阶段流水线向极简模块化实证 Harness 的架构重构（见 Issue [`#500`](https://github.com/ceilf6/FrontAgent/issues/500) 与 Draft PR [`#501`](https://github.com/ceilf6/FrontAgent/pull/501)）。

---

## 一、需求分析与实证重构动机

### 1. 前端工程智能体的基础需求

让 AI 在已有前端仓库中可靠工作，需要同时解决四类工程问题：
1. **交付边界与意图识别**：区分“在聊天中直接返回可粘贴代码片段（零工作区副作用）”与“创建/修改项目文件或执行仓库提交”，避免未经授权落盘无关文件或误触发 `git commit / gh pr`（Issues `#490`–`#495`）；
2. **仓库结构上下文与规格约束**：在不把整仓文件硬塞进提示词的前提下定位相关模块（`Filesense`），并按需施加项目技术栈、目录边界与事实占位纪律（`SDD`、`HallucinationGuard` 及 `#489`/`#499` 事实保真约束）；
3. **受控工具调用与多宿主复用**：文件读写、补丁应用、命令执行、网页抓取等操作须经统一受控接口（MCP Server 层）暴露给 CLI、IDE 等宿主；
4. **客观执行反馈与防退化恢复**：代码修改后需结合编译/类型检查与浏览器运行态诊断闭环修复错误，同时防止后置审阅环节越权改坏原本正确的初稿代码。

### 2. 从「重型固定多阶段设计」到「极简实证 Harness 重构」的研究驱动演进

`FrontAgent` 早期（v2）采用了“重型系统提示词 + 固定多阶段规划器 + 强制 SDD 校验 + 独立子智能体循环审阅”的复杂流水线。本人在推进 Agent Harness 实证研究（[`ceilf6/paper`](https://github.com/ceilf6/paper)，在严格隔离判分脚本的前提下跨 `1.7B–32B` 不同参数规模开源模型完成了 **`1,370` 条 20 步连续前端开发实验轨迹**，阶段汇总看板见 [`https://www.wangjinghong.com/creation/harness-study`](https://www.wangjinghong.com/creation/harness-study)）并与社区真实评测反馈（Issues `#488`、`#490`–`#498`）交叉印证后，发现了三条直接决定架构演进方向的实证规律：

1. **单智能体执行 + 确定性编译/无头浏览器运行报错闭环（`H1b`）是算力性价比最高的主干**：仅依靠确定性静态构建校验（`H1a`）与无头浏览器控制台/运行期异常反馈修复（`H1b`），`14B` 规模模型即可在连续 20 步开发通关率（`12.08%`）上跨档反超裸 `32B` 模型（`9.58%`），同时节省约 `32%` 推理算力；`4B` 模型亦能反超裸 `8B` 模型。
2. **无条件套用重型多智能体规划与强制盲审会在较强模型上引发净退化**：原始轨迹诊断定位了三个具体机制病灶——① 严苛的围栏首行文件名解析静默丢弃了 `20%–30%` 合法单文件代码输出；② 规划器不读真实源码盲目拆单且未冻结跨文件公共接口契约（DOM 选择器、模块导出签名、共享状态），导致跨文件断链；③ 看不到原始需求或运行探针的审阅子智能体打回率高达 `74%–92%`，无条件覆写反而改坏了原本正确的代码。
3. **多智能体拆单与审阅属于“规模与场景依赖型开关”，而非固定必跑步骤**：在 `1.7B–8B` 中小规模模型上，收窄上下文的任务拆解能显著压降长上下文重复代码率（如 `8B` 重复行占比从 `49.5%` 降至 `36.2%`、细粒度检查点得分率提升 `+12.02` 个百分点）。因此，拆单与审阅应当被设计为**可独立开关、受跨文件接口契约与客观探针回滚保护的模块化插件**。

基于上述一手实验证据，本项目按“两波段演进”落地改进：
- **第一波（已合入 `develop` 主线，PR `#489`、`#499`）**：在不破坏现有 CLI 兼容性的前提下，新增任务交付与副作用边界契约（`task-delivery-contract.ts`，支持 `0` 步骤纯内联直出并硬性拦截未授权仓库提交）、多语言原样代码片段输出（`answer-generation.ts`）以及工作区证据隔离与泛化事实占位护栏，一次性闭环社区批量评测提出的 `#488`、`#490`–`#498` 共 10 个真实问题；
- **第二波（重构主线 Issue `#500`、Draft PR `#501`）**：归并清理旧架构历史遗留议题，在 `packages/core/src/harness/` 从零搭建零历史包袱的 **`MinimalHarness` 极简实证内核**，将研究结论直接固化为可验证的工程骨架。

---

## 二、方案设计与代码入口

本提交分支同时完整保留 **v2 生产运行主链** 与 **消费 `paper` 实证结论搭建的 v3 `MinimalHarness` 重构内核**，便于对照审阅架构演进：

| 层次 | 代码 / 文档入口 | 核心职责与答辩讲解重点 |
| --- | --- | --- |
| **v3 极简实证内核（重构核心）** | `packages/core/src/harness/minimal-harness.ts`<br>`packages/core/src/harness/types.ts`<br>`packages/core/src/harness/snapshot.ts`<br>`docs/minimal-harness.md` | 消费 [`ceilf6/paper`](https://github.com/ceilf6/paper) 一阶段实证规律从零构建：默认采用单智能体生成 + 有界确定性静态/运行态探针修复主干（`verificationMode: 'none' \| 'static' \| 'runtime'`）；按需开启源码感知拆单并强制校验非空跨文件接口契约 `InterfaceContract`；按需开启单轮需求感知审阅，并通过客观探针裁决与 `enforceDraftRollbackOnRegression` 快照回退杜绝“审阅改坏好代码”；内置角色级模型槽位（`coder` / `decomposer` / `reviewer`）、`computeWorkspaceTreeSha256` 阶段树哈希与缓存 Token 遥测，以及消除围栏头丢包的 `parseLenientFileUpdates` |
| **交付契约与多语言输出门禁** | `packages/core/src/agent/task-delivery-contract.ts`<br>`packages/core/src/agent/answer-generation.ts`<br>`packages/core/src/llm/prompts.ts` | 识别纯聊天片段/通知请求（`inlineOnly`、`rawArtifactOnly`），允许规划器以 `0` 步骤直出无冗余解说的目标语种（中/英/法）代码片段，硬性剥离未经请求的阶段 7 `git commit / push / gh pr` 命令，并泛化未提供事实的中性占位与可见链接标签保真规则（PR `#499`） |
| **CLI 与 Node 运行时宿主** | `apps/cli/`<br>`packages/runtime-node/` | 解析用户输入、模型配置与运行模式，桥接核心编排引擎与本地文件系统/进程环境 |
| **v2 规划、执行与子智能体** | `packages/core/src/planner.ts`<br>`packages/core/src/executor/`<br>`packages/core/src/sub-agents/` | 既有双阶段规划器、分阶段工具执行器及基于 A2A 协议的 `CodeQualitySubAgent`（与 v3 `MinimalHarness` 的去繁就简设计形成直接架构对照） |
| **规格约束与仓库结构感知** | `packages/sdd/`、`packages/hallucination-guard/`<br>`packages/mcp-filesense/` | `sdd.yaml` 技术栈/目录边界解析校验、生成代码幻觉拦截，以及基于符号索引向智能体按需提供仓库结构上下文 |
| **MCP 受控工具适配器** | `packages/mcp-file/`、`packages/mcp-shell/`、`packages/mcp-web/`、`packages/mcp-web-fetch/`、`packages/mcp-memory/` | 文件读写与补丁边界校验、受控终端命令执行、浏览器/网页抓取（含 SSRF 与重定向安全防护）及会话记忆检索 |

> **工程状态如实说明**：当前 `apps/cli` 主入口仍默认绑定经 `#489`/`#499` 加固的 v2 稳定执行管线；`packages/core/src/harness/`（已通过 `@frontagent/core` 正式导出并配备完整单元测试）为消费一阶段实证结论落地的 v3 极简重构核心骨架（对应未合入主线的 Draft PR `#501`），待 [`ceilf6/paper`](https://github.com/ceilf6/paper) 第二阶段小规模模型（`1B–8B`）与跨家族协作阈值实验收敛后，再接入实时浏览器探针适配器完成主入口全面切流。完整产品命令与配置详见根目录 [`README.md`](../README.md) 与系统架构文档 [`architecture.md`](./architecture.md)。

---

## 三、运行说明与实测验证记录

### 1. 本地构建与自动化验证命令

环境要求：Node.js `>= 20`（推荐 `v22`）与 `pnpm`（版本见根目录 `package.json` `packageManager` 字段）。在仓库根目录执行：

```bash
# 1. 安装锁定依赖并构建全仓产物（14 个 workspace 包 + CLI bundle）
pnpm install --frozen-lockfile
pnpm build:verify

# 2. 验证 CLI 可正常启动并输出命令帮助
node dist/index.mjs --help

# 3. 运行 v3 极简实证 Harness 内核与 #499 交付契约核心单元测试
npx vitest run \
  packages/core/src/harness/minimal-harness.test.ts \
  packages/core/src/agent/task-delivery-contract.test.ts \
  packages/core/src/agent/answer-generation.test.ts

# 4. 运行全仓本地质量门禁（契约守卫、Biome 检查、全量类型检查、单测与打包校验）
pnpm quality:local
```

执行在线模型端到端任务需由使用者自行在环境变量或 `.env` 中配置可用的兼容模型服务端点、模型名称与 API Key（详见根目录 [`.env.example`](../.env.example) 与 [`README.md`](../README.md)）；提交材料绝不包含任何密钥。

### 2. 本次提交版本的真实执行验证证据（2026-12-25）

在 Node.js `v22.17.1` 本地环境与 GitHub Actions CI 对本版本代码完成以下实测：

- **重构内核与交付契约单元测试**：
  - `packages/core/src/harness/minimal-harness.test.ts`（6 项核心不变量测试全部通过）：覆盖默认 `H1b` 单智能体运行探针修复闭环、单目标省略文件名围栏头的 `parseLenientFileUpdates` 无损提取、多单元拆单缺失 `InterfaceContract` 时的强校验拦截、源码感知拆单契约跨单元透传、审阅改坏探针结果时的自动快照回退（`rolledBack === true` 且输出树 SHA-256 精确回到审阅前已验证快照），以及被拒修补尝试的缓存 Token 遥测完整性；
  - `task-delivery-contract.test.ts`、`answer-generation.test.ts`、`planner.test.ts` 等核心套件共 `208+` 项用例全部通过，验证纯片段查询走 `0` 步骤直出且自动剥离未授权阶段 7 提交命令。
- **全仓构建与 CI 门禁**：`pnpm quality:local`（14 包类型检查、全仓单元测试、55 项工作流契约测试、`pnpm build:verify` 打包校验）、`node dist/index.mjs --help` 启动核验，以及 GitHub Actions 远端 7 项检查（Node 20/22 矩阵、VSIX/Electron 打包冒烟、`Contract Guard / gitnexus-contract`、`GitGuardian`）均全绿通过。

---

## 四、演示与答辩要点

1. **演示路径**：
   - **在线/本地 CLI 任务链**：在独立小型前端示例目录中配置模型端点后提交明确任务，对照观察：① 纯片段询问如何命中 `TaskDeliveryContract` 直接以目标语种零文件副作用返回；② 工作区修改任务如何历经仓库结构收集（`Filesense`）、规划、受控工具写入与阶段检查；
   - **实证重构内核演示**：运行 `minimal-harness.test.ts` 并结合 `packages/core/src/harness/minimal-harness.ts` 与在线实验看板 [`wangjinghong.com/creation/harness-study`](https://www.wangjinghong.com/creation/harness-study)，现场演示确定性探针修复循环、`InterfaceContract` 拆单门禁及“审阅改坏代码时基于 SHA-256 树快照自动回滚初稿”的完整状态迁移轨迹。
2. **答辩核心解释主线**：
   - 为什么早期设计“规划 + 执行 + SDD + 独立子智能体审阅”四层结构，它在工程上解决了什么问题，又在 `1,370` 条连续 20 步受控实验与社区评测中暴露了哪些“过度干预”退化病灶；
   - 为什么单智能体确定性运行报错反馈（`H1b`）能以更低算力反超更大参数裸模型，以及为什么多智能体拆单与审阅必须从“硬编码必跑阶段”重构为“受冻结接口契约与客观探针回滚约束的可拔插开关”。

---

## 五、提交背景与合规说明

`FrontAgent` 为本人发起并长期维护的开源项目。为保持开源主分支（`main` / `develop`）纯粹性，课程专属说明文档（本文件）与根目录 [`AI_USAGE.md`](../AI_USAGE.md) 仅维护于独立课程提交分支 `docs/internet-assignment-2`；课程私有云盘提交的说明文件同时记录提交人、学号、仓库地址与固定锚定 Commit。本材料如实区分既有开源沉淀与本学期结合课程及毕设实证研究推进的边界修复、内核重构及验证工作，不将历史存量代码冒充为全部在课程期间新建。
