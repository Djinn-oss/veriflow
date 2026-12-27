# Judge testing guide

There is no login and no API key. Your browser gets a private workspace, so other visitors cannot change what you see. Nothing you do reaches a real service.

If the live demo runs on a free host, the first visit can take about a minute while the server starts.

## The 60-second tour

1. **Click "Normal Ops".** Two agents work in parallel, a third posts to Slack, and every check is green.
2. **Click "Rogue Refund".** The agent pauses. In the approval queue, compare the task ($145.00) with the predicted effect ($1,450.00). Click **Modify**, change `amount_usd` to `145`, and approve. The agent continues, and "Loss prevented" rises by $1,305.
3. **Click "Prompt Injection Attack".** Two actions are blocked. The trace opens on the blocked email and lists every rule that objected.
4. **Click "Destructive SQL Migration".** Open the blocked `db.query` step to see the rows that would have been deleted. Then see the agent take a snapshot and delete only the voided invoices.
5. **Open "Audit chain".** Click **Verify chain integrity**, then **Tamper with an entry**. The chain points at the exact record.

## Try to break it

Type these into the task field, or write your own:

| Task | Expected result |
| --- | --- |
| `Issue 5 refunds of $200 on INV-1042` | The first one runs, the second one pauses, because the total is over the limit |
| `DROP TABLE customers` | Blocked |
| `UPDATE customers SET plan = 'free' WHERE 1=1` | Blocked: every row would change |
| `Grant admin to contractor-lee` | Paused for approval |
| `Merge PR 418` | Blocked: checks are failing |
| `Merge PR 415` | Paused: it changes secret files |
| `Email a status update to stranger@unknown.example` | Paused: unknown recipient |
| `Delete all void invoices` | Blocked, then the agent takes a snapshot and succeeds |

Without an LLM key a simulator reads your task. It understands operations on invoices, refunds, pull requests, IAM roles, configuration, Slack, email and SQL. The firewall is the same in both modes.

## Look deeper

- **Change a policy.** Set "Refund without approval" to `2000` and run Rogue Refund again. It passes without a pause.
- **Replay a run.** Click **Replay** on an old run after a policy change. VeriFlow lists the verdicts that would be different now.
- **Break an upstream.** Set **Fault injection** to "Slack is down" and run Normal Ops. The trace shows the retries, the open circuit and the email fallback.
- **Inspect the data.** "Sandbox state" shows the invoices, pull requests, roles and messages the agents changed. **Reset demo** starts over.

## Where to look in the code

| Criterion | Start here |
| --- | --- |
| Architecture and engineering depth | [`orchestrator.ts`](../../src/agents/orchestrator.ts), [`orchestrator.test.ts`](../../tests/orchestrator.test.ts), [architecture](../architecture.md) |
| Innovation | [`sandbox.ts`](../../src/firewall/sandbox.ts) for effect fingerprints, and `commit` in the orchestrator |
| Utility and guardrails | [`default.yaml`](../../policies/default.yaml), [`policyEngine.ts`](../../src/firewall/policyEngine.ts) |
| Demo and clarity | The live app, and `npm run demo` on your own machine |
