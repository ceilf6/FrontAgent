/**
 * Agent Core 类型定义
 */

import type { VerificationPolicy, WorkflowConfig } from '@frontagent/sdd';
import type {
  AgentTask,
  ApprovalRequest,
  ExecutionPlan,
  ExecutionStep,
  SDDConfig,
  SecurityApprovalResponse,
  SecurityConfig,
  SecurityDecision,
  StepResult,
  ValidationResult,
} from '@frontagent/shared';
import type { z } from 'zod';
import type { MemoryConfig } from './memory/types.js';

/**
 * Agent 配置
 */
export interface AgentConfig {
  /** 项目根目录 */
  projectRoot: string;
  /** SDD 配置文件路径 */
  sddPath?: string;
  /** Constitution 配置文件路径 */
  constitutionPath?: string;
  /** SDD 工作流配置 */
  sddWorkflow?: SDDWorkflowConfig;
  /** LLM 配置 */
  llm: LLMConfig;
  /** 执行引擎配置 */
  execution?: AgentExecutionConfig;
  /** MCP 服务器配置 */
  mcp?: MCPConfig;
  /** 幻觉防控配置 */
  hallucinationGuard?: HallucinationGuardConfig;
  /** SubAgent 配置 */
  subAgents?: SubAgentConfig;
  /** RAG 配置 */
  rag?: RagConfig;
  /** Filesense 轻量目录导航配置 */
  filesense?: FilesenseConfig;
  /** 内容层 skill 配置 */
  skillContent?: SkillContentConfig;
  /** 跨会话记忆配置 */
  memory?: MemoryConfig;
  /** 工具执行安全控制面配置 */
  security?: AgentSecurityConfig;
  /** 生命周期 hooks（preToolUse/postToolUse 拦截点） */
  lifecycleHooks?: AgentLifecycleHooks;
  /** 上下文预算与历史压缩配置 */
  contextBudget?: import('./context/budget.js').ContextBudgetConfig;
  /** 调试模式 */
  debug?: boolean;
  /** 可选的执行器 trace 钩子，用于性能分析 */
  trace?: import('./executor.js').ExecutorTraceConfig;
}

export interface AgentPlanResult {
  success: boolean;
  taskId: string;
  plan?: ExecutionPlan;
  error?: string;
  duration: number;
}

/**
 * 可恢复的会话快照：计划、消息历史与事实快照的可序列化集合。
 * 既是运行期导出的格式，也是 execute 恢复时的输入。
 */
export interface AgentSessionSnapshot {
  taskId: string;
  taskDescription: string;
  taskType: AgentTask['type'];
  relevantFiles?: string[];
  browserUrl?: string;
  plan: ExecutionPlan;
  messages: Message[];
  factsSnapshot?: ProjectFactsSnapshot;
  /** 已读取文件内容（collectedContext.files），跨步骤代码生成上下文的载体 */
  files?: Record<string, string>;
  /** 本次任务创建或修改过的文件路径列表，用于区分工作区既有文件与本任务产物 */
  taskWrittenFiles?: string[];
}

export interface AgentSecurityConfig extends SecurityConfig {
  /** Human approval surface for ask decisions. Missing handler makes ask fail closed. */
  approvalHandler?: (request: ApprovalRequest) => Promise<boolean | SecurityApprovalResponse>;
  /** 用户选择"始终允许"时的规则持久化回调 */
  onPersistAllowRule?: (rule: string) => void;
}

/** preToolUse hook 的载荷 */
export interface PreToolUseHookPayload {
  event: 'preToolUse';
  toolName: string;
  args: Record<string, unknown>;
}

/** postToolUse hook 的载荷 */
export interface PostToolUseHookPayload {
  event: 'postToolUse';
  toolName: string;
  args: Record<string, unknown>;
  success: boolean;
  error?: string;
}

/** preToolUse hook 的裁决；block 为 true 时工具调用被拦截 */
export interface PreToolUseHookDecision {
  block: boolean;
  reason?: string;
}

/**
 * 生命周期 hooks：宿主（runtime/CLI/VS Code）提供回调实现，
 * core 在工具调用前后触发。taskComplete 由宿主监听 task 事件实现。
 */
