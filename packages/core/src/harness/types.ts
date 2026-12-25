/**
 * Minimal Empirical Agent Harness - Contract & Telemetry Types
 *
 * Preliminary ground-up spine tracked in ceilf6/FrontAgent#500 and informed by
 * Stage-1 empirical findings in https://github.com/ceilf6/paper.
 */

export type HarnessVerificationMode = 'none' | 'static' | 'runtime';

export interface HarnessFeatureFlags {
  /**
   * Objective verification depth:
   * - 'none'    (L0): direct generation without probe loop
   * - 'static'  (H1a): syntax / type / build verification loop
   * - 'runtime' (H1b): static + headless-browser runtime console/DOM probe loop
   */
  verificationMode: HarnessVerificationMode;
  /** Maximum deterministic repair rounds after initial generation. */
  maxRepairRounds: number;
  /** Opt-in source-grounded decomposition (primarily for small-model long-context regimes). */
  enableScopedDecomposition: boolean;
  /** Require a non-empty cross-file interface contract when decomposing into multiple units. */
  requireInterfaceContract: boolean;
  /** Opt-in single-round requirement-aware review arbitrated by objective probes. */
  enableEvidenceReview: boolean;
  /** Never allow a failed repair or review rewrite to overwrite a healthier snapshot. */
  enforceDraftRollbackOnRegression: boolean;
}

export interface HarnessRoleSlot {
  model: string;
  systemInstruction?: string;
  temperature?: number;
  maxTokens?: number;
}

export interface HarnessRoleSlots {
  coder: HarnessRoleSlot;
  decomposer?: HarnessRoleSlot;
  reviewer?: HarnessRoleSlot;
}

export interface InterfaceContract {
  frozenExports: string[];
  domSelectors: string[];
  sharedStateKeys: string[];
  invariants: string[];
}

export type WorkspaceFileMap = Record<string, string>;

export interface ScopedWorkUnit {
  id: string;
  goal: string;
  /** Optional primary target file enabling lenient single-fence extraction. */
  targetPath?: string;
  contextPaths?: string[];
}

export interface VerificationDiagnostic {
  source: 'syntax' | 'typecheck' | 'build' | 'console' | 'runtime';
  message: string;
  file?: string;
  line?: number;
}

export interface VerificationProbeResult {
  passed: boolean;
  mode: Exclude<HarnessVerificationMode, 'none'>;
  diagnostics: VerificationDiagnostic[];
  passedChecks?: number;
  totalChecks?: number;
}

export interface HarnessTokenUsage {
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens?: number;
}

export type HarnessStageKind =
  | 'decompose'
  | 'generate'
  | 'verify'
  | 'repair'
  | 'review'
  | 'rollback';

export interface StageTelemetryRecord {
  stage: HarnessStageKind;
  attempt: number;
  roleModel: string;
  inputTreeSha256: string;
  outputTreeSha256: string;
  probePassed?: boolean;
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens: number;
  durationMs: number;
  note?: string;
}

export interface HarnessCoderRequest {
  requirement: string;
  files: WorkspaceFileMap;
  role: HarnessRoleSlot;
  unit: ScopedWorkUnit;
  interfaceContract?: InterfaceContract;
  diagnostics?: VerificationDiagnostic[];
  attempt: number;
}

export interface HarnessCoderResponse {
  /** Raw model text (fenced or unfenced); parsed leniently when `files` is omitted. */
  rawOutput?: string;
  /** Optional pre-structured file map from tool-calling adapters. */
  files?: WorkspaceFileMap;
  usage?: Partial<HarnessTokenUsage>;
}

export interface HarnessDecomposerRequest {
  requirement: string;
  /** Live source snapshot so task splitting is never source-blind. */
  files: WorkspaceFileMap;
  role: HarnessRoleSlot;
}

export interface HarnessDecomposerResponse {
  units: ScopedWorkUnit[];
  interfaceContract?: InterfaceContract;
  usage?: Partial<HarnessTokenUsage>;
}

export interface HarnessReviewerRequest {
  /** Full user requirement so review is never requirement-blind. */
  requirement: string;
  files: WorkspaceFileMap;
  role: HarnessRoleSlot;
  interfaceContract?: InterfaceContract;
  latestProbe?: VerificationProbeResult;
}

export interface HarnessReviewerResponse {
  approved: boolean;
  rationale?: string;
  rawOutput?: string;
  files?: WorkspaceFileMap;
  usage?: Partial<HarnessTokenUsage>;
}

export interface HarnessCoderPort {
  generate(request: HarnessCoderRequest): Promise<HarnessCoderResponse>;
}

export interface HarnessProbePort {
  verify(
    files: WorkspaceFileMap,
    mode: Exclude<HarnessVerificationMode, 'none'>,
  ): Promise<VerificationProbeResult>;
}

export interface HarnessDecomposerPort {
  decompose(request: HarnessDecomposerRequest): Promise<HarnessDecomposerResponse>;
}

export interface HarnessReviewerPort {
  review(request: HarnessReviewerRequest): Promise<HarnessReviewerResponse>;
}

export interface MinimalHarnessConfig {
  roles: HarnessRoleSlots;
  coder: HarnessCoderPort;
  probe?: HarnessProbePort;
  decomposer?: HarnessDecomposerPort;
  reviewer?: HarnessReviewerPort;
  flags?: Partial<HarnessFeatureFlags>;
}

export interface MinimalHarnessRunInput {
  requirement: string;
  files: WorkspaceFileMap;
  /** Optional explicit single-file target hint for direct generation. */
  targetPath?: string;
}

export interface MinimalHarnessUsageSummary {
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens: number;
}

export interface MinimalHarnessRunResult {
  ok: boolean;
  files: WorkspaceFileMap;
  initialTreeSha256: string;
  finalTreeSha256: string;
  probe?: VerificationProbeResult;
  interfaceContract?: InterfaceContract;
  stages: StageTelemetryRecord[];
  usage: MinimalHarnessUsageSummary;
  rolledBack: boolean;
}
