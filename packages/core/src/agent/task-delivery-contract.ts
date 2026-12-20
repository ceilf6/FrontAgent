import type { AgentTask, ExecutionStep } from '@frontagent/shared';

export interface TaskDeliveryContract {
  /**
   * True when a `query` task requests an inline chat reply, pasteable snippet,
   * HTML fragment, or isolated elements without asking to write workspace files.
   */
  inlineOnly: boolean;
  /**
   * True when the final reply should emit only the requested markup/code/text
   * artifact without conversational headings, explanations, or file citations.
   */
  rawArtifactOnly: boolean;
  /**
   * True only when `git commit`, `git push`, or `gh pr` steps are allowed.
   * Non-query tasks preserve existing behavior; `query` tasks require explicit
   * user intent in the task description.
   */
  allowRepositoryManagement: boolean;
}

const INLINE_READ_ONLY_ACTIONS = new Set<string>([
  'read_file',
  'search_code',
  'list_directory',
  'get_ast',
  'web_fetch',
  'filesense_navigate',
]);

const EXPLICIT_REPO_MANAGEMENT_RE =
  /\b(?:git\s+(?:commit|push|switch\s+-c|checkout\s+-b)|gh\s+pr\b|pull\s+request|(?:open|create|submit|raise|update)\s+(?:a\s+|an\s+|the\s+)?pr\b|commit\s+(?:and\s+push|(?:the\s+|your\s+)?changes)|push\s+(?:to\s+(?:origin|remote)|(?:the\s+)?branch))\b|(?:提交(?:代码|变更|到\s*git)|推送(?:分支|到远程)|(?:创建|打开|发起|提)\s*(?:PR|Pull\s*Request))/i;

