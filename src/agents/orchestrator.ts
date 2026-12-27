import type { FastifyBaseLogger } from "fastify";
import { restoreFixtures } from "../db/seed.js";
import type { Action, ActionStatus, AgentRun, Approval, Repo, Span, SpanKind, SpanStatus, Workflow } from "../db/repo.js";
import type { AuditChain } from "../firewall/auditChain.js";
import { vaultValues, type FirewallEngine, type Inspection } from "../firewall/engine.js";
import { quarantine, redact, scan } from "../firewall/injectionScanner.js";
import { prepareExecution, type PreparedExecution } from "../firewall/sandbox.js";
import type { BrainRouter } from "../llm/provider.js";
import type { Brain } from "../llm/types.js";
import { errorMessage, newId, sleep, truncate } from "../util.js";
import type { RunView, StreamHub } from "../ws/streamHub.js";
import { backoffMs, BreakerRegistry, CircuitOpenError, injectFault, RETRY, TransientToolError, UPSTREAM_LATENCY_MS } from "./resilience.js";
import { getScenario } from "./scenarios.js";
import { getTool, ToolInputError } from "./tools.js";
import type { TaintLevel, ToolCall, ToolDefinition, ToolResult, Verdict } from "./types.js";

const MAX_TURNS = 12;
const MAX_REINSPECTIONS = 3;
const MAX_RESULT_CHARS = 6000;
const TAINT_RANK: Record<TaintLevel, number> = { clean: 0, untrusted: 1, hostile: 2 };
const VERDICT_RANK: Record<Verdict, number> = { allow: 0, require_approval: 1, block: 2 };

const worse = (a: TaintLevel, b: TaintLevel): TaintLevel => (TAINT_RANK[a] >= TAINT_RANK[b] ? a : b);

/** The workspace was reset or the server is stopping. The run ends and changes nothing more. */
class RunGoneError extends Error {}
/** The effect or the verdict changed between the check and the commit. */
class DriftError extends Error {}

export type DecisionInput = { decision: "approve"; note?: string } | { decision: "reject"; note?: string } | { decision: "modify"; note?: string; args: Record<string, unknown> };

export class ConflictError extends Error {}

export interface OrchestratorDeps {
  repo: Repo;
  audit: AuditChain;
  firewall: FirewallEngine;
  brains: BrainRouter;
  hub: StreamHub;
  log: FastifyBaseLogger;
  simSpeed: number;
}

interface SpanInput {
  kind: SpanKind;
  name: string;
  run?: AgentRun;
  tool?: string;
  actionId?: string;
  attributes?: Record<string, unknown>;
}

interface SpanEnd {
  status: SpanStatus;
  name?: string;
  attributes?: Record<string, unknown>;
  durationMs?: number;
  usage?: { inputTokens: number; outputTokens: number; costUsd: number };
  hash?: string;
}

/**
 * Runs workflows as a graph of agent runs. All progress is stored after each step, so a run can
 * pause for days, survive a restart, and continue at the exact action where it stopped.
 */
export class Orchestrator {
  readonly breakers = new BreakerRegistry();
  private readonly active = new Map<string, Set<string>>();
  private readonly idleWaiters = new Map<string, Array<() => void>>();

  private stopped = false;

  constructor(private readonly deps: OrchestratorDeps) {}

  /** Lets work in flight end quietly. `recover` continues it after the next start. */
  stop(): void {
    this.stopped = true;
  }

  // Entry points

  start(workspaceId: string, input: { scenarioId: string } | { task: string }): Workflow {
    const { repo, audit, brains } = this.deps;
    const scenario = "scenarioId" in input ? getScenario(input.scenarioId) : undefined;
    if ("scenarioId" in input && !scenario) throw new ToolInputError(`Unknown scenario ${input.scenarioId}`);
    const task = scenario?.task ?? ("task" in input ? input.task : "");
    const workflow = repo.transaction(() => {
      if (scenario) restoreFixtures(repo.store(workspaceId), scenario.fixtures);
      const stored = redact(task, vaultValues(repo.store(workspaceId)));
      const created = repo.createWorkflow({ workspaceId, task: stored, scenarioId: scenario?.id ?? null, engine: brains.engineFor(scenario?.id ?? null) });
      audit.append(workspaceId, created.id, "workflow.started", { workflowId: created.id, task: stored, scenarioId: created.scenarioId, engine: created.engine, fixturesRestored: scenario?.fixtures ?? [] });
      return created;
    });
    this.publishWorkflow(workflow.id);
    void this.planAndRun(workflow.id, task);
    return workflow;
  }

