import { describe, expect, it } from 'vitest';
import {
  computeWorkspaceTreeSha256,
  createMinimalHarness,
  DEFAULT_MINIMAL_HARNESS_FLAGS,
  parseLenientFileUpdates,
} from './index.js';
import type { HarnessCoderRequest, WorkspaceFileMap } from './types.js';

describe('MinimalHarness (empirically grounded v3 spine)', () => {
  it('defaults to single-agent runtime verification (H1b) without mandatory decomposition or review', () => {
    expect(DEFAULT_MINIMAL_HARNESS_FLAGS).toEqual({
      verificationMode: 'runtime',
      maxRepairRounds: 2,
      enableScopedDecomposition: false,
      requireInterfaceContract: true,
      enableEvidenceReview: false,
      enforceDraftRollbackOnRegression: true,
    });
  });

  it('leniently recovers unlabeled single-file code fences when targetPath is known', () => {
    const unlabeledFence = [
      'Here is the updated component:',
      '```tsx',
      'export function Counter() { return <button id="inc">0</button>; }',
      '```',
    ].join('\n');

    const updates = parseLenientFileUpdates(unlabeledFence, './src/Counter.tsx');
    expect(updates).toEqual({
      'src/Counter.tsx': 'export function Counter() { return <button id="inc">0</button>; }\n',
    });
  });

  it('runs the H1b single-agent generate -> runtime probe -> repair spine with SHA-256 stage telemetry', async () => {
    const coderCalls: HarnessCoderRequest[] = [];
    const initialFiles: WorkspaceFileMap = {
      'src/App.tsx': 'export function App() { return <div>Init</div>; }\n',
    };

    const harness = createMinimalHarness({
      roles: { coder: { model: 'coder-mid-14b' } },
      coder: {
        async generate(req) {
          coderCalls.push(req);
          if (req.attempt === 0) {
            return {
              rawOutput: [
                '```tsx src/App.tsx',
                'export function App() { return <button onClick={missingHandler}>Add</button>; }',
                '```',
              ].join('\n'),
              usage: { promptTokens: 400, completionTokens: 80, cachedPromptTokens: 250 },
            };
          }
          return {
            rawOutput: [
              '```tsx src/App.tsx',
              'export function App() { return <button id="add-btn" onClick={() => {}}>Add</button>; }',
              '```',
            ].join('\n'),
            usage: { promptTokens: 460, completionTokens: 90, cachedPromptTokens: 380 },
          };
        },
      },
      probe: {
        async verify(files) {
          const appCode = files['src/App.tsx'] ?? '';
          if (appCode.includes('missingHandler')) {
            return {
              passed: false,
              mode: 'runtime',
              diagnostics: [
                {
                  source: 'runtime',
                  file: 'src/App.tsx',
                  message: 'ReferenceError: missingHandler is not defined',
                },
              ],
            };
          }
          return {
            passed: true,
            mode: 'runtime',
            diagnostics: [],
          };
        },
      },
    });

    const result = await harness.run({
      requirement: 'Render an interactive Add button without runtime errors',
      files: initialFiles,
    });

    expect(result.ok).toBe(true);
    expect(result.rolledBack).toBe(false);
    expect(coderCalls).toHaveLength(2);
    expect(coderCalls[1]?.diagnostics?.[0]?.message).toContain('missingHandler is not defined');
    expect(result.files['src/App.tsx']).toContain('id="add-btn"');
    expect(result.initialTreeSha256).toBe(computeWorkspaceTreeSha256(initialFiles));
    expect(result.finalTreeSha256).not.toBe(result.initialTreeSha256);
    expect(result.stages.map((s) => s.stage)).toEqual(['generate', 'verify', 'repair', 'verify']);
    expect(result.usage).toEqual({
      promptTokens: 860,
      completionTokens: 170,
      cachedPromptTokens: 630,
    });
  });

  it('threads live workspace files and frozen InterfaceContract when scoped decomposition is enabled', async () => {
    let sawLiveSourceInDecomposer = false;
    const seenContracts: string[][] = [];

    const harness = createMinimalHarness({
      roles: {
        coder: { model: 'coder-small-8b' },
        decomposer: { model: 'planner-small-8b' },
      },
      flags: {
        verificationMode: 'none',
        enableScopedDecomposition: true,
        requireInterfaceContract: true,
      },
      decomposer: {
        async decompose(req) {
          sawLiveSourceInDecomposer = Boolean(req.files['src/store.ts']?.includes('useTodoStore'));
          return {
            units: [
              { id: 'u1', goal: 'Export addTodo from store', targetPath: 'src/store.ts' },
              { id: 'u2', goal: 'Wire button to addTodo', targetPath: 'src/TodoForm.tsx' },
            ],
            interfaceContract: {
              frozenExports: ['useTodoStore', 'addTodo'],
              domSelectors: ['#todo-input', '#todo-submit'],
              sharedStateKeys: ['todos'],
              invariants: ['Preserve existing todo list rendering'],
            },
          };
        },
      },
      coder: {
        async generate(req) {
          seenContracts.push(req.interfaceContract?.frozenExports ?? []);
          if (req.unit.targetPath === 'src/store.ts') {
            return {
              // Unlabeled single-file fence to exercise P0 lenient recovery simultaneously
              rawOutput: '```ts\nexport const useTodoStore = () => ({ addTodo: () => {} });\n```',
            };
          }
          return {
            rawOutput:
              '```tsx\nexport const TodoForm = () => <button id="todo-submit">Save</button>;\n```',
          };
        },
      },
    });

    const result = await harness.run({
      requirement: 'Add todo submission form wired to store',
      files: { 'src/store.ts': 'export const useTodoStore = () => ({});\n' },
    });

    expect(result.ok).toBe(true);
    expect(sawLiveSourceInDecomposer).toBe(true);
    expect(seenContracts).toEqual([
      ['useTodoStore', 'addTodo'],
      ['useTodoStore', 'addTodo'],
    ]);
    expect(result.files['src/store.ts']).toContain('addTodo');
    expect(result.files['src/TodoForm.tsx']).toContain('id="todo-submit"');
  });

  it('rejects multi-unit decomposition without an InterfaceContract when requireInterfaceContract is true', async () => {
    const harness = createMinimalHarness({
      roles: { coder: { model: 'coder-small-8b' } },
      flags: {
        verificationMode: 'none',
        enableScopedDecomposition: true,
        requireInterfaceContract: true,
      },
      decomposer: {
        async decompose() {
          return {
            units: [
              { id: 'u1', goal: 'Edit A', targetPath: 'src/a.ts' },
              { id: 'u2', goal: 'Edit B', targetPath: 'src/b.ts' },
            ],
          };
        },
      },
      coder: {
        async generate() {
          return { rawOutput: '' };
        },
      },
    });

    await expect(
      harness.run({
        requirement: 'Split across files',
        files: { 'src/a.ts': 'export const a = 1;\n' },
      }),
    ).rejects.toThrow(/InterfaceContract/);
  });

  it('rolls back regressive reviewer rewrites instead of blindly overwriting a passing draft', async () => {
    let reviewerSawRequirement = '';

    const harness = createMinimalHarness({
      roles: {
        coder: { model: 'coder-mid-14b' },
        reviewer: { model: 'reviewer-mid-14b' },
      },
      flags: {
        verificationMode: 'runtime',
        enableEvidenceReview: true,
        enforceDraftRollbackOnRegression: true,
      },
      coder: {
        async generate() {
          return {
            rawOutput: [
              '```tsx src/Widget.tsx',
              'export const Widget = () => <div data-testid="healthy">OK</div>;',
              '```',
            ].join('\n'),
          };
        },
      },
      reviewer: {
        async review(req) {
          reviewerSawRequirement = req.requirement;
          return {
            approved: false,
            rationale: 'Refactored markup unconditionally',
            rawOutput: [
              '```tsx src/Widget.tsx',
              'export const Widget = () => <div data-testid="broken">{undefinedVar}</div>;',
              '```',
            ].join('\n'),
          };
        },
      },
      probe: {
        async verify(files) {
          const code = files['src/Widget.tsx'] ?? '';
          const healthy = code.includes('data-testid="healthy"') && !code.includes('undefinedVar');
          return {
            passed: healthy,
            mode: 'runtime',
            diagnostics: healthy
              ? []
              : [{ source: 'runtime', file: 'src/Widget.tsx', message: 'undefinedVar crash' }],
          };
        },
      },
    });

    const result = await harness.run({
      requirement: 'Render healthy status widget',
      files: { 'src/Widget.tsx': 'export const Widget = () => null;\n' },
    });

    expect(reviewerSawRequirement).toBe('Render healthy status widget');
    expect(result.ok).toBe(true);
    expect(result.rolledBack).toBe(true);
    expect(result.files['src/Widget.tsx']).toContain('data-testid="healthy"');
    expect(result.stages.map((s) => s.stage)).toEqual([
      'generate',
      'verify',
      'review',
      'verify',
      'rollback',
    ]);
  });
});
