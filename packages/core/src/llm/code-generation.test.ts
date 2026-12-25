import { describe, expect, it } from 'vitest';
import {
  generateCodeForFile,
  generateModifiedCode,
  parseTypeScriptErrors,
} from './code-generation.js';
import {
  CODE_MINIMALISM_DISCIPLINE,
  EXTERNAL_KNOWLEDGE_PROTOCOL,
  FACTUAL_CONTENT_DISCIPLINE,
  LANGUAGE_AND_COPY_FIDELITY_DISCIPLINE,
  SECURITY_DISCIPLINE,
} from './prompts.js';

describe.each(['create', 'modify'] as const)('%s generated source', (operation) => {
  function generate(response: string, filePath = 'a.ts') {
    const deps = {
      debugLog: () => {},
      debugWarn: () => {},
      debugError: () => {},
      generateText: async () => response,
      generateObject: async () => {
        throw new Error('Unexpected object generation');
      },
    };
    return operation === 'create'
      ? generateCodeForFile(
          { task: 'test', filePath, codeDescription: 'test', context: '', language: 'typescript' },
          deps,
        )
      : generateModifiedCode(
          { originalCode: '', changeDescription: 'test', filePath, language: 'typescript' },
          deps,
        );
  }

  it.each([
    '```ts\nexport const a = 1;\n```\n```ts\nexport const b = 2;\n```',
    'Here is the code:\n```ts\nexport const a = 1;\n```',
    '```ts\nexport const a = 1;\n```\nPlease check this implementation.',
    'export const a = 1;\n```ts\nexport const b = 2;\n```',
    '```ts\nexport const a = 1;',
  ])('rejects ambiguous or incomplete Markdown responses: %s', async (response) => {
    await expect(generate(response)).rejects.toThrow(/Markdown code fences/);
  });

  it.each(['\n', '\r\n'])('unwraps one complete fenced block with %j endings', async (eol) => {
    const code = ["'use client';", 'export const a = 1;'].join(eol);
    await expect(generate(`  \n\`\`\`typescript${eol}${code}${eol}\`\`\`\n`)).resolves.toBe(code);
  });

  it.each([
    "'use client';\nexport const a = 1;",
    '/*\n```ts\nconst example = 1;\n```\n*/\nexport const a = 1;',
    'export const a = 1; /*\n```ts\nconst example = 1;\n```\n*/',
    'export const text = "```ts";',
    'export const text = `before\n\\`\\`\\`ts\nexample\n\\`\\`\\`\nafter`;',
    'export const view = <pre>\n```ts\nexample\n```\n</pre>;',
  ])('preserves source text, including literal backticks: %s', async (code) => {
    await expect(generate(code, 'a.tsx')).resolves.toBe(code);
    await expect(generate(`\`\`\`tsx\n${code}\n\`\`\``, 'a.tsx')).resolves.toBe(code);
  });
});

describe('parseTypeScriptErrors', () => {
  it('parses standard tsc error format (parentheses)', () => {
    const steps = [
      {
        error: 'src/app.tsx(10,5): error TS2322: Type string is not assignable to type number',
        params: { command: 'npx tsc --noEmit' },
      },
    ];
    const result = parseTypeScriptErrors(steps);
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      file: 'src/app.tsx',
      line: 10,
      column: 5,
      errorCode: 'TS2322',
      message: 'Type string is not assignable to type number',
      rawError: 'src/app.tsx(10,5): error TS2322: Type string is not assignable to type number',
    });
  });

  it('parses alternative tsc error format (colons)', () => {
    const steps = [
      {
        error: 'src/utils.ts:25:3 - error TS7006: Parameter x implicitly has an any type',
        params: { command: 'npm run typecheck' },
      },
    ];
    const result = parseTypeScriptErrors(steps);
    expect(result).toHaveLength(1);
    expect(result[0].file).toBe('src/utils.ts');
    expect(result[0].line).toBe(25);
    expect(result[0].column).toBe(3);
    expect(result[0].errorCode).toBe('TS7006');
  });

  it('parses multiple errors from single step', () => {
    const steps = [
      {
        error: [
          'src/a.ts(1,1): error TS1001: first error',
          'src/b.tsx(2,3): error TS1002: second error',
        ].join('\n'),
        params: { command: 'tsc' },
      },
    ];
    const result = parseTypeScriptErrors(steps);
    expect(result).toHaveLength(2);
    expect(result[0].file).toBe('src/a.ts');
    expect(result[1].file).toBe('src/b.tsx');
  });

  it('skips non-tsc commands', () => {
    const steps = [
      {
        error: 'src/app.tsx(10,5): error TS2322: some error',
        params: { command: 'eslint .' },
      },
    ];
    expect(parseTypeScriptErrors(steps)).toEqual([]);
  });

  it('returns empty array for no errors', () => {
    const steps = [
      {
        error: 'Compilation successful',
        params: { command: 'tsc --noEmit' },
      },
    ];
    expect(parseTypeScriptErrors(steps)).toEqual([]);
  });

  it('returns empty array for empty input', () => {
    expect(parseTypeScriptErrors([])).toEqual([]);
  });

  it('handles steps with typecheck command', () => {
    const steps = [
      {
        error: 'src/index.ts(1,1): error TS2304: Cannot find name foo',
        params: { command: 'pnpm typecheck' },
      },
    ];
    expect(parseTypeScriptErrors(steps)).toHaveLength(1);
  });
});