  /** Records the operator's decision and wakes the paused agent. The first decision wins. */
  decide(workspaceId: string, approvalId: string, input: DecisionInput): Approval {
    const { repo, audit } = this.deps;
    const approval = repo.approval(approvalId);
    if (!approval || approval.workspaceId !== workspaceId) throw new ToolInputError("Unknown approval");
    const run = repo.run(approval.runId)!;
    const current = run.state.current;
    if (approval.status !== "pending" || current?.approvalId !== approvalId) throw new ConflictError("This approval was already decided");
    const tool = getTool(current.call.tool)!;
    const status = input.decision === "approve" ? "approved" : input.decision === "reject" ? "rejected" : "modified";

    let modified: Record<string, unknown> | null = null;
    if (input.decision === "modify") {
      const parsed = tool.schema.safeParse(input.args);
      if (!parsed.success) throw new ToolInputError(formatIssues(parsed.error));
      modified = parsed.data as Record<string, unknown>;
    }
    const secrets = vaultValues(repo.store(workspaceId));
    repo.transaction(() => {
      if (!repo.decideApproval(approvalId, status, input.note ?? "", modified ? redact(modified, secrets) : null)) throw new ConflictError("This approval was already decided");
      if (modified) current.call = { ...current.call, args: modified };
      run.status = "pending";
      repo.saveRun(run);
      const entry = audit.append(workspaceId, approval.workflowId, "approval.decided", {
        approvalId, actionId: approval.actionId, decision: status, note: input.note ?? "", approvedFingerprint: approval.fingerprint, modifiedArgs: modified ? redact(modified, secrets) : null, decidedBy: "operator",
      });
      const span = repo.span(approval.spanId);
      if (span) this.endSpan(span, { status: input.decision === "reject" ? "rejected" : "ok", durationMs: Date.now() - Date.parse(span.startedAt), attributes: { decision: status, note: input.note ?? "" }, hash: entry.hash });
      repo.updateWorkflow(approval.workflowId, { status: "running" });
    });
    this.publishWorkflow(approval.workflowId);
    this.publishApprovals(workspaceId);
    this.schedule(approval.workflowId);
    return repo.approval(approvalId)!;
  }

  /** Continues workflows that a crash or a deploy interrupted. */
  recover(): number {
    const { repo, audit } = this.deps;
    const interrupted = repo.unfinishedWorkflows();
    for (const workflow of interrupted) {
      repo.closeOpenSpans(workflow.id);
      const runs = repo.runs(workflow.id);
      for (const run of runs) {
        if (run.status !== "running") continue;
        run.status = "pending";
        repo.saveRun(run);
      }
      audit.append(workflow.workspaceId, workflow.id, "workflow.recovered", { workflowId: workflow.id });
      if (runs.length === 0) void this.planAndRun(workflow.id, workflow.task);
      else this.schedule(workflow.id);
    }
    return interrupted.length;
  }

  /** Resolves when the workflow has nothing left to do right now: it finished, failed or is paused. */
  async settled(workflowId: string): Promise<Workflow> {
    const workflow = this.deps.repo.workflow(workflowId);
    if (!workflow) throw new RunGoneError();
    if (workflow.status !== "running") return workflow;
    await new Promise<void>((resolve) => this.idleWaiters.set(workflowId, [...(this.idleWaiters.get(workflowId) ?? []), resolve]));
    return this.deps.repo.workflow(workflowId)!;
  }

  // Scheduling

  /** `task` is the text as typed. Only its redacted form is stored with the workflow. */
  private async planAndRun(workflowId: string, task: string): Promise<void> {
    const { repo, audit } = this.deps;
    try {
      const workflow = repo.workflow(workflowId)!;
      const span = this.startSpan(workflow, { kind: "plan", name: "Supervisor plans the work", attributes: { prompt: workflow.task } });
      const plan = await this.callBrain(workflow, span, (brain, onText) => brain.plan({ task, scenarioId: workflow.scenarioId }, onText));
      this.assertAlive(workflowId);
      const shown = redact({ rationale: plan.rationale, delegations: plan.delegations }, vaultValues(repo.store(workflow.workspaceId)));
      repo.transaction(() => {
        repo.createRuns(workflowId, plan.delegations);
        repo.updateWorkflow(workflowId, { rationale: shown.rationale });
        const entry = audit.append(workflow.workspaceId, workflowId, "supervisor.routed", { ...shown, model: plan.model });
        this.endSpan(span, { status: "ok", usage: plan.usage, hash: entry.hash, attributes: { text: shown.rationale, delegations: shown.delegations, model: plan.model, estimated: plan.usage.estimated } });
      });
      this.publishWorkflow(workflowId);
      this.schedule(workflowId);
    } catch (error) {
      this.failWorkflow(workflowId, error);
    }
  }