export interface AgentLifecycleHooks {
  preToolUse?: (payload: PreToolUseHookPayload) => Promise<PreToolUseHookDecision>;
  postToolUse?: (payload: PostToolUseHookPayload) => Promise<void>;
}

/**
 * SDD 规格驱动工作流配置
 */
export interface SDDWorkflowConfig {
  /** 是否启用工作流引擎（默认 false） */
  enabled: boolean;
  /** 工作流配置覆盖 */
  workflow?: Partial<WorkflowConfig>;
  /** 验证策略覆盖 */
  verification?: Partial<VerificationPolicy>;
  /** 产物存储根目录（默认 .frontagent/specs） */
  artifactRoot?: string;
}

export interface SkillContentConfig {
  /** 是否启用（默认 true） */
  enabled?: boolean;
  /** 额外的用户 skill 根目录 */
  userSkillRoots?: string[];
  /** 内置 skill 根目录 */
  builtInSkillRoots?: string[];
  /** 隐式触发时最多命中的 skill 数 */
  maxImplicitMatches?: number;
  /** 显式触发时最多命中的 skill 数 */
  maxExplicitMatches?: number;
  /** 每个 skill 最多自动读取的 references/assets 文件数 */
  maxReferenceFiles?: number;
  /** 注入 prompt 时每个 skill 文件的最大字符数 */
  maxCharsPerFile?: number;
}

export type FilesenseNavigationIntent =
  | 'locate'
  | 'understand_structure'
  | 'find_conventions'
  | 'prepare_refactor'
  | 'prepare_create'
  | 'validate_freshness';

export type FilesenseWriteMode = 'cache' | 'workspace' | 'none';

export interface FilesenseConfig {
  /** 是否启用 Filesense 轻量导航（默认 true） */
  enabled?: boolean;
  /** 默认返回形式（默认 summary） */
  output?: 'summary' | 'candidates' | 'verbose';
  /**
   * 写入模式（默认 cache）。
   *
   * **目前没有任何生效消费者**：唯一读它的工具是 navigate，而 navigate 是只读的——
   * `cache` 与 `none` 行为完全相同，`workspace` 在规划阶段被降级为 `none`（并打一条 warn）。
   * `filesense_sync` 不接受该参数、恒写索引。保留该字段是为了不破坏既有配置，
   * 若将来引入真正的缓存位置概念，此处才会有区分。
   */
  writeMode?: FilesenseWriteMode;
  /** 默认最大扫描条目数 */
  maxEntries?: number;
  /** 默认返回字节预算 */
  maxBytes?: number;
  /** 默认扫描超时毫秒 */
  timeoutMs?: number;
}

export interface FilesenseNavigationCandidate {
  path: string;
  type: 'file' | 'dir';
  reason: string;
  score: number;
}

export interface FilesenseNavigationContext {
  intent?: FilesenseNavigationIntent;
  paths: string[];
  scanned: {
    entries: number;
    elapsedMs: number;
    truncated: boolean;
  };
  summary?: {
    projectType?: string;
    packageManager?: string;
    mainEntrypoints: string[];
    importantDirs: Array<{ path: string; purpose: string; confidence: number }>;
    conventions: string[];
    risks: string[];
  };
  candidates: FilesenseNavigationCandidate[];
  warnings: string[];
}

/**
 * RAG 配置
 */
