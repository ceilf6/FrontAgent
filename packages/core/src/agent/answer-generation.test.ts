import type { AgentTask, ExecutionPlan } from '@frontagent/shared';
import { describe, expect, it, vi } from 'vitest';
import type { ContextManager } from '../context.js';
import { buildFinalOutput } from './answer-generation.js';

type ExecutionContext = NonNullable<ReturnType<ContextManager['getContext']>>;

function makeContext(
  overrides: Partial<ExecutionContext['collectedContext']> = {},
): ExecutionContext {
  return {
    collectedContext: {
      files: new Map<string, string>(),
      ...overrides,
    },
  } as unknown as ExecutionContext;
}

const queryTask = { id: 't1', type: 'query', description: '路由表在哪个文件？' } as AgentTask;
const noSteps: ExecutionPlan['steps'] = [];

/** 捕获送进 LLM 的 evidence 文本，断言它包含了该包含的东西 */
function makeDeps() {
  const generateText = vi.fn().mockResolvedValue('answer');
  return {
    deps: {
      llmService: { generateText },
      debugWarn: vi.fn(),
    } as unknown as Parameters<typeof buildFinalOutput>[0],
    generateText,
  };
}

describe('query answer evidence', () => {
  // filesenseContext 一路从 context-manager 传到这里，却从未被读取：
  // navigate 扫出 15 个带评分的候选路径，回答却报告「没有任何工作区证据」。
  // 与 #386/#400/#403/#388 同族——算了、传了、消费端不读（issue #415）。
  it('includes the filesense navigation result as evidence', async () => {
    const { deps, generateText } = makeDeps();

    await buildFinalOutput(
      deps,
      queryTask,
      noSteps,
      makeContext({ filesenseContext: 'src/app/routes 目录：路由定义' }),
    );

    expect(generateText).toHaveBeenCalledTimes(1);
    const prompt = JSON.stringify(generateText.mock.calls[0]?.[0]);
    expect(prompt).toContain('src/app/routes');
    // 必须标注成结构证据：候选路径证明「路径存在」，不等于读过该文件的内容
    expect(prompt).toContain('结构证据');
  });

  it('omits the section entirely when navigation did not run', async () => {
    const { deps, generateText } = makeDeps();

    await buildFinalOutput(deps, queryTask, noSteps, makeContext());

    const prompt = JSON.stringify(generateText.mock.calls[0]?.[0]);
    expect(prompt).not.toContain('目录导航结果');
  });
});

describe('search downgrade warnings', () => {
  // 只断言 searchCode 返回值里有 warning 证明不了模型能看到它：
  // in-process client 直接返回对象，core 此前只取 files/matches（#433 评审）。
  it('puts the downgrade into the evidence sent to the model', async () => {
    const { deps, generateText } = makeDeps();
    const steps = [
      {
        action: 'search_code',
        result: {
          success: true,
          output: {
            matches: [],
            warnings: [
              'pattern 看起来是 glob（src/**）——限定目录请改用 filePattern。已改用 query 搜索。',
            ],
          },
        },
      },
    ] as unknown as ExecutionPlan['steps'];

    await buildFinalOutput(deps, queryTask, steps, makeContext());

    const prompt = JSON.stringify(generateText.mock.calls[0]?.[0]);
    expect(prompt).toContain('filePattern');
    // 零命中不得被当成否定性证据——这句话必须明确出现
    expect(prompt).toContain('不能');
  });
});

