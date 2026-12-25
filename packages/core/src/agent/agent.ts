/**
 * Agent 主类
 * 负责整体编排
 */

import { HallucinationGuard } from '@frontagent/hallucination-guard';
import { SDDParser, SDDPromptGenerator } from '@frontagent/sdd';
import type { AgentTask, ExecutionPlan, SDDConfig, ValidationResult } from '@frontagent/shared';
import { generateId, logger } from '@frontagent/shared';
import { type A2AAgent, InMemoryA2ABus } from '../a2a.js';
import { loadProjectInstructions } from '../context/project-instructions.js';
import { ContextManager } from '../context.js';
import { Executor, type MCPClient } from '../executor.js';
import { LLMService } from '../llm.js';
import { MemoryStore } from '../memory/index.js';
import { Planner } from '../planner.js';
import { SkillContentLoader } from '../skill-content/loader.js';
import { SkillContentResolver } from '../skill-content/resolver.js';
import type {
  ExecutorActionSkill,
  ExecutorSkillsLayerSnapshot,
  PhaseInjectionSkill,
  PlannerSkillsLayerSnapshot,
  TaskPlanningSkill,
} from '../skills/index.js';
import {
  type CodeQualityReviewRequest,
  type CodeQualityReviewResponse,
  CodeQualitySubAgent,
  ProcessIsolatedCodeQualitySubAgent,
} from '../sub-agents/index.js';
import type {
  AgentConfig,
  AgentEvent,
  AgentEventListener,
  AgentExecutionResult,
  AgentPlanResult,
  AgentSessionSnapshot,
  ProjectFactsUpdate,
} from '../types.js';
import { WorkflowIntegration } from '../workflow-integration.js';
import { buildFinalOutput } from './answer-generation.js';
import { gatherRequestedContext } from './context-gathering.js';
import { cleanEventErrors, cleanStepError, cleanValidationError } from './event-errors.js';
import { createExecutionCallbacks } from './execution-callbacks.js';
import { FactsUpdateFlusher } from './facts-update-flush.js';
import { normalizeCollectedFilePath } from './helpers.js';
import { persistMemory, preloadMemory } from './memory-lifecycle.js';
import { prepareProjectPlanningContext } from './project-prescan-preparation.js';
import { prepareTaskExecutionSetup } from './task-execution-setup.js';

/**
 * FrontAgent 主类
 */
export class FrontAgent {
  private config: AgentConfig;
  private contextManager: ContextManager;
  private planner: Planner;
  private executor: Executor;
  private sddParser: SDDParser;
  private sddConfig?: SDDConfig;
  private hallucinationGuard: HallucinationGuard;
  private llmService: LLMService;
  private promptGenerator?: SDDPromptGenerator;
  private eventListeners: AgentEventListener[] = [];
  private currentTaskId?: string;
  private a2aBus: InMemoryA2ABus;
  private codeQualitySubAgent?: A2AAgent<CodeQualityReviewRequest, CodeQualityReviewResponse>;
  private skillContentResolver?: SkillContentResolver;
  private memoryStore: MemoryStore;
  private workflowIntegration?: WorkflowIntegration;
  private factsUpdateFlusher: FactsUpdateFlusher;
  private lastAnswerGenerationError?: string;
  private lastLlmFailureError?: string;