// The two system prompts below are constructed as local `system` strings inside the
// generate* functions and never returned. These tests reveal them by capturing the
// `system` argument passed to the mocked `generateText` dependency, then asserting the
// external-knowledge discipline is present, mirroring how iteration 17 covered the
// planner prompts for the same protocol.
describe('code-generation system prompts', () => {
  const PROTOCOL_KEY_PHRASES = [
    '不熟悉',
    '版本特定',
    '最近才出现',
    'web_fetch',
    '权威来源',
    '无需 web_fetch',
    '已经熟知且稳定',
  ];

  // Security-engineering discipline (Issue #365): the codegen prompts must also
  // carry the SECURITY_DISCIPLINE so generated/modified frontend code avoids the
  // common vulnerability classes, plus the reverse constraint that guards against
  // over-engineering security for trivial UI.
  const SECURITY_KEY_PHRASES = [
    'XSS',
    'dangerouslySetInnerHTML',
    '注入',
    '密钥',
    'eval',
    '立即修正',
    '与应用面相称',
  ];

  // Code-minimalism / anti-gold-plating discipline (Issue #367): each of the four
  // disciplines maps to a distinct anchor phrase so prompt-copy tweaks don't make
  // these assertions over-fragile (per the #367 repo-guard suggestion).
  const MINIMALISM_KEY_PHRASES = [
    '过早的抽象', // ① no speculative abstraction
    '系统边界', // ② only validate at system boundaries
    '默认不写注释', // ③ minimal comments
    '顺手改进', // ④ no scope creep
  ];

  function makeDeps(captureSystem: { value?: string }) {
    return {
      debugLog: () => {},
      debugWarn: () => {},
      debugError: () => {},
      generateText: async (options: { system?: string }) => {
        captureSystem.value = options.system;
        return 'export const placeholder = 1;';
      },
      // generateObject is unused by generateCodeForFile / generateModifiedCode.
      generateObject: async () => {
        throw new Error('generateObject should not be called here');
      },
    };
  }

  it('generateCodeForFile injects EXTERNAL_KNOWLEDGE_PROTOCOL into its system prompt', async () => {
    const captured: { value?: string } = {};
    await generateCodeForFile(
      {
        task: 'add a chart',
        filePath: 'src/chart.tsx',
        codeDescription: 'render a bar chart',
        context: '',
        language: 'typescript',
      },
      makeDeps(captured),
    );

    const system = captured.value ?? '';
    expect(system).toContain(EXTERNAL_KNOWLEDGE_PROTOCOL);
    for (const phrase of PROTOCOL_KEY_PHRASES) {
      expect(system).toContain(phrase);
    }
  });

  it('generateModifiedCode injects EXTERNAL_KNOWLEDGE_PROTOCOL into its system prompt', async () => {
    const captured: { value?: string } = {};
    await generateModifiedCode(
      {
        originalCode: 'export const a = 1;',
        changeDescription: 'rename to b',
        filePath: 'src/util.ts',
        language: 'typescript',
      },
      makeDeps(captured),
    );

    const system = captured.value ?? '';
    expect(system).toContain(EXTERNAL_KNOWLEDGE_PROTOCOL);
    for (const phrase of PROTOCOL_KEY_PHRASES) {
      expect(system).toContain(phrase);
    }
  });

  it('generateCodeForFile injects SECURITY_DISCIPLINE into its system prompt', async () => {
    const captured: { value?: string } = {};
    await generateCodeForFile(
      {
        task: 'add a comment box',
        filePath: 'src/Comments.tsx',
        codeDescription: 'render user-submitted comments',
        context: '',
        language: 'typescript',
      },
      makeDeps(captured),
    );

    const system = captured.value ?? '';
    expect(system).toContain(SECURITY_DISCIPLINE);
    for (const phrase of SECURITY_KEY_PHRASES) {
      expect(system).toContain(phrase);
    }
  });

  it('generateModifiedCode injects SECURITY_DISCIPLINE into its system prompt', async () => {
    const captured: { value?: string } = {};
    await generateModifiedCode(
      {
        originalCode: 'export const a = 1;',
        changeDescription: 'render an external url',
        filePath: 'src/util.ts',
        language: 'typescript',
      },
      makeDeps(captured),
    );

    const system = captured.value ?? '';
    expect(system).toContain(SECURITY_DISCIPLINE);
    for (const phrase of SECURITY_KEY_PHRASES) {
      expect(system).toContain(phrase);
    }
  });

  it('generateCodeForFile injects CODE_MINIMALISM_DISCIPLINE into its system prompt', async () => {
    const captured: { value?: string } = {};
    await generateCodeForFile(
      {
        task: 'add a small util',
        filePath: 'src/util.ts',
        codeDescription: 'format a date',
        context: '',
        language: 'typescript',
      },
      makeDeps(captured),
    );

    const system = captured.value ?? '';
    expect(system).toContain(CODE_MINIMALISM_DISCIPLINE);
    for (const phrase of MINIMALISM_KEY_PHRASES) {
      expect(system).toContain(phrase);
    }
  });

  it('generateModifiedCode injects CODE_MINIMALISM_DISCIPLINE into its system prompt', async () => {
    const captured: { value?: string } = {};
    await generateModifiedCode(
      {
        originalCode: 'export const a = 1;',
        changeDescription: 'add a field',
        filePath: 'src/util.ts',
        language: 'typescript',
      },
      makeDeps(captured),
    );

    const system = captured.value ?? '';
    expect(system).toContain(CODE_MINIMALISM_DISCIPLINE);
    for (const phrase of MINIMALISM_KEY_PHRASES) {
      expect(system).toContain(phrase);
    }
  });

  const FACTUAL_KEY_PHRASES = ['不编造真实感业务事实', '中性占位', 'withheld', '按用户要求填充'];

  it('generateCodeForFile forwards original task requirements and injects FACTUAL_CONTENT_DISCIPLINE', async () => {
    const captured: { value?: string } = {};
    const task =
      'The short record below has all material for this task. Review details are withheld until user proceeds.';
    await generateCodeForFile(
      {
        task,
        filePath: 'preview.html',
        codeDescription: 'render three preview sections',
        context: '',
        language: 'html',
      },
      makeDeps(captured),
    );

    const system = captured.value ?? '';
    expect(system).toContain(task);
    expect(system).toContain(FACTUAL_CONTENT_DISCIPLINE);
    for (const phrase of FACTUAL_KEY_PHRASES) {
      expect(system).toContain(phrase);
    }
  });

  it('generateModifiedCode injects FACTUAL_CONTENT_DISCIPLINE into its system prompt', async () => {
    const captured: { value?: string } = {};
    await generateModifiedCode(
      {
        task: 'Update only the French heading and keep lang="fr".',
        originalCode: '<section id="review"></section>',
        changeDescription: 'keep review details hidden until user proceeds',
        filePath: 'preview.html',
        language: 'html',
      },
      makeDeps(captured),
    );

    const system = captured.value ?? '';
    expect(system).toContain('Update only the French heading and keep lang="fr".');
    expect(system).toContain(FACTUAL_CONTENT_DISCIPLINE);
    expect(system).toContain(LANGUAGE_AND_COPY_FIDELITY_DISCIPLINE);
    expect(system).toContain('no booking required');
    expect(system).toContain('Open PDF');
    for (const phrase of FACTUAL_KEY_PHRASES) {
      expect(system).toContain(phrase);
    }
  });
});