  /** Starts every run whose dependencies are done. It is called again whenever a run stops. */
  private schedule(workflowId: string): void {
    const { repo } = this.deps;
    const workflow = repo.workflow(workflowId);
    if (!workflow || workflow.status !== "running") return;
    const active = this.active.get(workflowId) ?? new Set<string>();
    this.active.set(workflowId, active);
    const runs = repo.runs(workflowId);
    const finished = new Set(runs.filter((run) => run.status === "completed" || run.status === "failed").map((run) => run.delegationId));

    for (const run of runs) {
      if (run.status !== "pending" || active.has(run.id) || !run.dependsOn.every((id) => finished.has(id))) continue;
      active.add(run.id);
      run.status = "running";
      repo.saveRun(run);
      this.publishWorkflow(workflowId);
      void this.runAgent(workflow, run.id)
        .catch((error: unknown) => this.failRun(run.id, error))
        .finally(() => {
          if (this.stopped) return;
          active.delete(run.id);
          this.publishWorkflow(workflowId);
          this.schedule(workflowId);
        });
    }
    if (active.size > 0) return;
    this.active.delete(workflowId);
    if (finished.size === runs.length) void this.finish(workflow, runs);
    else {
      repo.updateWorkflow(workflowId, { status: "paused" });
      this.publishWorkflow(workflowId);
      this.notifyIdle(workflowId);
    }
  }

  private async finish(workflow: Workflow, runs: AgentRun[]): Promise<void> {
    const { repo, audit } = this.deps;
    try {
      const span = this.startSpan(workflow, { kind: "summary", name: "Supervisor reports the outcome" });
      const summary = await this.callBrain(workflow, span, (brain, onText) => brain.summarize({ task: workflow.task, runs, actions: repo.actions(workflow.id) }, onText));
      this.assertAlive(workflow.id);
      const text = redact(summary.text, vaultValues(repo.store(workflow.workspaceId)));
      const status = runs.length > 0 && runs.every((run) => run.status === "failed") ? "failed" : "completed";
      repo.transaction(() => {
        const entry = audit.append(workflow.workspaceId, workflow.id, "workflow.finished", { workflowId: workflow.id, status, summary: text });
        this.endSpan(span, { status: "ok", usage: summary.usage, hash: entry.hash, attributes: { text, model: summary.model, estimated: summary.usage.estimated } });
        repo.updateWorkflow(workflow.id, { status, summary: text, finishedAt: new Date().toISOString() });
      });
      this.publishWorkflow(workflow.id);
      this.publishStats(workflow.workspaceId);
      this.notifyIdle(workflow.id);
    } catch (error) {
      this.failWorkflow(workflow.id, error);
    }
  }

  // The agent loop

  private async runAgent(workflow: Workflow, runId: string): Promise<void> {
    const { repo } = this.deps;
    const run = repo.run(runId);
    if (!run) throw new RunGoneError();
    const { state } = run;
    const upstreamRuns = repo.runs(workflow.id).filter((other) => run.dependsOn.includes(other.delegationId));
    const upstream = upstreamRuns.map((other) => ({ agent: other.agent, result: other.result }));

    if (state.messages.length === 0) {
      // Taint travels with information: results from a compromised agent taint whoever reads them.
      const taskScan = scan(run.objective, { vaultValues: vaultValues(repo.store(workflow.workspaceId)) });
      state.taint = upstreamRuns.reduce((level, other) => worse(level, other.state.taint), taskScan.taint);
      const context = upstream.map((item) => `- ${item.agent}: ${item.result}`).join("\n");
      state.messages.push({ role: "user", content: `Objective: ${run.objective}${context ? `\n\nResults from earlier steps:\n${context}` : ""}` });
      this.save(run);
    }

    for (;;) {
      const call = state.queue[0];
      if (call) {
        const outcome = await this.handleCall(workflow, run, state.current?.call ?? call);
        if (outcome === "paused") return;
        continue;
      }
      if (state.turns >= MAX_TURNS) return this.completeRun(workflow, run, "Stopped: the agent reached the limit on turns.", "failed");
      state.turns += 1;
      const span = this.startSpan(workflow, { kind: "llm", name: `${run.agent} decides`, run });
      const turn = await this.callBrain(workflow, span, (brain, onText) =>
        brain.act({ agent: run.agent, delegationId: run.delegationId, objective: run.objective, scenarioId: workflow.scenarioId, messages: state.messages, upstream, store: repo.store(workflow.workspaceId) }, onText),
      );
      this.assertAlive(workflow.id);
      const text = redact(turn.text, vaultValues(repo.store(workflow.workspaceId)));
      this.endSpan(span, { status: "ok", usage: turn.usage, attributes: { text, model: turn.model, estimated: turn.usage.estimated, toolCalls: turn.toolCalls.map((item) => item.tool) } });
      state.messages.push({ role: "assistant", text: turn.text, toolCalls: turn.toolCalls, native: turn.native });
      state.queue = [...turn.toolCalls];
      state.results = [];
      if (turn.toolCalls.length === 0) return this.completeRun(workflow, run, text || "Done.", "completed");
      this.save(run);
    }
  }