export interface RagConfig {
  /** 是否启用（默认 true） */
  enabled?: boolean;
  /** 知识库来源（默认 git；配置 OpenViking 时默认 composite） */
  source?: 'git' | 'openviking' | 'composite';
  /** OpenViking 知识库配置 */
  openViking?: {
    enabled?: boolean;
    endpoint?: string;
    apiKey?: string;
    corpus?: string;
    namespace?: string;
    l1Entry?: string;
    timeoutMs?: number;
    fallbackToGit?: boolean;
  };
  /** 远程知识库 Git 仓库地址 */
  repoUrl: string;
  /** 分支名 */
  branch?: string;
  /** 查询时默认返回条数 */
  maxResults?: number;
  /** 缓存目录（默认 projectRoot/.frontagent/rag-cache） */
  cacheDir?: string;
  /** 是否在查询时尝试同步远程仓库（默认 false；缺少缓存时仍会 clone） */
  syncOnQuery?: boolean;
  /** 额外排除的路径前缀；子模块路径会自动排除 */
  excludedPathPrefixes?: string[];
  /** 关键词检索候选数 */
  keywordCandidateCount?: number;
  /** 语义检索候选数 */
  semanticCandidateCount?: number;
  /** 关键词检索权重 */
  keywordWeight?: number;
  /** 语义检索权重 */
  semanticWeight?: number;
  /** 文本分块大小（字符） */
  chunkSize?: number;
  /** 分块重叠（字符） */
  chunkOverlap?: number;
  /** 单文件最大索引体积（字节） */
  maxFileSizeBytes?: number;
  /** 查询改写配置 */
  queryRewrite?: {
    /** 是否在检索前用主 LLM 优化用户查询（默认 true） */
    enabled?: boolean;
    /** 查询改写模式：auto 会跳过路径、符号等明确技术查询 */
    mode?: 'always' | 'auto' | 'never';
    /** 查询改写最大输出 token */
    maxTokens?: number;
    /** 查询改写温度 */
    temperature?: number;
  };
  /** 重排序器配置 */
  reranker?: {
    /** 是否启用重排序（默认 false） */
    enabled?: boolean;
    /** 重排序接口提供方 */
    provider?: 'jina-compatible';
    /** 重排序模型 */
    model?: string;
    /** 重排序接口 Base URL */
    baseURL?: string;
    /** 重排序接口 API Key */
    apiKey?: string;
    /** 送入重排序器的候选文档数 */
    candidateCount?: number;
    /** 每个候选文档送入重排序器的最大字符数 */
    maxDocumentChars?: number;
    /** 单次请求超时毫秒 */
    requestTimeoutMs?: number;
  };
  /** 语义检索配置 */
  embedding?: {
    /** 是否启用语义检索（默认 true） */
    enabled?: boolean;
    /** 嵌入接口提供方 */
    provider?: 'openai-compatible';
    /** 嵌入模型 */
    model?: string;
    /** 嵌入接口 Base URL */
    baseURL?: string;
    /** 嵌入接口 API Key */
    apiKey?: string;
    /** 向量维度 */
    dimensions?: number;
    /** 批量嵌入大小 */
    batchSize?: number;
    /** 单次请求超时毫秒 */
    requestTimeoutMs?: number;
  };
  /** 向量存储配置 */
  vectorStore?: {
    /** 向量存储提供方 */
    provider?: 'local' | 'weaviate';
    /** Weaviate 配置 */
    weaviate?: {
      /** Weaviate REST Base URL */
      baseURL?: string;
      /** Weaviate API Key */
      apiKey?: string;
      /** Collection 前缀 */
      collectionPrefix?: string;
      /** 批量写入大小 */
      batchSize?: number;
      /** 单次请求超时毫秒 */
      requestTimeoutMs?: number;
    };
  };
}

/**
 * LLM 配置
 */
export interface LLMConfig {
  /** 提供商 */
  provider: 'openai' | 'anthropic';
  /** 模型名称 */
  model: string;
  /** API Key (可选，默认从环境变量读取) */
  apiKey?: string;
  /** 自定义 API 基础 URL (用于代理或兼容 API) */
  baseURL?: string;
  /** 最大 token 数 */
  maxTokens?: number;
  /** 温度 */
  temperature?: number;
  /** Nucleus sampling，建议与 temperature 二选一使用 */
  topP?: number;
  /** 仅从 top-k 候选中采样；并非所有 provider 都支持 */
  topK?: number;
  /** 调试模式：打印 LLM 内部重试和修复日志 */
  debug?: boolean;
  /** Optional runtime LLM backend, e.g. MCP sampling with direct-provider fallback. */
  backend?: LLMBackend;
}

export interface LLMGenerateTextOptions {
  messages: Message[];
  system?: string;
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
}

