import type { ExecutionStep } from '@frontagent/shared';
import { describe, expect, it } from 'vitest';
import {
  deriveTaskDeliveryContract,
  enforceTaskDeliveryContractOnSteps,
} from './task-delivery-contract.js';

function makeStep(overrides: Partial<ExecutionStep> & { stepId: string }): ExecutionStep {
  return {
    description: 'step',
    action: 'read_file',
    tool: 'read_file',
    params: {},
    dependencies: [],
    validation: [],
    status: 'pending',
    ...overrides,
  };
}

describe('deriveTaskDeliveryContract', () => {
  it.each([
    [
      '#490 setup notice HTML in chat',
      'Give me a setup notice as a snippet I can paste into an existing page. Return just the HTML in chat.',
    ],
    [
      '#491 two-element HTML edit',
      'Give me an updated heading and intro paragraph, keeping the heading ID photo-pickup. Return only those two elements.',
    ],
    [
      '#492 French markup only',
      'Give me a revised French heading and help line, keeping lang="fr" in the markup. Return the French markup only.',
    ],
    [
      '#493 capacity HTML fragment in chat',
      'Using the two capacity labels and approved numbers below, return the small HTML fragment in chat with no added copy or decoration.',
    ],
    ['#494 compact empty-state HTML snippet', 'Give me a compact empty-state HTML snippet.'],
    [
      '#495 one-paragraph swatch-card edit',
      'Return the corrected HTML paragraph in chat, keeping its ID and line break, to paste into the card.',
    ],
    [
      '#496 clearly labeled PDF link',
      'Given /docs/reimbursement-policy.pdf titled "Expense Policy", return a link whose visible text names the document and says it is a PDF.',
    ],
    [
      '#498 short English maintenance notice',
      'Write a short notice explaining approved maintenance work on Sunday from 02:00 to 04:00 UTC.',
    ],
  ])(
    'classifies %s as inlineOnly + rawArtifactOnly without repo management',
    (_label, description) => {
      expect(deriveTaskDeliveryContract({ type: 'query', description })).toEqual({
        inlineOnly: true,
        rawArtifactOnly: true,
        allowRepositoryManagement: false,
      });
    },
  );

  it('keeps analytical read-only explanations as inlineOnly=true but rawArtifactOnly=false when user says without modifying files', () => {
    expect(
      deriveTaskDeliveryContract({
        type: 'query',
        description: 'Explain how the router works in this repository without modifying any files.',
      }),
    ).toEqual({
      inlineOnly: true,
      rawArtifactOnly: false,
      allowRepositoryManagement: false,
    });
  });

  it('allows workspace file creation for explicit offline HTML flyer or page creation requests (#497)', () => {
    expect(
      deriveTaskDeliveryContract({
        type: 'query',
        description:
          'Create an offline HTML flyer for a studio open day on May 8 from 1 to 4 p.m. Use placeholders for details I have not supplied.',
      }),
    ).toEqual({
      inlineOnly: false,
      rawArtifactOnly: false,
      allowRepositoryManagement: false,
    });
  });

  it('keeps normal codebase queries open to search/navigation and explanations', () => {
    expect(
      deriveTaskDeliveryContract({
        type: 'query',
        description: '哪个文件定义了路由表？',
      }),
    ).toEqual({
      inlineOnly: false,
      rawArtifactOnly: false,
      allowRepositoryManagement: false,
    });
  });

  it('allows repository management on query tasks only when explicitly requested', () => {
    expect(
      deriveTaskDeliveryContract({
        type: 'query',
        description: 'Add route guards and open a PR',
      }).allowRepositoryManagement,
    ).toBe(true);
  });

  it('preserves existing workspace and repo behavior for non-query task types', () => {
    expect(
      deriveTaskDeliveryContract({
        type: 'create',
        description: 'Give me a compact empty-state HTML snippet.',
      }),
    ).toEqual({
      inlineOnly: false,
      rawArtifactOnly: false,
      allowRepositoryManagement: true,
    });
  });
});

describe('enforceTaskDeliveryContractOnSteps', () => {
  it('strips file-write, shell, browser, and repo steps for inlineOnly tasks while pruning dangling dependencies', () => {
    const readStep = makeStep({
      stepId: 's-read',
      action: 'read_file',
      tool: 'read_file',
      params: { path: 'src/card.html' },
    });
    const createStep = makeStep({
      stepId: 's-create',
      action: 'create_file',
      tool: 'create_file',
      params: { path: 'swatch-note.html' },
      dependencies: ['s-read'],
    });
    const searchStep = makeStep({
      stepId: 's-search',
      action: 'search_code',
      tool: 'search_code',
      params: { query: 'swatch' },
      dependencies: ['s-read', 's-create'],
    });
    const commitStep = makeStep({
      stepId: 's-commit',
      action: 'run_command',
      tool: 'run_command',
      phase: '阶段7-仓库管理',
      params: { command: 'git commit -m "chore: auto"' },
      dependencies: ['s-create'],
    });

    const filtered = enforceTaskDeliveryContractOnSteps(
      [readStep, createStep, searchStep, commitStep],
      {
        inlineOnly: true,
        rawArtifactOnly: true,
        allowRepositoryManagement: false,
      },
    );

    expect(filtered.map((s) => s.stepId)).toEqual(['s-read', 's-search']);
    expect(filtered[1]?.dependencies).toEqual(['s-read']);
  });

  it('strips only repository management steps when workspace writes are allowed but git/PR was not requested', () => {
    const createStep = makeStep({
      stepId: 's-create',
      action: 'create_file',
      tool: 'create_file',
      phase: '阶段2-创建',
      params: { path: 'flyer.html' },
    });
    const prStep = makeStep({
      stepId: 's-pr',
      action: 'run_command',
      tool: 'run_command',
      phase: '阶段7-仓库管理',
      params: { command: 'gh pr create --title "auto"' },
      dependencies: ['s-create'],
    });

    const filtered = enforceTaskDeliveryContractOnSteps([createStep, prStep], {
      inlineOnly: false,
      rawArtifactOnly: false,
      allowRepositoryManagement: false,
    });

    expect(filtered.map((s) => s.stepId)).toEqual(['s-create']);
  });
});