  constructor(config: AgentConfig) {
    this.config = config;
    this.contextManager = new ContextManager({ budget: config.contextBudget });
    this.factsUpdateFlusher = new FactsUpdateFlusher({
      contextManager: this.contextManager,
      debugLog: this.debugLog.bind(this),
    });
    this.sddParser = new SDDParser();

    if (config.sddPath) {
      const parseResult = this.sddParser.parseFile(config.sddPath);
      if (parseResult.success && parseResult.config) {
        this.sddConfig = parseResult.config;
        this.promptGenerator = new SDDPromptGenerator(this.sddConfig);
      }
    }

    this.llmService = new LLMService({ ...config.llm, debug: config.debug });

    this.hallucinationGuard = new HallucinationGuard({
      projectRoot: config.projectRoot,
      sddConfig: this.sddConfig,
      enabled: config.hallucinationGuard?.enabled,
      enabledChecks: config.hallucinationGuard?.checks,
    });

    this.planner = new Planner({
      llm: { ...config.llm, debug: config.debug },
      sddConfig: this.sddConfig,
      debug: config.debug,
    });

    this.executor = new Executor({
      projectRoot: config.projectRoot,
      hallucinationGuard: this.hallucinationGuard,
      llmService: this.llmService,
      debug: config.debug,
      security: config.security,
      sddConfig: this.sddConfig,
      approvalHandler: config.security?.approvalHandler,
      lifecycleHooks: config.lifecycleHooks,
      onPersistAllowRule: config.security?.onPersistAllowRule,
      onSecurityDecision: (decision) => {
        this.emit({ type: 'security_decision', decision });
      },
      // 执行器的校验事件经此汇入 agent 事件流；没有这条接线，
      // 「校验是否拦截」在遥测层不可观测（issue #388）
      emitEvent: (event) => {
        this.emit(event);
      },
      executionEngine: config.execution?.engine,
      langGraph: config.execution?.langGraph,
      maxRecoveryAttempts: config.execution?.maxRecoveryAttempts,
      getSddConstraints: () => this.promptGenerator?.generate(),
      getSkillContext: () => {
        if (!this.currentTaskId) return undefined;
        return this.contextManager.getContext(this.currentTaskId)?.collectedContext.skillContext;
      },
      getFileSystemFacts: () => {
        if (!this.currentTaskId) return undefined;
        const context = this.contextManager.getContext(this.currentTaskId);
        return context?.facts.filesystem;
      },
      getMemoryRecall: (filePath: string, action: string) => {
        if (this.config.memory?.enabled === false) return undefined;
        const recalled = this.memoryStore.recall({ filePath, action });
        if (recalled.length === 0) return undefined;
        const parts = recalled.map((r) => `[${r.topicId}] ${r.content}`);
        return `## 跨会话记忆\n${parts.join('\n')}`;
      },
      onStreamToken: (token: string, stepId: string) => {
        this.emit({ type: 'stream_token', token, stepId });
      },
      trace: config.trace,
    });

    if (config.skillContent?.enabled !== false) {
      const loader = new SkillContentLoader({
        projectRoot: config.projectRoot,
        builtInSkillRoots: config.skillContent?.builtInSkillRoots,
        userSkillRoots: config.skillContent?.userSkillRoots,
      });
      this.skillContentResolver = new SkillContentResolver(loader, {
        maxImplicitMatches: config.skillContent?.maxImplicitMatches,
        maxExplicitMatches: config.skillContent?.maxExplicitMatches,
        maxReferenceFiles: config.skillContent?.maxReferenceFiles,
        maxCharsPerFile: config.skillContent?.maxCharsPerFile,
      });
    }

    this.memoryStore = new MemoryStore(config.projectRoot, config.memory);

    if (config.sddWorkflow?.enabled) {
      this.workflowIntegration = new WorkflowIntegration({
        projectRoot: config.projectRoot,
        config: config.sddWorkflow,
        constitutionPath: config.constitutionPath,
        debug: config.debug,
      });
    }

    this.a2aBus = new InMemoryA2ABus();
    const codeQualityConfig = config.subAgents?.codeQualityEvaluator;
    const enableCodeQualitySubAgent = codeQualityConfig?.enabled ?? true;
    if (enableCodeQualitySubAgent) {
      // 保留「是否显式指定」：归一后无法区分「调用方为隔离性显式要了 process」
      // 与「取了默认值」，而前者被静默改写的代价高得多。
      const isolationExplicit = codeQualityConfig?.isolationMode !== undefined;
      const requestedIsolationMode = codeQualityConfig?.isolationMode ?? 'process';
      const enableLLMReview = codeQualityConfig?.enableLLMReview ?? true;

      // 注入的 backend 是一组函数，随 JSON 越不过进程边界：worker 会静默丢掉它、
      // 改用 provider 直连，调用方指定的路由意图被违背且 LLM 评审静默退化为规则评审。
      // 故有 backend 时降级为 in-process 隔离——该分支直接复用 this.llmService。
      const backendBlocksProcessIsolation = Boolean(config.llm?.backend) && enableLLMReview;
      const isolationMode: NonNullable<
        NonNullable<AgentConfig['subAgents']>['codeQualityEvaluator']
      >['isolationMode'] =
        requestedIsolationMode === 'process' && backendBlocksProcessIsolation
          ? 'in_memory'
          : requestedIsolationMode;

      // in_memory 分支没有进程边界可杀，上界只能靠进程内 race。
      // 默认值只在这里出现——`CodeQualitySubAgent` 自身缺省不设上界，
      // 否则 worker 会继承一份默认上界并抢在父进程 SIGKILL 之前静默降级。
      const inMemoryReviewTimeoutMs = codeQualityConfig?.processTimeoutMs ?? 120000;

      if (isolationMode !== requestedIsolationMode) {
        // 批处理调用方通常不开 debug，故不走 debugWarn。注意 logger 仍受
        // FA_LOG_LEVEL 控制——silent/error 下这条看不到，所以显式指定被改写时升到 error。
        const notice =
          `[FrontAgent] codeQualityEvaluator: custom llm.backend cannot cross a process boundary; ` +
          `falling back to in_memory isolation so the injected backend is honored. ` +
          `Only the LLM review call is time-bounded (${inMemoryReviewTimeoutMs}ms, via an in-process race); ` +
          `the rule scan is synchronous and a race cannot preempt it, so the worker's SIGKILL and ` +
          `output byte cap no longer bound pathological regexes, OOM, or a crash.`;
        if (isolationExplicit) {
          // 调用方明确要了进程隔离却拿到进程内执行——这不是默认值调整，是契约被推翻
          logger.error(notice);
        } else {
          logger.warn(notice);
        }
      }

      if (isolationMode === 'process') {
        this.codeQualitySubAgent = new ProcessIsolatedCodeQualitySubAgent({
          llmConfig: config.llm,
          enableLLMReview,
          enableRuleFallback: codeQualityConfig?.enableRuleFallback ?? true,
          maxFilesForLLM: codeQualityConfig?.maxFilesForLLM,
          maxCharsPerFileForLLM: codeQualityConfig?.maxCharsPerFileForLLM,
          timeoutMs: codeQualityConfig?.processTimeoutMs,
          debug: config.debug ?? false,
        });
      } else {
        this.codeQualitySubAgent = new CodeQualitySubAgent({
          llmService: enableLLMReview ? this.llmService : undefined,
          enableRuleFallback: codeQualityConfig?.enableRuleFallback ?? true,
          maxFilesForLLM: codeQualityConfig?.maxFilesForLLM,
          maxCharsPerFileForLLM: codeQualityConfig?.maxCharsPerFileForLLM,
          reviewTimeoutMs: inMemoryReviewTimeoutMs,
          debug: config.debug ?? false,
        });
      }

      this.a2aBus.registerAgent(this.codeQualitySubAgent);
    }
  }