export interface LLMGenerateObjectOptions<T> extends LLMGenerateTextOptions {
  schema: z.ZodType<T>;
  maxRetries?: number;
}

export interface LLMBackend {
  readonly name: string;
  generateText(options: LLMGenerateTextOptions): Promise<string>;
  streamText?(options: LLMGenerateTextOptions): AsyncGenerator<string>;
  generateObject<T>(options: LLMGenerateObjectOptions<T>): Promise<T>;
}

/**
 * MCP 配置
 */
export interface MCPConfig {
  /** 文件服务器配置 */
  fileServer?: {
    enabled: boolean;
    command?: string;
    args?: string[];
  };
  /** Web 服务器配置 */
  webServer?: {
    enabled: boolean;
    command?: string;
    args?: string[];
    headless?: boolean;
  };
}

/**
 * 执行引擎配置
 */
export interface AgentExecutionConfig {
  /** 执行引擎（默认 native） */
  engine?: 'native' | 'langgraph';
  /** 阶段错误恢复最大重试次数（默认 2） */
  maxRecoveryAttempts?: number;
  /** LangGraph 专用配置 */
  langGraph?: {
    /** 是否启用 checkpoint（默认 false） */
    useCheckpoint?: boolean;
    /** 阶段错误恢复最大重试次数（默认 3） */
    maxRecoveryAttempts?: number;
    /** checkpoint thread_id 前缀 */
    threadIdPrefix?: string;
  };
}

/**
 * 幻觉防控配置
 */
export interface HallucinationGuardConfig {
  /** 是否启用 */
  enabled: boolean;
  /** 启用的检查类型 */
  checks?: {
    fileExistence?: boolean;
    importValidity?: boolean;
    syntaxValidity?: boolean;
    sddCompliance?: boolean;
  };
}

/**
 * SubAgent 配置
 */
export interface SubAgentConfig {
  /** 代码质量评估子代理 */
  codeQualityEvaluator?: {
    /** 是否启用（默认 true） */
    enabled?: boolean;
    /**
     * 隔离模式：process 为真实上下文隔离（默认 process）。
     * 注意：当调用方注入了自定义 `llm.backend` 且启用 LLM 评审时，
     * `process` 会被强制降级为 `in_memory`——函数形态的 backend 越不过进程边界，
     * worker 会静默丢掉它并改用 provider 直连。降级会打一条无条件 warn。
     */
    isolationMode?: 'in_memory' | 'process';
    /**
     * LLM 评审超时毫秒（默认 120000）。
     * `process` 模式下是父进程对 worker 的 SIGKILL 上界；
     * `in_memory` 模式下没有进程可杀，改由进程内 race 约束 **LLM 调用**，
     * 超时按 LLM 评审失败处理并退回规则评审（会打一条日志，并置
     * `llmReviewDegraded`）。注意 race 抢占不了同步的规则扫描，
     * 因此病态正则、OOM 与崩溃在该模式下没有边界。
     */
    processTimeoutMs?: number;
    /** 是否启用 LLM 评估（默认 true） */
    enableLLMReview?: boolean;
    /** LLM 评估失败时是否回退规则检查（默认 true） */
    enableRuleFallback?: boolean;
    /** 是否将 warning 作为失败处理（默认 false） */
    failOnWarnings?: boolean;
    /** 每个阶段最多评估文件数（默认 20） */
    maxFilesPerPhase?: number;
    /** 单次 LLM 评估最多文件数（默认 6） */
    maxFilesForLLM?: number;
    /** 每个文件传给 LLM 的最大字符数（默认 12000） */
    maxCharsPerFileForLLM?: number;
  };
}

/**
 * Agent 运行时上下文
 */
export interface AgentContext {
  /** 当前任务 */
  task: AgentTask;
  /** 执行计划 */
  plan?: ExecutionPlan;
  /** 已执行的步骤 */
  executedSteps: ExecutionStep[];
  /** SDD 配置 */
  sddConfig?: SDDConfig;
  /** 收集的上下文信息 */
  collectedContext: ContextInfo;
  /** 会话消息历史 */
  messages: Message[];
  /** 项目事实 - 从工具执行中提取的结构化信息 */
  facts: ProjectFacts;
}