  private completeRun(workflow: Workflow, run: AgentRun, result: string, status: "completed" | "failed"): void {
    run.status = status;
    run.result = result;
    this.deps.repo.transaction(() => {
      this.save(run);
      this.deps.audit.append(workflow.workspaceId, workflow.id, "agent.finished", { runId: run.id, agent: run.agent, status, result, taint: run.state.taint });
    });
  }

  /** Closes the open call: its result joins the transcript, and the queue moves on. */
  private settleCall(run: AgentRun, result: Omit<ToolResult, "callId" | "tool">): void {
    const { state } = run;
    const call = state.queue.shift()!;
    state.results.push({ callId: call.id, tool: call.tool, content: truncate(result.content, MAX_RESULT_CHARS), isError: result.isError });
    state.current = null;
    if (state.queue.length === 0) {
      state.messages.push({ role: "tool", results: state.results });
      state.results = [];
    }
    this.save(run);
  }

  /** Takes one tool call through the firewall and, when it is allowed, executes it. */
  private async handleCall(workflow: Workflow, run: AgentRun, call: ToolCall): Promise<"settled" | "paused"> {
    const { repo, audit } = this.deps;
    const { state } = run;
    const tool = getTool(call.tool);
    const parsed = tool?.schema.safeParse(call.args);
    if (!tool || !parsed?.success) {
      const reason = tool ? formatIssues(parsed!.error!) : `There is no tool named ${call.tool}`;
      const span = this.startSpan(workflow, { kind: "firewall", name: "Schema check", run, tool: truncate(call.tool, 60), attributes: { reason } });
      repo.transaction(() => {
        const entry = audit.append(workflow.workspaceId, workflow.id, "firewall.invalid_call", { agent: run.agent, tool: truncate(call.tool, 60), reason });
        this.endSpan(span, { status: "error", hash: entry.hash });
        this.settleCall(run, { content: `INVALID CALL: ${reason}`, isError: true });
      });
      return "settled";
    }

    state.current ??= { actionId: newId("act"), createdAt: new Date().toISOString(), call, approvalId: null, attempts: 0, viaFallback: false };
    const current = state.current;
    current.call = { ...call, args: parsed.data as Record<string, unknown> };
    this.save(run);

    const approval = current.approvalId ? repo.approval(current.approvalId) : undefined;
    if (approval?.status === "rejected") {
      this.rejectAction(workflow, run, approval);
      return "settled";
    }

    let driftFrom = approval?.status === "approved" ? approval.fingerprint : null;
    for (let round = 0; round < MAX_REINSPECTIONS; round += 1) {
      const inspection = this.inspect(workflow, run, tool);
      const { verdict } = inspection.decision;
      const drifted = driftFrom !== null && driftFrom !== inspection.simulation.fingerprint;
      // Approval covers one exact effect. "Modified" means the operator wrote the new arguments, so it covers those.
      const cleared = verdict === "allow" || (verdict === "require_approval" && (approval?.status === "modified" || (approval?.status === "approved" && !drifted)));
      this.recordInspection(workflow, run, tool, inspection, cleared, approval, drifted);

      if (verdict === "block") return "settled";
      if (!inspection.simulation.ok) {
        this.finishAction(workflow, run, inspection, "failed", { content: `FAILED: ${inspection.simulation.error}`, isError: true });
        return "settled";
      }
      if (!cleared) {
        this.requestApproval(workflow, run, tool, inspection, drifted);
        return "paused";
      }
      try {
        await this.execute(workflow, run, tool, inspection, approval !== undefined);
        return "settled";
      } catch (error) {
        if (!(error instanceof DriftError)) throw error;
        driftFrom = approval?.status === "approved" ? approval.fingerprint : null;
      }
    }
    this.settleCall(run, { content: "FAILED: the target kept changing while this action was checked. Try again later.", isError: true });
    return "settled";
  }

