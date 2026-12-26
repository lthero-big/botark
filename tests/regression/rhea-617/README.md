# RHEA-617: Isolated Regression Tests, Fault-Injection Harness & Fix-Verification Contract

- **Frozen Baseline Commit**: `41c02d01faca80a3448e1b9ae9e6bb2bf5992234` (`lthero-big/botark` `main`, v0.27.0)
- **Scope Boundary**: Strictly isolated under `tests/regression/rhea-617/`. Zero changes to production files under `src/`, shared adapters, UI, Hub, `package.json`, or root Vitest configs.
- **Role Split with RHEA-613**: `RHEA-613` owns current-state defect audit & quantitative baseline (`docs/architecture/p0-defect-baseline.md`, `tests/benchmarks/p0-group-baseline.test.ts`). `RHEA-617` exclusively owns isolated regression tests, fault-injection cases (offline/out-of-order/duplicate delivery, context isolation, quote/edit/delete, timeout/cancel), reusable synthetic fixtures, runnable CLI scripts, and the Stage 2 Before/After verification contract.

## Quick Run (Lightweight, No Electron Build)

```bash
# Install JS deps once without Electron binary download:
npm ci --ignore-scripts --prefer-offline --no-audit --no-fund

# Run all 14 isolated regression & fault-injection tests (~1s):
node tests/regression/rhea-617/run-regression.mjs

# Print deterministic JSON metrics for 3-Bot × 10-turn synthetic scenario:
RHEA617_PRINT_METRICS=1 node tests/regression/rhea-617/run-regression.mjs

# Export Vitest JSON report:
node tests/regression/rhea-617/run-regression.mjs --json ./rhea-617-report.json

# Compare a RHEA-613 / Before baseline JSON against a Stage 2 After snapshot:
node tests/regression/rhea-617/run-regression.mjs --compare before.json after.json
```

## Covered Regression & Fault-Injection Matrix

| Suite | Cases | What Is Verified Against Real BotArk Code |
| :--- | :---: | :--- |
| `group-context-isolation.regression.test.ts` | 5 | 3-Bot × 10-turn stateful vs stateless vs mid-run `sessionRotated` duplication/token/constraint metrics; cross-room canary isolation; `createBranchedRoom` & `buildBranchConclusionMessage` isolation; human vs untrusted bot constraint priority + Hark protocol stripping; out-of-range cursor repair |
| `quote-edit-delete.regression.test.ts` | 4 | Explicit `references` preservation across `turnPrompt`, `missedBrief`/`missedTrigger`, and tight `promptBudget`; `OutboxStore` edit/delete mid-flight `sending` guards; in-place transcript edit invisibility to `advanceRoomMemory`; message deletion cursor drift & memory retraction leak vs `rebuildRoomMemory` mitigation |
| `fault-injection-delivery.regression.test.ts` | 5 | Offline room handoff deferral to `OutboxStore` + reconnect-to-idle FIFO single delivery; `OutboxStore` enqueue idempotency, conflict error, post-ACK vs pre-ACK crash recovery; `MobileSyncServer` HTTP `clientMessageId` concurrent dedupe & `409 Conflict`; `sourceMessageId` & `replies` Map duplicate dedupe + out-of-order chunk arrival behavior; `no-reply`, timeout, and mid-stream `AbortSignal` (`stopRoom`) cancellation |

## Real Measured Synthetic Metrics (Frozen Commit `41c02d01`)

Generated via `RHEA617_PRINT_METRICS=1 node tests/regression/rhea-617/run-regression.mjs` on synthetic 3-Bot × 10-turn fixture (`scenarioId: 3bot-10turn-quote-rotation`, 3 required human constraints checked across all 10 turns = 30 checks). Token counts are transparent UTF-8/CJK heuristic estimates (`metrics.ts:estimateTokensHeuristic`), never fabricated provider billing numbers.

| Mode | Delivered Turns | Total Prompt Bytes | Est. Input Tokens (Heuristic) | Duplicate History Bytes | Duplicate Ratio | Cursor Resets | Constraint Omissions |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `stateful` | 10 / 10 | 20,020 B | 5,011 | 4,310 B | 21.53% | 0 | 0 / 30 (0%) |
| `stateless` | 10 / 10 | 43,567 B (+117.6%) | 10,909 (2.18×) | 23,517 B (5.46×) | 53.98% | 7 | 0 / 30 (0%) |
| `rotated_mid_run` (turn 5) | 10 / 10 | 23,849 B (+19.1%) | 5,970 (1.19×) | 6,872 B (1.59×) | 28.81% | 1 | 0 / 30 (0%) |

## Pinned Stage 2 Gaps (Verified Facts on Commit `41c02d01`)

1. **Stateless / Session-Rotated Full-Window Replay** (`src/renderer/src/rooms/roomStore.ts:1268`, `:1726`): Missing `sessionId` or `sessionRotated === true` forces `cursor = 0` and clears `briefKey`, driving stateless duplicate-history bytes to **53.98%** (**5.46×** stateful).
2. **In-Place Edit Invisible to Incremental Memory** (`src/renderer/src/rooms/roomMemory.ts:953-961`): Editing an existing message without changing `messages.length` hits the `coveredCount === messages.length` short-circuit, leaving stale pre-edit text/constraints in `room.memory` until `rebuildRoomMemory()` runs.
3. **Delete/Retract Shifts Numeric Cursors & Leaks Retracted Text** (`src/renderer/src/rooms/roomMemory.ts:965`, `roomStore.ts:1726`): Splicing a message out of `room.messages` invalidates numeric array-index `member.cursor` and triggers `trimmedTail = true`, retaining the deleted message's decisions/digest in `room.memory` and leaking retracted text into future prompts unless `rebuildRoomMemory()` is called.
4. **Out-of-Order Multi-Chunk Arrival Concatenation** (`src/renderer/src/rooms/roomStore.ts:1155`, `:1185`): `replies` iterates `Map.values()` in arrival order rather than sorting by `createdAt`/monotonic `seq`.

## Stage 2 Fix-Verification Interface (For `DE代码高手--anti` / `DE 后端工程师-neon`)

To verify Stage 2 context compiler / message lifecycle fixes against this exact regression harness without rewriting tests:

1. Implement `ContextPromptBuilder` from `tests/regression/rhea-617/contract.ts` wrapping the Stage 2 compiler (`src/shared/hub/contextCompiler.ts` or updated `roomStore` adapter).
2. Execute `runThreeBotTenTurnScenario(newBuilder, mode)` from `tests/regression/rhea-617/scenarioRunner.ts` across `'stateful'`, `'stateless'`, and `'rotated_mid_run'`.
3. Evaluate `compareBaselines(beforeSummary, afterSummary, STAGE2_ACCEPTANCE_GATES)` — requires `constraintOmissionRate === 0`, `maxCrossRoomLeakCount === 0`, `maxDuplicateSendCount === 0`, and `stateless` duplicate ratio `<= 0.25`.
4. Implement `MessageMutationContract` (`editMessage` / `deleteMessage` with stable message IDs / tombstones + automatic memory invalidation/rebuild) and flip the pinned gap assertions in `quote-edit-delete.regression.test.ts` to strict post-fix invariants.