/**
 * 模块信息 - 追踪已创建的模块及其导入导出
 */
export interface ModuleInfo {
  /** 模块路径（相对于项目根目录） */
  path: string;
  /** 模块类型 */
  type: 'component' | 'page' | 'store' | 'api' | 'util' | 'config' | 'style' | 'other';
  /** 导出的符号 */
  exports: string[];
  /** 默认导出的名称 */
  defaultExport?: string;
  /** 导入的模块（相对路径或包名） */
  imports: string[];
  /** 创建时间戳 */
  createdAt: number;
}

/**
 * 模块依赖图 - 追踪模块间的依赖关系
 */
export interface ModuleDependencyGraph {
  /** 所有已创建的模块 */
  modules: Map<string, ModuleInfo>;
  /** 依赖关系：模块路径 -> 被依赖的模块路径列表 */
  dependencies: Map<string, string[]>;
  /** 反向依赖：模块路径 -> 依赖该模块的模块列表 */
  reverseDependencies: Map<string, string[]>;
}

/**
 * 项目事实 - 从工具执行中提取的结构化信息
 */
export interface ProjectFacts {
  /** 事实版本号（用于跨 Agent 合并时的冲突检测） */
  revision: number;
  /** 文件系统状态 */
  filesystem: {
    /** 已确认存在的文件 */
    existingFiles: Set<string>;
    /** 已确认存在的目录 */
    existingDirectories: Set<string>;
    /** 已确认不存在的文件/目录 */
    nonExistentPaths: Set<string>;
    /** 目录内容映射 */
    directoryContents: Map<string, string[]>;
  };
  /** 依赖状态 */
  dependencies: {
    /** 已安装的包 */
    installedPackages: Set<string>;
    /** 缺失的包 */
    missingPackages: Set<string>;
  };
  /** 项目状态 */
  project: {
    /** 开发服务器是否运行 */
    devServerRunning: boolean;
    /** 运行的端口 */
    runningPort?: number;
    /** 构建状态 */
    buildStatus?: 'success' | 'failed' | 'unknown';
  };
  /** 模块依赖图 */
  moduleDependencyGraph: ModuleDependencyGraph;
  /** 错误历史 */
  errors: ProjectFactError[];
}

/**
 * 事实错误记录
 */
export interface ProjectFactError {
  /** 步骤ID */
  stepId: string;
  /** 错误类型 */
  type: string;
  /** 错误消息 */
  message: string;
  /** 时间戳 */
  timestamp: number;
}

/**
 * 可序列化的项目事实快照（用于 A2A 跨进程传输）
 */
export interface ProjectFactsSnapshot {
  revision: number;
  filesystem: {
    existingFiles: string[];
    existingDirectories: string[];
    nonExistentPaths: string[];
    directoryContents: Record<string, string[]>;
  };
  dependencies: {
    installedPackages: string[];
    missingPackages: string[];
  };
  project: {
    devServerRunning: boolean;
    runningPort?: number;
    buildStatus?: 'success' | 'failed' | 'unknown';
  };
  moduleDependencyGraph: {
    modules: Record<string, ModuleInfo>;
    dependencies: Record<string, string[]>;
    reverseDependencies: Record<string, string[]>;
  };
  errors: ProjectFactError[];
}

/**
 * 子 Agent 返回给主 Agent 的事实增量包
 */
export interface ProjectFactsUpdate {
  /** 子 Agent 生成增量时所基于的事实版本 */
  baseRevision: number;
  /** 更新来源（建议传 agentId） */
  source: string;
  /** 生成时间 */
  timestamp: number;
  changes: {
    addExistingFiles?: string[];
    addExistingDirectories?: string[];
    addNonExistentPaths?: string[];
    removeNonExistentPaths?: string[];
    setDirectoryContents?: Array<{ path: string; entries: string[] }>;
    addInstalledPackages?: string[];
    addMissingPackages?: string[];
    removeMissingPackages?: string[];
    project?: {
      devServerRunning?: boolean;
      runningPort?: number;
      buildStatus?: 'success' | 'failed' | 'unknown';
    };
    upsertModules?: ModuleInfo[];
    setDependencies?: Array<{ path: string; dependencies: string[] }>;
    setReverseDependencies?: Array<{ path: string; reverseDependencies: string[] }>;
    addErrors?: ProjectFactError[];
  };
}