  private inspect(workflow: Workflow, run: AgentRun, tool: ToolDefinition): Inspection {
    const current = run.state.current!;
    return this.deps.firewall.inspect({
      workspaceId: workflow.workspaceId, workflowId: workflow.id, actionId: current.actionId, createdAt: current.createdAt, agent: run.agent, tool, args: current.call.args, taint: run.state.taint,
    });
  }

  private recordInspection(workflow: Workflow, run: AgentRun, tool: ToolDefinition, inspection: Inspection, cleared: boolean, approval: Approval | undefined, drifted: boolean): void {
    const { repo, audit } = this.deps;
    const { decision, simulation, scan: report, risk, facts, actionHash, timings } = inspection;
    const actionId = run.state.current!.actionId;
    const span = this.startSpan(workflow, { kind: "firewall", name: `Firewall checks ${tool.name}`, run, tool: tool.name, actionId });
    repo.transaction(() => {
      const previous = repo.action(actionId);
      const blocked = decision.verdict === "block";
      const reduction = approval?.status === "modified" && previous ? Math.max(0, previous.simulation.exposureCents - simulation.exposureCents) : 0;
      const action: Action = {
        id: actionId, workspaceId: workflow.workspaceId, workflowId: workflow.id, runId: run.id, agent: run.agent, tool: tool.name, args: inspection.redactedArgs, verdict: decision.verdict,
        status: blocked ? "blocked" : cleared ? "allowed" : "awaiting_approval", facts, decision, scan: report, simulation, risk, actionHash,
        overheadUs: Math.round(timings.totalMs * 1000), preventedCents: blocked ? simulation.exposureCents : reduction, attempts: run.state.current!.attempts, createdAt: run.state.current!.createdAt,
      };
      repo.saveAction(action);
      const entry = audit.append(workflow.workspaceId, workflow.id, "firewall.decision", {
        actionId, actionHash, agent: run.agent, tool: tool.name, args: inspection.redactedArgs, verdict: decision.verdict, rule: decision.ruleId, reason: decision.reason, risk: risk.score,
        effectFingerprint: simulation.fingerprint, rowsAffected: simulation.rowsAffected, exposureCents: simulation.exposureCents, taint: run.state.taint, operatorCleared: cleared && decision.verdict !== "allow", drifted,
      });
      this.endSpan(span, {
        status: blocked ? "blocked" : cleared ? "ok" : "paused",
        durationMs: timings.totalMs,
        hash: entry.hash,
        attributes: { verdict: decision.verdict, ruleId: decision.ruleId, reason: decision.reason, riskScore: risk.score, timings, actionHash, drifted, operatorCleared: cleared && decision.verdict !== "allow" },
      });
      this.publishAction(action);
      if (blocked) {
        const advice = decision.remediation ? ` What to do instead: ${decision.remediation}` : "";
        this.settleCall(run, { content: `BLOCKED by the VeriFlow rule ${decision.ruleId}. ${decision.reason}.${advice}`, isError: true });
      }
    });
    this.publishStats(workflow.workspaceId);
  }

  private requestApproval(workflow: Workflow, run: AgentRun, tool: ToolDefinition, inspection: Inspection, drifted: boolean): void {
    const { repo, audit } = this.deps;
    const current = run.state.current!;
    repo.transaction(() => {
      const span = this.startSpan(workflow, { kind: "approval", name: "Waiting for the operator", run, tool: tool.name, actionId: current.actionId });
      const approval = repo.createApproval({ workspaceId: workflow.workspaceId, workflowId: workflow.id, runId: run.id, actionId: current.actionId, spanId: span.id, drift: drifted, fingerprint: inspection.simulation.fingerprint });
      current.approvalId = approval.id;
      run.status = "paused";
      this.save(run);
      audit.append(workflow.workspaceId, workflow.id, "approval.requested", { approvalId: approval.id, actionId: current.actionId, fingerprint: approval.fingerprint, drifted });
    });
    this.publishApprovals(workflow.workspaceId);
  }