  getWorkflowIntegration(): WorkflowIntegration | undefined {
    return this.workflowIntegration;
  }

  registerMCPClient(name: string, client: MCPClient): void {
    this.executor.registerMCPClient(name, client);
  }

  registerToolMapping(toolName: string, clientName: string): void {
    this.executor.registerToolMapping(toolName, clientName);
  }

  registerTaskSkill(skill: TaskPlanningSkill): void {
    this.planner.registerTaskSkill(skill);
  }

  registerPhaseSkill(skill: PhaseInjectionSkill): void {
    this.planner.registerPhaseSkill(skill);
  }

  getPlannerSkillSnapshot(): PlannerSkillsLayerSnapshot {
    return this.planner.getSkillLayerSnapshot();
  }

  registerExecutorActionSkill(skill: ExecutorActionSkill): void {
    this.executor.registerActionSkill(skill);
  }

  getExecutorSkillSnapshot(): ExecutorSkillsLayerSnapshot {
    return this.executor.getActionSkillSnapshot();
  }

  registerFileTools(): void {
    const tools = [
      'read_file',
      'apply_patch',
      'create_file',
      'search_code',
      'list_directory',
      'get_ast',
      'rollback',
      'get_snapshots',
      'filesense_init',
      'filesense_sync',
      'filesense_summarize',
      'filesense_query',
      'filesense_check',
      'filesense_navigate',
      'filesense_sync_and_summarize',
    ];
    for (const tool of tools) {
      this.executor.registerToolMapping(tool, 'file');
    }
  }

