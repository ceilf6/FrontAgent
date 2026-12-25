# Minimal Empirical Agent Harness (Preliminary v3 Spine)

> **Status:** Preliminary / Work-in-Progress (tracked in [#500](https://github.com/ceilf6/FrontAgent/issues/500))
> **Research Reference:** [`ceilf6/paper`](https://github.com/ceilf6/paper) · [Stage-1 Study Overview](https://www.wangjinghong.com/creation/harness-study)

## Why Rebuild From Scratch?

FrontAgent's legacy pipeline (`Planner -> Phase Runner -> SDD Guard -> CodeQualitySubAgent`) was designed around heavy instructional prompts and mandatory multi-agent stages. Stage-1 empirical evaluation across 1,370 20-step continuous frontend development trajectories (`1.7B–32B` models) showed that:

1. **Single-agent execution + deterministic static/runtime error feedback (`H1b`)** achieves the strongest compute-efficiency frontier, allowing a `14B` model with runtime error feedback (`12.08%` continuous Pass@1) to outperform a bare `32B` model (`9.58%`) at `32%` lower FLOPs.
2. **Rigid multi-agent planning and mandatory blind review** caused net regressions on `14B–32B` models due to strict code-fence header drop loss (`20%–30%`), source-blind task splitting without frozen cross-file contracts, and requirement-blind review overwrites (`74%–92%` rejection rate without objective probe arbitration).
3. **Scoped task decomposition** provides strong positive gains in the small-model (`1.7B–8B`) regime by curbing long-context code duplication (`49.5% -> 36.2%` on `8B`), indicating that multi-agent mechanisms must be **modular, independently toggleable switches** rather than hard-wired steps.

## Preliminary Spine (`packages/core/src/harness/`)

This preliminary module establishes the zero-legacy-dependency load-bearing kernel:

- **`MinimalHarness` (`minimal-harness.ts`)**:
  - Default `H1b` spine: direct single-agent generation + bounded deterministic probe/repair loop (`verificationMode: 'none' | 'static' | 'runtime'`).
  - Opt-in source-grounded decomposition (`enableScopedDecomposition` + `requireInterfaceContract`) that inspects live workspace files and threads an explicit `InterfaceContract` across units.
  - Opt-in single-round requirement-aware review (`enableEvidenceReview` + `enforceDraftRollbackOnRegression`) where candidate rewrites are arbitrated by objective probes and rolled back automatically upon regression.
  - Role-level model slots (`coder`, `decomposer`, `reviewer`) and deterministic SHA-256 stage tree-hash + cached-token telemetry (`StageTelemetryRecord`).
- **`snapshot.ts`**:
  - Deterministic `computeWorkspaceTreeSha256` snapshot hashing.
  - `parseLenientFileUpdates` eliminating silent single-target code-fence drop loss when fence filename headers are omitted.

## Next Steps (Stage-2 Convergence)

This spine intentionally leaves legacy exports untouched while Stage-2 small-model (`1B–8B`) and cross-family experiments in [`ceilf6/paper`](https://github.com/ceilf6/paper) finalize the optimal coordination thresholds. Once Stage-2 data freezes, live MCP/Playwright runtime adapters will bind directly to `MinimalHarness` and retire the legacy multi-phase planner/SDD/sub-agent stack.
