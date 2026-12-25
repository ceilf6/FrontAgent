import { DEFAULT_LLM_MAX_TOKENS, DEFAULT_LLM_TEMPERATURE } from '@frontagent/shared';
import {
  applyWorkspaceUpdates,
  cloneWorkspaceSnapshot,
  computeWorkspaceTreeSha256,
  parseLenientFileUpdates,
} from './snapshot.js';
import type {
  HarnessCoderResponse,
  HarnessFeatureFlags,
  HarnessRoleSlot,
  HarnessStageKind,
  HarnessTokenUsage,
  InterfaceContract,
  MinimalHarnessConfig,
  MinimalHarnessRunInput,
  MinimalHarnessRunResult,
  MinimalHarnessUsageSummary,
  ScopedWorkUnit,
  StageTelemetryRecord,
  VerificationProbeResult,
  WorkspaceFileMap,
} from './types.js';

export const DEFAULT_MINIMAL_HARNESS_FLAGS: Readonly<HarnessFeatureFlags> = Object.freeze({
  verificationMode: 'runtime',
  maxRepairRounds: 2,
  enableScopedDecomposition: false,
  requireInterfaceContract: true,
  enableEvidenceReview: false,
  enforceDraftRollbackOnRegression: true,
});

export class MinimalHarness {
  private readonly config: MinimalHarnessConfig;
  private readonly flags: HarnessFeatureFlags;

  constructor(config: MinimalHarnessConfig) {
    this.config = config;
    this.flags = {
      ...DEFAULT_MINIMAL_HARNESS_FLAGS,
      ...config.flags,
    };
  }

  getFeatureFlags(): Readonly<HarnessFeatureFlags> {
    return this.flags;
  }