const EXPLICIT_INLINE_ONLY_RE =
  /\b(?:in\s+(?:the\s+)?(?:chat|reply|response|message)|chat(?:-|\s+)only|text\s+reply|(?:return|reply|output|respond|send|give\s+me)\s+(?:with\s+)?(?:just|only)\s+(?:the\s+|those\s+|these\s+)?(?:html|markup|code|snippet|fragment|paragraph|heading|link|anchor|(?:two|three|four|\d+\s+)?elements?)\b|by\s+themselves(?:\s+in\s+chat)?|(?:without|do\s+not|don't|avoid|no)\s+(?:creating|writing|saving|modifying|touching|adding|new)\s+(?:any\s+|a\s+|workspace\s+|project\s+)?files?)\b|(?:只在|仅在|直接在)(?:聊天|对话|回复)(?:里|中)?(?:返回|输出|给出)|不要(?:创建|新建|写入|保存|修改)(?:任何|工作区|项目)?文件/i;

const EDITABLE_TARGET_FILE_RE =
  /\b[\w./-]+\.(?:html?|tsx?|jsx?|mjs|cjs|css|scss|less|vue|svelte|json|ya?ml)\b/i;

const FILE_WRITE_VERB_RE =
  /\b(?:create|write|save|edit|modify|update|patch|overwrite)\b|(?:创建|新建|写入|保存|修改|编辑|更新)/i;

const NEGATED_FILE_OPEN_OR_WRITE_RE =
  /\bwithout\s+(?:opening|creating|writing|saving|modifying)\b/i;

const EXPLICIT_WORKSPACE_CREATION_RE =
  /\b(?:create\s+(?:a\s+|an\s+|the\s+)?(?:new\s+)?(?:file|page|app|application|project|component|flyer)|offline\s+html\s+(?:flyer|page)|write\s+(?:to|a\s+file)|save\s+(?:to|as|in\s+a\s+file))\b|(?:(?:创建|新建)(?:一个)?(?:文件|页面|项目|应用|组件)|写入文件|保存到文件)/i;

const PASTEABLE_SNIPPET_OR_ELEMENTS_RE =
  /\b(?:(?:html|markup|code|css|jsx|tsx)\s+(?:snippet|fragment)|(?:compact|small|pasteable|inline|short)\s+(?:[\w-]+\s+){0,3}(?:snippet|fragment)|snippet\s+(?:i\s+can|to)\s+paste|(?:to\s+)?paste\s+into\s+(?:an?\s+|the\s+)?(?:existing\s+)?(?:page|card|component|template)|(?:html|french|english)\s+markup\s+only|(?:revised|updated|corrected)\s+(?:[a-z]+\s+){0,2}(?:heading(?:\s+and\s+(?:intro\s+)?(?:paragraph|help\s+line))?|html\s+paragraph|paragraph)|link\s+whose\s+visible\s+(?:text|label)|clearly\s+labeled\s+pdf\s+link|(?:short|setup|maintenance|status|service|outage)\s+notice)\b|(?:可粘贴的|(?:HTML|代码|标记)\s*片段)/i;

const EXPLICIT_RAW_OUTPUT_RE =
  /\b(?:(?:return|reply|output|respond|give\s+me)\s+(?:with\s+)?(?:just|only)\s+(?:the|those|these)\b|(?:want(?:ed)?|need(?:ed)?|expect(?:ed)?)\s+only\s+(?:those|the|these)\b|(?:html|markup|snippet|fragment|elements?|paragraph)\s+only\b|by\s+themselves(?:\s+in\s+chat)?\b|no\s+(?:added\s+)?(?:copy|commentary|explanation|decoration|extra\s+text|prose)\b|without\s+(?:any\s+)?(?:commentary|explanation|extra\s+text|added\s+copy|decoration|cleaning\s+up)\b)|(?:只|仅)(?:返回|输出|给出)(?:HTML|代码|标记|片段|元素|该段落)|不要(?:任何)?(?:解释|说明|额外文字|修饰)/i;

const MARKUP_OR_NOTICE_ARTIFACT_CUE_RE =
  /\b(?:html|markup|snippet|fragment|elements?|paragraph|heading|link|lang=|(?:short|setup|maintenance|status|service|outage)\s+notice)\b|<[a-z][\w-]*/i;

export function explicitlyRequestsRepositoryManagement(description: string): boolean {
  return EXPLICIT_REPO_MANAGEMENT_RE.test(description);
}

function explicitlyRequestsWorkspaceWrite(description: string): boolean {
  if (EXPLICIT_WORKSPACE_CREATION_RE.test(description)) {
    return true;
  }

  if (
    EDITABLE_TARGET_FILE_RE.test(description) &&
    FILE_WRITE_VERB_RE.test(description) &&
    !NEGATED_FILE_OPEN_OR_WRITE_RE.test(description)
  ) {
    return true;
  }

  return false;
}

export function deriveTaskDeliveryContract(
  task: Pick<AgentTask, 'type' | 'description'>,
): TaskDeliveryContract {
  const text = task.description.trim();

  if (task.type !== 'query') {
    return {
      inlineOnly: false,
      rawArtifactOnly: false,
      allowRepositoryManagement: true,
    };
  }

  const allowRepositoryManagement = explicitlyRequestsRepositoryManagement(text);
  const explicitInline = EXPLICIT_INLINE_ONLY_RE.test(text);
  const explicitWrite = explicitlyRequestsWorkspaceWrite(text);
  const inlineOnly =
    explicitInline || (!explicitWrite && PASTEABLE_SNIPPET_OR_ELEMENTS_RE.test(text));
  const rawArtifactOnly =
    EXPLICIT_RAW_OUTPUT_RE.test(text) ||
    (inlineOnly && MARKUP_OR_NOTICE_ARTIFACT_CUE_RE.test(text));

  return {
    inlineOnly,
    rawArtifactOnly,
    allowRepositoryManagement,
  };
}

export function isRepositoryManagementStep(
  step: Pick<ExecutionStep, 'action' | 'tool' | 'phase' | 'params'>,
): boolean {
  const phase = (step.phase ?? '').toLowerCase();
  if (phase.includes('仓库管理') || phase.includes('repository') || /\brepo\b/.test(phase)) {
    return true;
  }

  const isCommandStep = step.action === 'run_command' || step.tool === 'run_command';
  if (!isCommandStep) {
    return false;
  }

  const command = typeof step.params?.command === 'string' ? step.params.command : '';
  return /\b(?:gh\s+pr\b|git\s+(?:commit|push|switch\s+-c|checkout\s+-b|add\b))/i.test(command);
}

export function isAllowedInlineReadOnlyStep(step: Pick<ExecutionStep, 'action' | 'tool'>): boolean {
  const actionAllowed = INLINE_READ_ONLY_ACTIONS.has(step.action);
  const toolAllowed = !step.tool || INLINE_READ_ONLY_ACTIONS.has(step.tool);
  return actionAllowed && toolAllowed;
}

export function enforceTaskDeliveryContractOnSteps(
  steps: ExecutionStep[],
  contract: TaskDeliveryContract,
): ExecutionStep[] {
  if (!contract.inlineOnly && contract.allowRepositoryManagement) {
    return steps;
  }

  const kept = steps.filter((step) => {
    if (!contract.allowRepositoryManagement && isRepositoryManagementStep(step)) {
      return false;
    }
    if (contract.inlineOnly && !isAllowedInlineReadOnlyStep(step)) {
      return false;
    }
    return true;
  });

  if (kept.length === steps.length) {
    return steps;
  }

  const keptIds = new Set(kept.map((step) => step.stepId));
  return kept.map((step) => ({
    ...step,
    dependencies: step.dependencies.filter((depId) => keptIds.has(depId)),
  }));
}