/**
 * 合并事实增量的结果
 */
export interface ProjectFactsMergeResult {
  applied: boolean;
  staleBaseRevision: boolean;
  previousRevision: number;
  nextRevision: number;
  source: string;
}

/**
 * 上下文信息
 */
export interface ContextInfo {
  /** 已读取的文件 */
  files: Map<string, string>;
  /** 本次任务创建或修改过的文件路径集合（规范化相对路径） */
  taskWrittenFiles?: Set<string>;
  /** 页面结构（如果有） */
  pageStructure?: unknown;
  /** RAG 检索结果 */
  ragResults?: string[];
  /** 结构化 RAG 命中 */
  ragMatches?: RagContextMatch[];
  /** RAG 检索模式 */
  ragSearchMode?: 'hybrid' | 'keyword_only' | 'openviking' | 'composite';
  /** RAG 告警 */
  ragWarnings?: string[];
  /** 命中的内容层 skill prompt 上下文 */
  skillContext?: string;
  /** 命中的内容层 skill 名称 */
  matchedSkillNames?: string[];
  /** 跨会话记忆内容（Phase 1 preload） */
  memoryContext?: string;
  /** 分层 AGENTS.md/CLAUDE.md 项目指令 */
  projectInstructions?: string;
  /** 结构化 Filesense 目录导航上下文 */
  filesenseNavigation?: FilesenseNavigationContext;
  /** Filesense 目录索引上下文 */
  filesenseContext?: string;
  /** 其他元数据 */
  metadata: Record<string, unknown>;
}

export interface RagQueryTiming {
  ensureIndexMs: number;
  bm25Ms: number;
  semanticMs: number;
  fusionMs: number;
  rerankMs: number;
  totalMs: number;
  cacheHit: boolean;
}

export interface RagContextMatch {
  type: string;
  title: string;
  sourceUrl: string;
  snippet: string;
  path?: string;
  score?: number;
  rerankScore?: number;
}

/**
 * 消息类型
 */
export interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCallId?: string;
  toolName?: string;
}

/**
 * 工具调用
 */
export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/**
 * 工具执行结果
 */
export interface ToolResult {
  callId: string;
  name: string;
  result: unknown;
  error?: string;
}

/**
 * Planner 输出
 */
export interface PlannerOutput {
  /** 是否需要更多信息 */
  needsMoreContext: boolean;
  /** 需要的上下文类型 */
  contextRequests?: ContextRequest[];
  /** 执行计划 */
  plan?: ExecutionPlan;
  /** 拒绝原因（如果任务被拒绝） */
  rejectionReason?: string;
  /** LLM 规划失败后采用规则 fallback 的原因（debug 模式可用于诊断） */
  fallbackReason?: string;
}

/**
 * 上下文请求
 */
export interface ContextRequest {
  type: 'read_file' | 'search_code' | 'get_page' | 'rag_query';
  params: Record<string, unknown>;
}

/**
 * Executor 输出
 */
export interface ExecutorOutput {
  /** 步骤执行结果 */
  stepResult: StepResult;
  /** 验证结果 */
  validation: ValidationResult;
  /** 是否需要回滚：有真实检查判定失败（纯工具错误不计入） */
  needsRollback: boolean;
  /**
   * 尝试过回滚且没成功。
   *
   * 刻意**不叫**「写入仍在磁盘」：没有快照时压根不会尝试回滚，文件照样留着，
   * 那种情况下这个字段是 false。要判断「坏文件是否还在」，得看这个字段
   * 与 needsRollback 的并集，而不是单看它。
   * 与 needsRollback 分开表达：后者是「要不要中止后续步骤」的调度信号。
   */
  rollbackFailed?: boolean;
  /** 后续步骤调整建议 */
  adjustments?: string[];
}