  async run(input: MinimalHarnessRunInput): Promise<MinimalHarnessRunResult> {
    let currentFiles = cloneWorkspaceSnapshot(input.files);
    const initialTreeSha256 = computeWorkspaceTreeSha256(currentFiles);
    const stages: StageTelemetryRecord[] = [];
    let interfaceContract: InterfaceContract | undefined;
    let rolledBack = false;

    const coderRole = withRoleDefaults(this.config.roles.coder);

    // 1. Optional source-grounded decomposition (opt-in switch for small-model long-context regime)
    let units: ScopedWorkUnit[] = [
      {
        id: 'main',
        goal: input.requirement,
        targetPath: input.targetPath,
      },
    ];

    if (this.flags.enableScopedDecomposition && this.config.decomposer) {
      const decomposerRole = withRoleDefaults(
        this.config.roles.decomposer ?? this.config.roles.coder,
      );
      const startTime = Date.now();
      const inputHash = computeWorkspaceTreeSha256(currentFiles);
      const decomposed = await this.config.decomposer.decompose({
        requirement: input.requirement,
        files: cloneWorkspaceSnapshot(currentFiles),
        role: decomposerRole,
      });

      if (
        this.flags.requireInterfaceContract &&
        decomposed.units.length > 1 &&
        !hasNonEmptyInterfaceContract(decomposed.interfaceContract)
      ) {
        throw new Error(
          'MinimalHarness: multi-unit scoped decomposition requires a non-empty InterfaceContract.',
        );
      }

      if (decomposed.units.length > 0) {
        units = decomposed.units;
      }
      interfaceContract = decomposed.interfaceContract;
      recordStage(stages, {
        stage: 'decompose',
        attempt: 0,
        roleModel: decomposerRole.model,
        inputTreeSha256: inputHash,
        outputTreeSha256: inputHash,
        usage: decomposed.usage,
        durationMs: Date.now() - startTime,
        note: `units=${units.length}`,
      });
    }

    // 2. Initial generation across work units
    for (const unit of units) {
      const startTime = Date.now();
      const beforeHash = computeWorkspaceTreeSha256(currentFiles);
      const response = await this.config.coder.generate({
        requirement: input.requirement,
        files: cloneWorkspaceSnapshot(currentFiles),
        role: coderRole,
        unit,
        interfaceContract,
        attempt: 0,
      });
      const updates = extractResponseUpdates(response, unit.targetPath ?? input.targetPath);
      currentFiles = applyWorkspaceUpdates(currentFiles, updates);
      const afterHash = computeWorkspaceTreeSha256(currentFiles);

      recordStage(stages, {
        stage: 'generate',
        attempt: 0,
        roleModel: coderRole.model,
        inputTreeSha256: beforeHash,
        outputTreeSha256: afterHash,
        usage: response.usage,
        durationMs: Date.now() - startTime,
        note: `unit=${unit.id}`,
      });
    }

    // 3. Deterministic static/runtime probe + bounded repair loop (H1a / H1b spine)
    const activeProbe = this.flags.verificationMode !== 'none' ? this.config.probe : undefined;
    const probeMode =
      this.flags.verificationMode !== 'none' ? this.flags.verificationMode : undefined;

    let latestProbe: VerificationProbeResult | undefined;
    let bestSnapshot = cloneWorkspaceSnapshot(currentFiles);
    let bestProbe: VerificationProbeResult | undefined;

    if (activeProbe && probeMode) {
      latestProbe = await runProbeStage(activeProbe, probeMode, currentFiles, stages, 0);
      bestSnapshot = cloneWorkspaceSnapshot(currentFiles);
      bestProbe = latestProbe;

      let repairAttempt = 0;
      while (!latestProbe.passed && repairAttempt < this.flags.maxRepairRounds) {
        repairAttempt += 1;
        const startTime = Date.now();
        const beforeHash = computeWorkspaceTreeSha256(currentFiles);
        const repairUnit: ScopedWorkUnit = {
          id: 'repair',
          goal: input.requirement,
          targetPath: units.length === 1 ? (units[0]?.targetPath ?? input.targetPath) : undefined,
        };
        const repairResponse = await this.config.coder.generate({
          requirement: input.requirement,
          files: cloneWorkspaceSnapshot(currentFiles),
          role: coderRole,
          unit: repairUnit,
          interfaceContract,
          diagnostics: latestProbe.diagnostics,
          attempt: repairAttempt,
        });
        const updates = extractResponseUpdates(repairResponse, repairUnit.targetPath);
        currentFiles = applyWorkspaceUpdates(currentFiles, updates);
        const afterHash = computeWorkspaceTreeSha256(currentFiles);

        recordStage(stages, {
          stage: 'repair',
          attempt: repairAttempt,
          roleModel: coderRole.model,
          inputTreeSha256: beforeHash,
          outputTreeSha256: afterHash,
          usage: repairResponse.usage,
          durationMs: Date.now() - startTime,
        });

        latestProbe = await runProbeStage(
          activeProbe,
          probeMode,
          currentFiles,
          stages,
          repairAttempt,
        );

        if (!bestProbe || compareProbeHealth(latestProbe, bestProbe) >= 0) {
          bestProbe = latestProbe;
          bestSnapshot = cloneWorkspaceSnapshot(currentFiles);
        }
      }

      if (
        this.flags.enforceDraftRollbackOnRegression &&
        bestProbe &&
        latestProbe &&
        compareProbeHealth(latestProbe, bestProbe) < 0
      ) {
        const regressedHash = computeWorkspaceTreeSha256(currentFiles);
        currentFiles = cloneWorkspaceSnapshot(bestSnapshot);
        latestProbe = bestProbe;
        rolledBack = true;
        recordStage(stages, {
          stage: 'rollback',
          attempt: repairAttempt,
          roleModel: 'harness:arbitrator',
          inputTreeSha256: regressedHash,
          outputTreeSha256: computeWorkspaceTreeSha256(currentFiles),
          probePassed: bestProbe.passed,
          durationMs: 0,
          note: 'restored healthier pre-regression repair snapshot',
        });
      }
    }

    // 4. Optional 1-round evidence-arbitrated review with draft rollback protection
    if (this.flags.enableEvidenceReview && this.config.reviewer) {
      const reviewerRole = withRoleDefaults(this.config.roles.reviewer ?? this.config.roles.coder);
      const preReviewSnapshot = cloneWorkspaceSnapshot(currentFiles);
      const preReviewProbe = latestProbe;
      const beforeHash = computeWorkspaceTreeSha256(currentFiles);
      const startTime = Date.now();

      const reviewResponse = await this.config.reviewer.review({
        requirement: input.requirement,
        files: cloneWorkspaceSnapshot(currentFiles),
        role: reviewerRole,
        interfaceContract,
        latestProbe,
      });

      const reviewUpdates = extractResponseUpdates(
        {
          files: reviewResponse.files,
          rawOutput: reviewResponse.rawOutput,
        },
        units.length === 1 ? (units[0]?.targetPath ?? input.targetPath) : undefined,
      );
      const hasCandidateEdits = !reviewResponse.approved && Object.keys(reviewUpdates).length > 0;
      const candidateFiles = hasCandidateEdits
        ? applyWorkspaceUpdates(currentFiles, reviewUpdates)
        : currentFiles;
      const candidateHash = computeWorkspaceTreeSha256(candidateFiles);

      recordStage(stages, {
        stage: 'review',
        attempt: 1,
        roleModel: reviewerRole.model,
        inputTreeSha256: beforeHash,
        outputTreeSha256: candidateHash,
        usage: reviewResponse.usage,
        durationMs: Date.now() - startTime,
        note: reviewResponse.approved ? 'approved' : 'candidate-rewrite',
      });

      if (hasCandidateEdits) {
        currentFiles = candidateFiles;
        if (activeProbe && probeMode) {
          const postReviewProbe = await runProbeStage(
            activeProbe,
            probeMode,
            currentFiles,
            stages,
            this.flags.maxRepairRounds + 1,
          );

          if (
            this.flags.enforceDraftRollbackOnRegression &&
            preReviewProbe &&
            compareProbeHealth(postReviewProbe, preReviewProbe) < 0
          ) {
            currentFiles = preReviewSnapshot;
            latestProbe = preReviewProbe;
            rolledBack = true;
            recordStage(stages, {
              stage: 'rollback',
              attempt: 1,
              roleModel: 'harness:arbitrator',
              inputTreeSha256: candidateHash,
              outputTreeSha256: beforeHash,
              probePassed: preReviewProbe.passed,
              durationMs: 0,
              note: 'rejected regressive review rewrite in favor of verified draft',
            });
          } else {
            latestProbe = postReviewProbe;
          }
        }
      }
    }

    const finalTreeSha256 = computeWorkspaceTreeSha256(currentFiles);
    const usage = summarizeUsage(stages);
    const ok = latestProbe ? latestProbe.passed : finalTreeSha256 !== initialTreeSha256;

    return {
      ok,
      files: currentFiles,
      initialTreeSha256,
      finalTreeSha256,
      probe: latestProbe,
      interfaceContract,
      stages,
      usage,
      rolledBack,
    };
  }
}