  registerWebTools(): void {
    const tools = [
      'browser_navigate',
      'get_page_structure',
      'get_accessibility_tree',
      'get_interactive_elements',
      'browser_click',
      'browser_type',
      'browser_scroll',
      'browser_screenshot',
      'browser_wait_for_selector',
      'navigate',
      'click',
      'type',
      'scroll',
      'screenshot',
      'wait_for_selector',
      'web_fetch',
    ];
    for (const tool of tools) {
      this.executor.registerToolMapping(tool, 'web');
    }
  }

  registerShellTools(): void {
    const tools = ['run_command'];
    for (const tool of tools) {
      this.executor.registerToolMapping(tool, 'shell');
    }
  }

  registerMemoryTools(): void {
    const tools = ['rag_query'];
    for (const tool of tools) {
      this.executor.registerToolMapping(tool, 'memory');
    }
  }

  addEventListener(listener: AgentEventListener): void {
    this.eventListeners.push(listener);
  }

  removeEventListener(listener: AgentEventListener): void {
    const index = this.eventListeners.indexOf(listener);
    if (index !== -1) {
      this.eventListeners.splice(index, 1);
    }
  }

  private emit(event: AgentEvent): void {
    const displayEvent = cleanEventErrors(event);
    for (const listener of this.eventListeners) {
      try {
        listener(displayEvent);
      } catch (error) {
        this.debugError('Event listener error:', error);
      }
    }
  }

  private debugLog(...args: unknown[]): void {
    if (this.config.debug) {
      logger.debug(...args);
    }
  }

  private debugWarn(...args: unknown[]): void {
    if (this.config.debug) {
      logger.warn(...args);
    }
  }

  private debugError(...args: unknown[]): void {
    if (this.config.debug) {
      logger.error(...args);
    }
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (!signal?.aborted) return;
    const reason = signal.reason;
    if (reason instanceof Error) {
      throw reason;
    }
    throw new Error(typeof reason === 'string' ? reason : 'FrontAgent run cancelled');
  }

  private emitStatus(label: string, operation = label, detail?: string): void {
    this.emit({ type: 'status_update', label, operation, detail });
  }

  private get ragDeps() {
    return {
      config: this.config,
      executor: this.executor,
      llmService: this.llmService,
      contextManager: this.contextManager,
      debugLog: this.debugLog.bind(this),
      debugWarn: this.debugWarn.bind(this),
    };
  }

  private get phaseCheckDeps() {
    return {
      config: this.config,
      executor: this.executor,
      contextManager: this.contextManager,
      sddConfig: this.sddConfig,
      a2aBus: this.a2aBus,
      codeQualitySubAgent: this.codeQualitySubAgent,
      debugLog: this.debugLog.bind(this),
      debugWarn: this.debugWarn.bind(this),
      enqueueFactsUpdate: this.enqueueFactsUpdate.bind(this),
    };
  }

  private get memoryDeps() {
    return {
      config: this.config,
      contextManager: this.contextManager,
      memoryStore: this.memoryStore,
      debugLog: this.debugLog.bind(this),
      debugWarn: this.debugWarn.bind(this),
    };
  }