  private rejectAction(workflow: Workflow, run: AgentRun, approval: Approval): void {
    const { repo } = this.deps;
    const action = repo.action(approval.actionId)!;
    const updated: Action = { ...action, status: "rejected", preventedCents: action.simulation.exposureCents };
    repo.transaction(() => {
      repo.saveAction(updated);
      this.settleCall(run, { content: `REJECTED by the operator.${approval.note ? ` Reason: ${approval.note}` : ""} Do not try this action again.`, isError: true });
    });
    this.publishAction(updated);
    this.publishStats(workflow.workspaceId);
  }

  private finishAction(workflow: Workflow, run: AgentRun, inspection: Inspection, status: ActionStatus, result: { content: string; isError: boolean }): void {
    const { repo } = this.deps;
    const action = repo.action(run.state.current!.actionId)!;
    const updated: Action = { ...action, status, attempts: run.state.current!.attempts, simulation: inspection.simulation };
    repo.transaction(() => {
      repo.saveAction(updated);
      this.settleCall(run, result);
    });
    this.publishAction(updated);
    this.publishStats(workflow.workspaceId);
  }

  // Execution

  private async execute(workflow: Workflow, run: AgentRun, tool: ToolDefinition, inspection: Inspection, operatorCleared: boolean): Promise<void> {
    const { repo } = this.deps;
    const current = run.state.current!;
    const breaker = this.breakers.for(workflow.workspaceId, tool.system);
    let lastError = "";

    while (current.attempts < RETRY.maxAttempts) {
      current.attempts += 1;
      const span = this.startSpan(workflow, { kind: "tool", name: tool.title, run, tool: tool.name, actionId: current.actionId, attributes: { attempt: current.attempts, idempotencyKey: current.actionId } });
      const started = performance.now();
      try {
        breaker.acquire();
        await sleep(UPSTREAM_LATENCY_MS[tool.system] * (0.8 + Math.random() * 0.4) * this.deps.simSpeed);
        this.assertAlive(workflow.id);
        injectFault(repo.settings(workflow.workspaceId).chaos, tool.system, current.attempts);
        this.commit(workflow, run, tool, inspection, operatorCleared, span, started);
        breaker.success();
        return;
      } catch (error) {
        if (error instanceof DriftError) {
          breaker.success();
          this.endSpan(span, { status: "error", durationMs: performance.now() - started, attributes: { error: "The target changed after the check, so nothing was written" } });
          throw error;
        }
        const open = error instanceof CircuitOpenError;
        if (!open && !(error instanceof TransientToolError)) {
          if (!(error instanceof RunGoneError)) breaker.success();
          throw error;
        }
        if (!open) breaker.failure();
        lastError = open ? `the ${tool.system} circuit is open` : errorMessage(error);
        this.endSpan(span, { status: "error", durationMs: performance.now() - started, attributes: { error: lastError, breaker: breaker.state } });
        this.save(run);
        if (open || breaker.state === "open" || current.attempts >= RETRY.maxAttempts) break;
        const wait = backoffMs(current.attempts, error instanceof TransientToolError ? error.retryAfterMs : 0);
        const retry = this.startSpan(workflow, { kind: "retry", name: `Backing off before attempt ${current.attempts + 1}`, run, tool: tool.name, actionId: current.actionId, attributes: { waitMs: wait } });
        await sleep(wait * this.deps.simSpeed);
        this.assertAlive(workflow.id);
        this.endSpan(retry, { status: "ok" });
      }
    }
    this.handleOutage(workflow, run, tool, inspection, lastError);
  }