export function createMinimalHarness(config: MinimalHarnessConfig): MinimalHarness {
  return new MinimalHarness(config);
}

function withRoleDefaults(role: HarnessRoleSlot): HarnessRoleSlot {
  return {
    temperature: DEFAULT_LLM_TEMPERATURE,
    maxTokens: DEFAULT_LLM_MAX_TOKENS,
    ...role,
  };
}

function extractResponseUpdates(
  response: Pick<HarnessCoderResponse, 'files' | 'rawOutput'>,
  fallbackTargetPath?: string,
): WorkspaceFileMap {
  if (response.files && Object.keys(response.files).length > 0) {
    return cloneWorkspaceSnapshot(response.files);
  }
  return parseLenientFileUpdates(response.rawOutput, fallbackTargetPath);
}

function hasNonEmptyInterfaceContract(contract: InterfaceContract | undefined): boolean {
  if (!contract) return false;
  return (
    contract.frozenExports.length > 0 ||
    contract.domSelectors.length > 0 ||
    contract.sharedStateKeys.length > 0 ||
    contract.invariants.length > 0
  );
}

async function runProbeStage(
  probe: NonNullable<MinimalHarnessConfig['probe']>,
  mode: Exclude<HarnessFeatureFlags['verificationMode'], 'none'>,
  files: WorkspaceFileMap,
  stages: StageTelemetryRecord[],
  attempt: number,
): Promise<VerificationProbeResult> {
  const startTime = Date.now();
  const snapshotHash = computeWorkspaceTreeSha256(files);
  const verdict = await probe.verify(cloneWorkspaceSnapshot(files), mode);
  recordStage(stages, {
    stage: 'verify',
    attempt,
    roleModel: `probe:${mode}`,
    inputTreeSha256: snapshotHash,
    outputTreeSha256: snapshotHash,
    probePassed: verdict.passed,
    durationMs: Date.now() - startTime,
    note: `diagnostics=${verdict.diagnostics.length}`,
  });
  return verdict;
}

/**
 * Returns > 0 when `candidate` is healthier than `baseline`, 0 on tie, < 0 on regression.
 */
export function compareProbeHealth(
  candidate: VerificationProbeResult,
  baseline: VerificationProbeResult,
): number {
  if (candidate.passed !== baseline.passed) {
    return candidate.passed ? 1 : -1;
  }
  if (
    typeof candidate.passedChecks === 'number' &&
    typeof baseline.passedChecks === 'number' &&
    candidate.passedChecks !== baseline.passedChecks
  ) {
    return candidate.passedChecks - baseline.passedChecks;
  }
  return baseline.diagnostics.length - candidate.diagnostics.length;
}

interface RecordStageInput {
  stage: HarnessStageKind;
  attempt: number;
  roleModel: string;
  inputTreeSha256: string;
  outputTreeSha256: string;
  probePassed?: boolean;
  usage?: Partial<HarnessTokenUsage>;
  durationMs: number;
  note?: string;
}

function recordStage(stages: StageTelemetryRecord[], input: RecordStageInput): void {
  stages.push({
    stage: input.stage,
    attempt: input.attempt,
    roleModel: input.roleModel,
    inputTreeSha256: input.inputTreeSha256,
    outputTreeSha256: input.outputTreeSha256,
    probePassed: input.probePassed,
    promptTokens: input.usage?.promptTokens ?? 0,
    completionTokens: input.usage?.completionTokens ?? 0,
    cachedPromptTokens: input.usage?.cachedPromptTokens ?? 0,
    durationMs: input.durationMs,
    note: input.note,
  });
}

function summarizeUsage(stages: StageTelemetryRecord[]): MinimalHarnessUsageSummary {
  let promptTokens = 0;
  let completionTokens = 0;
  let cachedPromptTokens = 0;
  for (const stage of stages) {
    promptTokens += stage.promptTokens;
    completionTokens += stage.completionTokens;
    cachedPromptTokens += stage.cachedPromptTokens;
  }
  return { promptTokens, completionTokens, cachedPromptTokens };
}