describe('task-written file provenance separation', () => {
  it('separates files created or modified by the current task from pre-existing workspace files', async () => {
    const { deps, generateText } = makeDeps();
    const ctx = makeContext({
      files: new Map([
        ['src/existing.ts', 'export const real = true;'],
        ['./preview.html', '<section id="repair"><h2>Repair details</h2></section>'],
      ]),
      taskWrittenFiles: new Set(['preview.html']),
    });

    await buildFinalOutput(deps, queryTask, noSteps, ctx);

    const call = generateText.mock.calls[0]?.[0] as {
      system: string;
      messages: Array<{ content: string }>;
    };
    const userContent = call.messages[0]?.content ?? '';
    const readSectionStart = userContent.indexOf('## 已读取文件');
    const generatedSectionStart = userContent.indexOf('## 本次任务生成或修改的文件');

    expect(readSectionStart).toBeGreaterThan(-1);
    expect(generatedSectionStart).toBeGreaterThan(readSectionStart);
    expect(userContent.slice(readSectionStart, generatedSectionStart)).toContain('src/existing.ts');
    expect(userContent.slice(readSectionStart, generatedSectionStart)).not.toContain(
      'preview.html',
    );
    expect(userContent.slice(generatedSectionStart)).toContain('./preview.html');
    expect(userContent.slice(generatedSectionStart)).toContain('非既有工作区事实来源');
    expect(call.system).toContain('本次任务生成或修改的文件');
    expect(call.system).toContain('withheld');
  });

  it('detects recovery-created files via executedSteps even when not present in executionPlan.steps', async () => {
    const { deps, generateText } = makeDeps();
    const ctx = {
      collectedContext: {
        files: new Map([['preview.html', '<section id="review" hidden></section>']]),
      },
      executedSteps: [
        {
          stepId: 'recovery-1',
          action: 'create_file',
          tool: 'create_file',
          params: { path: './preview.html' },
          status: 'completed',
          result: { success: true },
        },
      ],
    } as unknown as ExecutionContext;

    await buildFinalOutput(deps, queryTask, noSteps, ctx);

    const call = generateText.mock.calls[0]?.[0] as {
      messages: Array<{ content: string }>;
    };
    const userContent = call.messages[0]?.content ?? '';
    expect(userContent).not.toContain('## 已读取文件');
    expect(userContent).toContain('## 本次任务生成或修改的文件');
    expect(userContent).toContain('preview.html');
  });

  it('does not classify a file as task-written when its write step failed', async () => {
    const { deps, generateText } = makeDeps();
    const ctx = {
      collectedContext: {
        files: new Map([['src/App.tsx', 'export const App = () => null;']]),
      },
      executedSteps: [
        {
          stepId: 'step-1',
          action: 'create_file',
          tool: 'create_file',
          params: { path: 'src/App.tsx' },
          status: 'completed',
          result: { success: false, error: 'File already exists' },
        },
      ],
    } as unknown as ExecutionContext;

    await buildFinalOutput(deps, queryTask, noSteps, ctx);

    const call = generateText.mock.calls[0]?.[0] as {
      messages: Array<{ content: string }>;
    };
    const userContent = call.messages[0]?.content ?? '';
    expect(userContent).toContain('## 已读取文件');
    expect(userContent).toContain('src/App.tsx');
    expect(userContent).not.toContain('## 本次任务生成或修改的文件');
  });
});

describe('raw snippet and language-preserving query answers (#490-#498)', () => {
  it('uses the raw-artifact responder without commentary or file citations for inline snippet requests (#490-#496)', async () => {
    const { deps, generateText } = makeDeps();
    const snippetTask = {
      id: 't-snippet',
      type: 'query',
      description:
        'Give me a revised French heading and help line, keeping lang="fr" in the markup. Return the French markup only.',
    } as AgentTask;

    await buildFinalOutput(deps, snippetTask, noSteps, makeContext());

    const call = generateText.mock.calls[0]?.[0] as {
      system: string;
      messages: Array<{ content: string }>;
    };
    expect(call.system).toContain('Output ONLY the requested HTML, markup, code snippet');
    expect(call.system).toContain('Never add a Chinese explanation');
    expect(call.system).toContain('Document Title (PDF)');
    expect(call.messages[0]?.content).toBe(snippetTask.description);
  });

  it('enforces request-language matching and unprovided-fact placeholder rules in general query answers (#497, #498)', async () => {
    const { deps, generateText } = makeDeps();
    const flyerTask = {
      id: 't-flyer',
      type: 'query',
      description:
        'Create an offline HTML flyer for a studio open day on May 8 from 1 to 4 p.m. Use placeholders for details I have not supplied.',
    } as AgentTask;

    await buildFinalOutput(deps, flyerTask, noSteps, makeContext());

    const call = generateText.mock.calls[0]?.[0] as {
      system: string;
      messages: Array<{ content: string }>;
    };
    expect(call.system).toContain('严格匹配用户提问的自然语言');
    expect(call.system).toContain('严禁把英文或法文草稿/回答切换成中文');
    expect(call.system).toContain('Open PDF');
    expect(call.system).toContain('免预约承诺');
  });
});