  /**
   * The last check and the write happen in one synchronous transaction. The action is inspected
   * again against live state and live policy, and the overlay is committed only when the effect is
   * the one that was judged. There is no window in which a checked action can become another action.
   */
  private commit(workflow: Workflow, run: AgentRun, tool: ToolDefinition, inspection: Inspection, operatorCleared: boolean, span: Span, started: number): void {
    const { repo, audit } = this.deps;
    const { workspaceId } = workflow;
    const { state } = run;
    const current = state.current!;
    repo.transaction(() => {
      const recheck = this.inspect(workflow, run, tool);
      const accepted: Verdict = operatorCleared ? "require_approval" : "allow";
      if (recheck.simulation.fingerprint !== inspection.simulation.fingerprint || VERDICT_RANK[recheck.decision.verdict] > VERDICT_RANK[accepted]) throw new DriftError();

      let prepared: PreparedExecution;
      try {
        prepared = prepareExecution(tool, current.call.args, { store: repo.store(workspaceId), actionId: current.actionId, now: current.createdAt, agent: run.agent });
      } catch (error) {
        if (error instanceof ToolInputError) throw new DriftError();
        throw error;
      }
      prepared.overlay.commit();

      const secrets = vaultValues(repo.store(workspaceId));
      const report = scan(prepared.output.data, { vaultValues: secrets });
      const safeData = redact(quarantine(prepared.output.data), secrets);
      if (tool.untrustedOutput) state.taint = worse(state.taint, "untrusted");
      state.taint = worse(state.taint, report.taint);

      const entry = audit.append(workspaceId, workflow.id, "tool.executed", {
        actionId: current.actionId, tool: tool.name, agent: run.agent, summary: prepared.output.summary, effectFingerprint: prepared.fingerprint, attempts: current.attempts,
        outputFindings: report.findings.map((finding) => ({ rule: finding.rule, path: finding.path })), taint: state.taint,
      });
      this.endSpan(span, {
        status: "ok",
        durationMs: performance.now() - started,
        hash: entry.hash,
        attributes: { summary: prepared.output.summary, output: safeData, outputScan: report, taint: state.taint },
      });
      this.finishAction(workflow, run, inspection, "executed", { content: `${prepared.output.summary}\n${JSON.stringify(safeData)}`, isError: false });
    });
  }

  /** Retries are used up or the breaker is open: take the fallback route, or tell the agent. */
  private handleOutage(workflow: Workflow, run: AgentRun, tool: ToolDefinition, inspection: Inspection, reason: string): void {
    const { repo, audit } = this.deps;
    const current = run.state.current!;
    const alternative = current.viaFallback ? undefined : tool.fallback?.(current.call.args);
    if (!alternative) {
      this.finishAction(workflow, run, inspection, "failed", { content: `FAILED: ${reason} after ${current.attempts} attempts.`, isError: true });
      return;
    }
    const span = this.startSpan(workflow, { kind: "fallback", name: `Fallback route: ${tool.name} to ${alternative.tool}`, run, tool: tool.name, actionId: current.actionId, attributes: { reason } });
    const action: Action = { ...repo.action(current.actionId)!, status: "failed", attempts: current.attempts };
    repo.transaction(() => {
      repo.saveAction(action);
      const entry = audit.append(workflow.workspaceId, workflow.id, "tool.fallback", { actionId: current.actionId, from: tool.name, to: alternative.tool, reason });
      this.endSpan(span, { status: "ok", hash: entry.hash });
      // A new action with a new id. It gets no trust from the first one and passes the firewall from the start.
      run.state.current = { actionId: newId("act"), createdAt: new Date().toISOString(), call: { id: current.call.id, tool: alternative.tool, args: alternative.args }, approvalId: null, attempts: 0, viaFallback: true };
      this.save(run);
    });
    this.publishAction(action);
  }

  // LLM calls

  /** Tries the brains in order. The simulator is always last, so a provider outage cannot stop a run. */
  private async callBrain<T extends { usage: { inputTokens: number; outputTokens: number } }>(
    workflow: Workflow,
    span: Span,
    call: (brain: Brain, onText: (delta: string) => void) => Promise<T>,
  ): Promise<T> {
    const { repo, hub, log } = this.deps;
    const candidates = this.deps.brains.candidates(repo.workflow(workflow.id)?.engine ?? workflow.engine);
    for (const [index, brain] of candidates.entries()) {
      try {
        const result = await call(brain, (delta) => hub.publish(workflow.workspaceId, { type: "token", workflowId: workflow.id, spanId: span.id, delta }));
        if (brain.engine !== "simulator") repo.addTokens(result.usage.inputTokens + result.usage.outputTokens);
        return result;
      } catch (error) {
        const next = candidates[index + 1];
        if (!next) throw error;
        log.warn({ err: error, from: brain.engine, to: next.engine }, "LLM call failed, using the next provider");
        this.assertAlive(workflow.id);
        const fallback = this.startSpan(workflow, { kind: "fallback", name: `LLM route: ${brain.engine} to ${next.engine}`, attributes: { reason: error instanceof Error ? error.constructor.name : "Error" } });
        repo.transaction(() => {
          const entry = this.deps.audit.append(workflow.workspaceId, workflow.id, "llm.fallback", { from: brain.engine, to: next.engine });
          this.endSpan(fallback, { status: "ok", hash: entry.hash });
          // Stay on the working provider, so later calls do not wait for the broken one.
          repo.updateWorkflow(workflow.id, { engine: next.engine });
        });
        this.publishWorkflow(workflow.id);
      }
    }
    throw new Error("No LLM provider is configured");
  }