  async planOnly(
    taskDescription: string,
    options?: {
      type?: AgentTask['type'];
      relevantFiles?: string[];
      browserUrl?: string;
      signal?: AbortSignal;
    },
  ): Promise<AgentPlanResult> {
    const startTime = Date.now();
    this.factsUpdateFlusher.reset();
    this.lastAnswerGenerationError = undefined;
    this.lastLlmFailureError = undefined;

    const skillResolution = this.skillContentResolver?.resolveForTask(taskDescription);
    const resolvedTaskDescription =
      skillResolution?.sanitizedTaskDescription?.trim() || taskDescription;
    const skillContext = skillResolution?.promptContext;
    const matchedSkillNames = skillResolution?.matchedSkills.map((skill) => skill.name) ?? [];

    const task: AgentTask = {
      id: generateId('task'),
      type: options?.type ?? 'query',
      description: resolvedTaskDescription,
      context: {
        workingDirectory: this.config.projectRoot,
        relevantFiles: options?.relevantFiles,
        browserUrl: options?.browserUrl,
      },
    };

    this.emit({ type: 'task_started', task });
    this.emitStatus('初始化计划任务', '初始化计划上下文');

    try {
      this.throwIfAborted(options?.signal);
      this.currentTaskId = task.id;

      const context = this.contextManager.createContext(task, this.sddConfig);
      context.collectedContext.skillContext = skillContext;
      context.collectedContext.matchedSkillNames = matchedSkillNames;
      context.collectedContext.metadata.originalTaskDescription = taskDescription;

      this.emitStatus('加载跨会话记忆', '加载跨会话记忆');
      this.memoryStore.resetSession();
      preloadMemory(this.memoryDeps, task.id, context);

      context.collectedContext.projectInstructions = loadProjectInstructions({
        projectRoot: this.config.projectRoot,
        cwd: process.cwd(),
      });

      if (this.promptGenerator) {
        const constitutionPrompt = this.workflowIntegration?.getConstitutionPrompt();
        if (constitutionPrompt) {
          this.contextManager.addMessage(task.id, { role: 'system', content: constitutionPrompt });
        }
        this.contextManager.addMessage(task.id, {
          role: 'system',
          content: this.promptGenerator.generate(),
        });
      }

      const planningPreparation = await prepareProjectPlanningContext({
        deps: {
          executor: this.executor,
          ragDeps: this.ragDeps,
          emitStatus: this.emitStatus.bind(this),
          debugLog: this.debugLog.bind(this),
          debugWarn: this.debugWarn.bind(this),
        },
        taskId: task.id,
        taskDescription: task.description,
        projectRoot: this.config.projectRoot,
        ragEnabled: this.config.rag?.enabled !== false,
        preScanFailureLabel: '[Agent] Failed to pre-scan project structure for plan-only:',
      });

      if (this.config.rag?.enabled !== false) {
        this.emit({
          type: 'rag_retrieved',
          ...planningPreparation.ragEvent,
        });
      }

      this.emit({ type: 'planning_started' });
      this.emitStatus('生成执行计划', 'LLM 规划');

      const planResult = await this.planner.plan(
        task,
        {
          files: context.collectedContext.files,
          pageStructure: context.collectedContext.pageStructure,
          ragResults: planningPreparation.ragResults,
          projectStructure: planningPreparation.projectStructure,
          devServerPort: planningPreparation.devServerPort,
          skillContext,
          matchedSkillNames,
          memoryContext: context.collectedContext.memoryContext,
          projectInstructions: context.collectedContext.projectInstructions,
          filesense: this.config.filesense,
        },
        this.contextManager.getMessages(task.id),
      );
      this.rememberPlannerFallback(planResult.fallbackReason);

      if (planResult.needsMoreContext && planResult.contextRequests) {
        this.emitStatus('补充规划上下文', '读取更多上下文');
        await this.gatherContext(task.id, planResult.contextRequests);

        this.emitStatus('重新生成执行计划', 'LLM 重新规划');
        const retryResult = await this.planner.plan(
          task,
          {
            files: context.collectedContext.files,
            pageStructure: context.collectedContext.pageStructure,
            ragResults: context.collectedContext.ragResults,
            skillContext: context.collectedContext.skillContext,
            matchedSkillNames: context.collectedContext.matchedSkillNames,
            memoryContext: context.collectedContext.memoryContext,
            projectInstructions: context.collectedContext.projectInstructions,
            filesense: this.config.filesense,
          },
          this.contextManager.getMessages(task.id),
        );
        this.rememberPlannerFallback(retryResult.fallbackReason);

        if (!retryResult.plan) {
          throw new Error(retryResult.rejectionReason ?? '无法生成执行计划');
        }

        planResult.plan = retryResult.plan;
      }

      if (!planResult.plan) {
        throw new Error(planResult.rejectionReason ?? '无法生成执行计划');
      }

      this.contextManager.setPlan(task.id, planResult.plan);
      this.emit({ type: 'planning_completed', plan: planResult.plan });
      this.emitStatus('执行计划已生成', '计划模式完成');

      return {
        success: true,
        taskId: task.id,
        plan: planResult.plan,
        duration: Date.now() - startTime,
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.emit({ type: 'task_failed', error: errorMessage, taskId: task.id });
      return {
        success: false,
        taskId: task.id,
        error: errorMessage,
        duration: Date.now() - startTime,
      };
    } finally {
      this.emitStatus('清理计划上下文', '清理计划上下文');
      this.factsUpdateFlusher.reset();
      this.currentTaskId = undefined;
      this.contextManager.clearContext(task.id);
    }
  }

  async execute(
    taskDescription: string,
    options?: {
      type?: AgentTask['type'];
      relevantFiles?: string[];
      browserUrl?: string;
      signal?: AbortSignal;
      /** 会话恢复：跳过规划，从快照中的第一个未完成步骤继续 */
      resume?: AgentSessionSnapshot;
    },
  ): Promise<AgentExecutionResult> {
    const startTime = Date.now();
    this.factsUpdateFlusher.reset();
    this.lastAnswerGenerationError = undefined;
    this.lastLlmFailureError = undefined;
    const resume = options?.resume;
    const skillResolution = resume
      ? undefined
      : this.skillContentResolver?.resolveForTask(taskDescription);
    const resolvedTaskDescription = resume
      ? resume.taskDescription
      : skillResolution?.sanitizedTaskDescription?.trim() || taskDescription;
    const skillContext = skillResolution?.promptContext;
    const matchedSkillNames = skillResolution?.matchedSkills.map((skill) => skill.name) ?? [];

    if (matchedSkillNames.length > 0) {
      this.debugLog(`[Agent] 🎯 Matched content skills: ${matchedSkillNames.join(', ')}`);
    }

    const task: AgentTask = {
      id: generateId('task'),
      type: resume?.taskType ?? options?.type ?? 'query',
      description: resolvedTaskDescription,
      context: {
        workingDirectory: this.config.projectRoot,
        relevantFiles: resume?.relevantFiles ?? options?.relevantFiles,
        browserUrl: resume?.browserUrl ?? options?.browserUrl,
      },
    };

    this.emit({ type: 'task_started', task });
    this.emitStatus('初始化任务', '初始化运行上下文');

    try {
      this.throwIfAborted(options?.signal);
      this.currentTaskId = task.id;

      let executionPlan: ExecutionPlan;

      if (resume) {
        this.emitStatus('恢复会话快照', '恢复会话快照');
        const context = this.contextManager.createContext(task, this.sddConfig);
        if (resume.factsSnapshot) {
          this.contextManager.replaceFactsFromSnapshot(task.id, resume.factsSnapshot);
        }
        context.messages.push(...resume.messages);
        // 恢复跨步骤文件上下文：后续代码生成步骤才能看到原运行中已读取的内容
        for (const [filePath, content] of Object.entries(resume.files ?? {})) {
          context.collectedContext.files.set(filePath, content);
        }
        for (const filePath of resume.taskWrittenFiles ?? []) {
          context.collectedContext.taskWrittenFiles?.add(normalizeCollectedFilePath(filePath));
        }

        // 已完成步骤保留，running/failed 重置为 pending 以便重试
        executionPlan = {
          ...resume.plan,
          steps: resume.plan.steps.map((step) =>
            step.status === 'completed' ? step : { ...step, status: 'pending' as const },
          ),
        };
      } else {
        const setup = await prepareTaskExecutionSetup({
          task,
          originalTaskDescription: taskDescription,
          skillContext,
          matchedSkillNames,
          deps: {
            config: this.config,
            sddConfig: this.sddConfig,
            contextManager: this.contextManager,
            memoryStore: this.memoryStore,
            memoryDeps: this.memoryDeps,
            promptGenerator: this.promptGenerator,
            workflowIntegration: this.workflowIntegration,
            planningDeps: {
              executor: this.executor,
              ragDeps: this.ragDeps,
              emitStatus: this.emitStatus.bind(this),
              debugLog: this.debugLog.bind(this),
              debugWarn: this.debugWarn.bind(this),
            },
            emit: this.emit.bind(this),
            emitStatus: this.emitStatus.bind(this),
          },
        });
        const { context, planningPreparation } = setup;

        this.emit({ type: 'planning_started' });
        this.emitStatus('生成执行计划', 'LLM 规划');

        const planResult = await this.planner.plan(
          task,
          {
            files: context.collectedContext.files,
            pageStructure: context.collectedContext.pageStructure,
            ragResults: planningPreparation.ragResults,
            projectStructure: planningPreparation.projectStructure,
            devServerPort: planningPreparation.devServerPort,
            skillContext,
            matchedSkillNames,
            memoryContext: context.collectedContext.memoryContext,
            projectInstructions: context.collectedContext.projectInstructions,
            filesense: this.config.filesense,
          },
          this.contextManager.getMessages(task.id),
        );
        this.rememberPlannerFallback(planResult.fallbackReason);

        if (planResult.needsMoreContext && planResult.contextRequests) {
          this.emitStatus('补充规划上下文', '读取更多上下文');
          await this.gatherContext(task.id, planResult.contextRequests);

          this.emitStatus('重新生成执行计划', 'LLM 重新规划');
          const retryResult = await this.planner.plan(
            task,
            {
              files: context.collectedContext.files,
              pageStructure: context.collectedContext.pageStructure,
              ragResults: context.collectedContext.ragResults,
              skillContext: context.collectedContext.skillContext,
              matchedSkillNames: context.collectedContext.matchedSkillNames,
              memoryContext: context.collectedContext.memoryContext,
              projectInstructions: context.collectedContext.projectInstructions,
              filesense: this.config.filesense,
            },
            this.contextManager.getMessages(task.id),
          );
          this.rememberPlannerFallback(retryResult.fallbackReason);

          if (!retryResult.plan) {
            throw new Error(retryResult.rejectionReason ?? '无法生成执行计划');
          }

          planResult.plan = retryResult.plan;
        }

        if (!planResult.plan) {
          throw new Error(planResult.rejectionReason ?? '无法生成执行计划');
        }

        executionPlan = planResult.plan;
      }

      this.contextManager.setPlan(task.id, executionPlan);
      this.emit({ type: 'planning_completed', plan: executionPlan });
      this.emitStatus('执行计划已生成', '执行工具步骤');
      this.throwIfAborted(options?.signal);

      const validations: ValidationResult[] = [];
      const executionContext = this.contextManager.getContext(task.id);

      if (!executionContext) {
        throw new Error('Execution context not found');
      }

      this.emitStatus('执行工具步骤', '执行工具步骤');
      await this.executeSteps(task, executionPlan, executionContext, validations, options?.signal);

      this.throwIfAborted(options?.signal);

      const failedSteps = executionPlan.steps.filter((s) => s.status === 'failed');
      let success = failedSteps.length === 0;
      this.emitStatus(
        task.type === 'query' ? '生成最终回答' : '汇总执行结果',
        task.type === 'query' ? '生成最终回答' : '汇总执行结果',
      );

      let finalOutput: string | undefined;
      try {
        finalOutput = success
          ? await buildFinalOutput(
              { llmService: this.llmService, debugWarn: this.debugWarn.bind(this) },
              task,
              executionPlan.steps,
              executionContext,
            )
          : undefined;
      } catch (error) {
        this.lastAnswerGenerationError = error instanceof Error ? error.message : String(error);
      }

      const missingQueryAnswer = task.type === 'query' && !finalOutput?.trim();
      if (missingQueryAnswer) {
        success = false;
      }
      const missingAnswerCause = this.lastAnswerGenerationError ?? this.lastLlmFailureError;

      const result: AgentExecutionResult = {
        success,
        taskId: task.id,
        executedSteps: executionPlan.steps.map(cleanStepError),
        output: finalOutput,
        error: success
          ? undefined
          : missingQueryAnswer
            ? missingAnswerCause
              ? `任务未能生成最终回答：${missingAnswerCause}`
              : '任务完成了工具步骤，但未生成最终回答。'
            : failedSteps.map((s) => s.result?.error).join('; '),
        duration: Date.now() - startTime,
        validations: validations.map(cleanValidationError),
        // 无条件带出：降级过的计划不该和正常计划长得一样
        plannerFallbackReason: this.lastLlmFailureError,
      };

      this.emitStatus('任务执行完成', '准备输出结果');
      this.emit({ type: 'task_completed', result });
      return result;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.emit({ type: 'task_failed', error: errorMessage, taskId: task.id });

      return {
        success: false,
        taskId: task.id,
        executedSteps: [],
        error: errorMessage,
        duration: Date.now() - startTime,
        validations: [],
      };
    } finally {
      this.emitStatus('持久化运行记忆', '写入跨会话记忆');
      persistMemory(this.memoryDeps, task.id, task.description);

      this.emitStatus('清理运行上下文', '清理运行上下文');
      this.factsUpdateFlusher.reset();
      this.currentTaskId = undefined;
      this.contextManager.clearContext(task.id);
    }
  }

  private async executeSteps(
    task: AgentTask,
    executionPlan: ExecutionPlan,
    executionContext: NonNullable<ReturnType<ContextManager['getContext']>>,
    validations: ValidationResult[],
    signal?: AbortSignal,
  ): Promise<void> {
    const callbackDeps = {
      contextManager: this.contextManager,
      executor: this.executor,
      llmService: this.llmService,
      emit: this.emit.bind(this),
      emitStatus: this.emitStatus.bind(this),
      debugLog: this.debugLog.bind(this),
      debugWarn: this.debugWarn.bind(this),
      throwIfAborted: this.throwIfAborted.bind(this),
      phaseCheckDeps: this.phaseCheckDeps,
      subAgentConfig: this.config.subAgents,
    };
    const callbacks = createExecutionCallbacks({
      deps: callbackDeps,
      task,
      executionPlan,
      executionContext,
      validations,
      signal,
    });

    await this.executor.executeStepsWithErrorFeedback(
      executionPlan.steps,
      {
        task,
        collectedContext: {
          files: executionContext.collectedContext.files,
          ragResults: executionContext.collectedContext.ragResults,
          matchedSkillNames: executionContext.collectedContext.matchedSkillNames,
          skillContext: executionContext.collectedContext.skillContext,
          filesenseContext: executionContext.collectedContext.filesenseContext,
        },
      },
      callbacks.onStepStarted,
      callbacks.onStepComplete,
      callbacks.onPhaseStarted,
      callbacks.onPhaseError,
      callbacks.onPhaseComplete,
      signal,
    );
  }

  private async gatherContext(
    taskId: string,
    requests: Array<{ type: string; params: Record<string, unknown> }>,
  ): Promise<void> {
    await gatherRequestedContext({
      taskId,
      requests,
      executor: this.executor,
      contextManager: this.contextManager,
      ragDeps: this.ragDeps,
      debugWarn: this.debugWarn.bind(this),
    });
  }

  private rememberPlannerFallback(reason: string | undefined): void {
    if (reason && !this.lastLlmFailureError) {
      this.lastLlmFailureError = reason;
    }
  }

  private async enqueueFactsUpdate(taskId: string, update: ProjectFactsUpdate): Promise<void> {
    await this.factsUpdateFlusher.enqueue(taskId, update);
  }

  /**
   * 导出当前任务的可恢复会话快照；无运行中任务或尚未生成计划时返回 undefined
   */
  getSessionSnapshot(): AgentSessionSnapshot | undefined {
    if (!this.currentTaskId) return undefined;
    const context = this.contextManager.getContext(this.currentTaskId);
    if (!context?.plan) return undefined;

    return {
      taskId: this.currentTaskId,
      taskDescription: context.task.description,
      taskType: context.task.type,
      relevantFiles: context.task.context?.relevantFiles,
      browserUrl: context.task.context?.browserUrl,
      plan: context.plan,
      messages: [...context.messages],
      factsSnapshot: this.contextManager.exportFactsSnapshot(this.currentTaskId),
      files: Object.fromEntries(context.collectedContext.files),
      ...(context.collectedContext.taskWrittenFiles &&
      context.collectedContext.taskWrittenFiles.size > 0
        ? { taskWrittenFiles: Array.from(context.collectedContext.taskWrittenFiles) }
        : {}),
    };
  }

  getSDDConfig(): SDDConfig | undefined {
    return this.sddConfig;
  }

  updateSDDConfig(configPath: string): boolean {
    const parseResult = this.sddParser.parseFile(configPath);
    if (parseResult.success && parseResult.config) {
      this.sddConfig = parseResult.config;
      this.promptGenerator = new SDDPromptGenerator(this.sddConfig);
      this.hallucinationGuard.updateSDDConfig(this.sddConfig);
      this.planner.updateSDDConfig(this.sddConfig);
      return true;
    }
    return false;
  }

  generateSDDPrompt(): string {
    if (!this.promptGenerator) {
      return '';
    }
    return this.promptGenerator.generate();
  }
}

/**
 * 创建 FrontAgent 实例
 */
export function createAgent(config: AgentConfig): FrontAgent {
  return new FrontAgent(config);
}