/**
 * Agent 执行结果
 */
export interface AgentExecutionResult {
  /** 是否成功 */
  success: boolean;
  /** 任务 ID */
  taskId: string;
  /** 执行的步骤 */
  executedSteps: ExecutionStep[];
  /** 最终输出 */
  output?: string;
  /** 错误信息 */
  error?: string;
  /**
   * LLM 规划失败、已退到规则生成时的原因。
   *
   * 必须对所有任务类型可见：规则回退给 create 任务的目标路径是硬编码的
   * `src/new-file.ts`，于是「规划降级」表现为一次**步骤全绿、报告成功、
   * 文件写错地方**的运行。此前该原因只在 query 缺答案时才进 `error`，
   * create/modify 上完全静默（issue #417）。
   */
  plannerFallbackReason?: string;
  /** 执行时长（毫秒） */
  duration: number;
  /** 验证结果 */
  validations: ValidationResult[];
}

/**
 * Agent 事件
 */
export type AgentEvent =
  | { type: 'task_started'; task: AgentTask }
  | { type: 'status_update'; label: string; operation?: string; detail?: string }
  | { type: 'planning_started' }
  | {
      type: 'rag_retrieved';
      searchMode?: 'hybrid' | 'keyword_only' | 'openviking' | 'composite';
      reranked?: boolean;
      warnings?: string[];
      timing?: RagQueryTiming;
      matches: RagContextMatch[];
    }
  | {
      type: 'filesense_navigated';
      intent?: FilesenseNavigationIntent;
      paths: string[];
      entries: number;
      elapsedMs: number;
      truncated: boolean;
      candidateCount: number;
      warnings?: string[];
    }
  /**
   * 计划里的文件路径被导航枚举出的真实目录清单校正（issue #434）。
   *
   * `outcome` 是必要的判别字段：`corrected` 与 `declined` 的含义相反——
   * 前者是「猜错了并已改对」，后者是「判定猜错但没把握改，保持原样」。
   * 只发 corrected 的话，「接地覆盖率」会被读成 100%，而实际漏掉的那部分
   * 恰恰是这套启发式的能力边界所在。
   */
  | {
      type: 'filesense_path_grounded';
      outcome: 'corrected' | 'declined';
      stepId: string;
      action: string;
      from: string;
      to?: string;
      score?: number;
      reason?: string;
      candidateCount: number;
    }
  | { type: 'planning_completed'; plan: ExecutionPlan }
  | { type: 'phase_started'; phase: string; stepCount: number }
  | { type: 'phase_completed'; phase: string; successCount: number; failureCount: number }
  | { type: 'step_started'; step: ExecutionStep }
  | { type: 'step_completed'; step: ExecutionStep; result: StepResult }
  | { type: 'step_failed'; step: ExecutionStep; error: string }
  | { type: 'security_decision'; decision: SecurityDecision }
  | { type: 'stream_token'; token: string; stepId: string }
  /**
   * 校验拦截。`stage` 是必要的判别字段——三个发射点的含义完全不同：
   * `pre_write` 是「坏内容没能落盘」的真拦截，`post_write` 是「已落盘再判失败」，
   * `pre_execution` 是执行前的结构性拦截。不带 stage 就没法把它们分开计数，
   * 「拦截率」这个指标也就无从谈起（issue #388）。
   */
  | {
      type: 'validation_failed';
      stage: 'pre_execution' | 'pre_write' | 'post_write';
      result: ValidationResult;
      path?: string;
      stepId?: string;
    }
  | { type: 'rollback_started'; snapshotId: string }
  | { type: 'rollback_completed'; snapshotId: string }
  /** 回滚未成功——写入仍留在磁盘上。没有这个终态，rollback_started 会成为悬空事件 */
  | { type: 'rollback_failed'; snapshotId: string; error: string }
  | { type: 'task_completed'; result: AgentExecutionResult }
  | { type: 'task_failed'; error: string; taskId?: string };

/**
 * 事件监听器
 */
export type AgentEventListener = (event: AgentEvent) => void;