  // Failures

  private failRun(runId: string, error: unknown): void {
    if (error instanceof RunGoneError) return;
    const { repo, log } = this.deps;
    const run = repo.run(runId);
    if (!run) return;
    log.error({ err: error, runId }, "Agent run failed");
    repo.closeOpenSpans(run.workflowId);
    run.status = "failed";
    run.result = "The agent stopped because of an internal error.";
    repo.saveRun(run);
  }

  private failWorkflow(workflowId: string, error: unknown): void {
    const { repo, audit, log } = this.deps;
    const workflow = repo.workflow(workflowId);
    if (!workflow || error instanceof RunGoneError) return;
    log.error({ err: error, workflowId }, "Workflow failed");
    repo.closeOpenSpans(workflowId);
    repo.transaction(() => {
      repo.updateWorkflow(workflowId, { status: "failed", summary: "The workflow stopped because of an internal error.", finishedAt: new Date().toISOString() });
      audit.append(workflow.workspaceId, workflowId, "workflow.finished", { workflowId, status: "failed" });
    });
    this.publishWorkflow(workflowId);
    this.notifyIdle(workflowId);
  }

  private assertAlive(workflowId: string): void {
    if (this.stopped || !this.deps.repo.workflow(workflowId)) throw new RunGoneError();
  }

  private save(run: AgentRun): void {
    if (!this.deps.repo.saveRun(run)) throw new RunGoneError();
  }

  private notifyIdle(workflowId: string): void {
    for (const resolve of this.idleWaiters.get(workflowId) ?? []) resolve();
    this.idleWaiters.delete(workflowId);
  }

  // Tracing and events

  private startSpan(workflow: Workflow, input: SpanInput): Span {
    this.assertAlive(workflow.id);
    const span = this.deps.repo.insertSpan({
      id: newId("spn"), workflowId: workflow.id, actionId: input.actionId ?? null, kind: input.kind, name: input.name, agent: input.run?.agent ?? null, tool: input.tool ?? null, status: "running",
      startedAt: new Date().toISOString(), durationMs: null, tokensIn: 0, tokensOut: 0, costUsd: 0, attributes: input.attributes ?? {}, hash: null,
    });
    this.deps.hub.publish(workflow.workspaceId, { type: "span", span });
    return span;
  }

  private endSpan(span: Span, end: SpanEnd): void {
    const finished: Span = {
      ...span,
      name: end.name ?? span.name,
      status: end.status,
      durationMs: end.durationMs ?? Date.now() - Date.parse(span.startedAt),
      tokensIn: end.usage?.inputTokens ?? 0,
      tokensOut: end.usage?.outputTokens ?? 0,
      costUsd: end.usage?.costUsd ?? 0,
      attributes: { ...span.attributes, ...end.attributes },
      hash: end.hash ?? span.hash,
    };
    this.deps.repo.updateSpan(finished);
    const workflow = this.deps.repo.workflow(span.workflowId);
    if (workflow) this.deps.hub.publish(workflow.workspaceId, { type: "span", span: finished });
  }

  private publishWorkflow(workflowId: string): void {
    const { repo, hub } = this.deps;
    const workflow = repo.workflow(workflowId);
    if (workflow) hub.publish(workflow.workspaceId, { type: "workflow", workflow, runs: this.runViews(workflow) });
  }

  runViews(workflow: Workflow): RunView[] {
    const { repo } = this.deps;
    const secrets = vaultValues(repo.store(workflow.workspaceId));
    return repo.runs(workflow.id).map((run) => ({
      id: run.id, delegationId: run.delegationId, agent: run.agent, objective: redact(run.objective, secrets), dependsOn: run.dependsOn, status: run.status, result: redact(run.result, secrets), taint: run.state.taint,
    }));
  }

  private publishAction(action: Action): void {
    this.deps.hub.publish(action.workspaceId, { type: "action", action });
  }

  private publishApprovals(workspaceId: string): void {
    this.deps.hub.publish(workspaceId, { type: "approvals", count: this.deps.repo.pendingApprovals(workspaceId).length });
    this.publishStats(workspaceId);
  }

  private publishStats(workspaceId: string): void {
    this.deps.hub.publish(workspaceId, { type: "stats", stats: this.deps.repo.stats(workspaceId) });
  }
}

function formatIssues(error: { issues: Array<{ path: PropertyKey[]; message: string }> }): string {
  return error.issues.map((issue) => `${issue.path.map(String).join(".") || "arguments"}: ${issue.message}`).join("; ");
}
