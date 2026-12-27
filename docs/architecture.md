# VeriFlow architecture

VeriFlow puts a checkpoint between AI agents and the systems they act on. Agents propose actions. The firewall scans each proposal, works out its exact effect, judges it against policy, and only then lets it run. Every step is written to a signed hash chain.

The design starts from one assumption: **the model may already be compromised.** No control depends on a model noticing an attack or behaving well.

## System overview

```mermaid
flowchart LR
    UI["Control Tower<br/>React"] <-->|"REST and WebSocket, one port"| API["Fastify API"]
    API --> SUP["Supervisor"]
    SUP --> W1["DevOpsAgent"] & W2["FinanceAgent"] & W3["DataAgent"] & W4["CommsAgent"]
    W1 & W2 & W3 & W4 --> FW
    EXT["Other agent frameworks"] -->|"POST /api/firewall/evaluate"| FW
    subgraph FW["VeriFlow firewall"]
        direction TB
        S["1. Scan"] --> D["2. Simulate"] --> P["3. Judge"]
    end
    P -->|allow| X["Execute with retries<br/>and circuit breakers"]
    P -->|needs approval| Q["Approval queue"]
    P -->|block| R["Reason and advice<br/>go back to the agent"]
    Q -->|approve or modify| X
    X --> DB[("SQLite<br/>sandbox, state, audit chain")]
    FW -.->|every decision| DB
```

| Module | Responsibility |
| --- | --- |
| `src/agents/orchestrator.ts` | Schedules the delegation graph, runs the agent loop, pauses, resumes, retries and commits |
| `src/agents/tools.ts` | Tool schemas and their effects on the sandbox |
| `src/agents/resilience.ts` | Backoff, circuit breaker, fault injection |
| `src/agents/scenarios.ts` | The four scripted scenarios |
| `src/firewall/engine.ts` | Runs scan, simulation and policy for one action, and builds the facts |
| `src/firewall/injectionScanner.ts` | Finds injection, secrets, card and ID numbers. Redacts and quarantines |
| `src/firewall/sqlAnalyzer.ts` | Allow list for agent SQL |
| `src/firewall/sandbox.ts` | Copy-on-write overlay and effect fingerprints |
| `src/firewall/policyEngine.ts` | Loads, validates and evaluates declarative rules |
| `src/firewall/auditChain.ts` | Hash chain, Ed25519 signatures, verification |
| `src/llm/` | Anthropic and OpenAI adapters, the simulator, and provider routing |
| `policies/default.yaml` | The default policy pack |

## The life of one action

```mermaid
sequenceDiagram
    participant A as Agent
    participant F as Firewall
    participant O as Operator
    participant T as Tool
    participant C as Audit chain
    A->>F: stripe.create_refund, $1,450
    F->>F: Validate schema, scan, simulate on an overlay, judge
    F->>C: Decision and effect fingerprint
    F-->>O: Paused: exact effect and risk score
    Note over A,O: State is in SQLite. The process can restart here.
    O->>F: Approve
    F->>F: Inspect again with live data and live policy
    alt Same effect as approved
        F->>T: Call with an idempotency key
        rect rgba(52, 211, 153, 0.12)
            Note over F,C: One SQLite transaction
            F->>F: Inspect once more, compare fingerprints
            F->>T: Commit the effect
            F->>C: Record the execution
        end
        T-->>A: Result, scanned and redacted
    else The data changed in the meantime
        F-->>O: New approval needed, marked "Effect changed"
    end
```

### 1. Scan

The scanner reads every string in the arguments. It first undoes common disguises: Unicode compatibility forms, zero-width characters, look-alike Cyrillic and Greek letters, and base64, hex and URL encoding. It also reads all fields together, because an attack can be split over several.

It looks for injection patterns with weighted scores, credentials, and payment card and Social Security numbers. Vault secrets are matched **exactly**, including encoded, reversed and spaced-out forms. The matching does not depend on what a secret looks like.

Tool **outputs** are scanned too. Hostile text is replaced with a quarantine notice before the model reads it, and secrets are redacted.

### 2. Simulate

A tool never writes to the store directly. It writes to a copy-on-write overlay. The preview runs the real tool code on an overlay and throws the overlay away. The execution runs the same code again and commits the overlay. The preview therefore cannot drift from the implementation, because there is only one implementation.

For SQL, the workspace's business tables are loaded into a separate in-memory SQLite database. The statement runs there, and the rows are compared by key. Two things follow:

- The row counts and dollar amounts are measured, not estimated from the query text. `WHERE 1=1` is recognized as a full-table write because every row changes.
- Agent SQL cannot reach policies, approvals or the audit chain. They are in a different database.

Statements must also pass an allow list that rejects `ATTACH`, `PRAGMA`, recursive queries, stacked statements, unknown functions and large joins.

The set of changes is hashed into an **effect fingerprint**.

### 3. Judge

The engine reduces the action to flat facts, such as `impact.dollars`, `sql.hasSnapshot` or `context.taint`. Each rule in the policy pack is a list of conditions on those facts:

```yaml
- id: refund-approval
  effect: require_approval
  when:
    - { fact: tool.name, op: eq, value: stripe.create_refund }
    - { fact: impact.dollars, op: gt, value: { param: limit } }
  params:
    limit: { label: Refund without approval, value: 250, min: 0, max: 5000, unit: usd }
```

- **Precedence** is block, then require approval, then allow. A tool without a grant is denied by default.
- **All rules run**, so the trace shows every rule that objected and every rule that passed, with the values it compared.
- **Evaluation is a pure function** of facts and rules. Replay uses this to judge recorded actions under the current policy, which shows what a policy change would have done before it matters.
- **Policy packs are validated at load time.** A misspelled parameter stops the server from starting. It cannot silently disable a guardrail.

The risk score is a separate sum of visible factors. It helps a person decide. It never decides by itself.

## Ideas worth a closer look

**Approval is bound to an effect, not to a request.** Most approval flows approve a tool call. Between approval and execution the data can change, and the same call then does something else. VeriFlow stores the fingerprint of the effect the operator saw. If a fresh simulation gives another fingerprint, the approval no longer applies.

**Check and commit are one transaction.** The last inspection and the write run in one synchronous SQLite transaction, so nothing can change between them. A policy that was tightened a moment ago also applies.

**Taint follows information.** An agent that reads outside text becomes `untrusted`, and an agent that reads an injection becomes `hostile`. The taint passes to agents that use its results. A hostile agent loses email, money, SQL writes, secrets and privileged tools for the rest of the run. It keeps internal Slack, so it can still raise the alarm. This holds even if the attack text used no known pattern for the action that follows.

**Limits apply to totals.** Five refunds of $200 count as one refund of $1,000. The rule adds up what the workflow has already executed.

**A block is a message to the agent.** The result names the rule and the safe way forward. In the SQL scenario the agent uses that advice to take a snapshot and narrow its delete.

## Orchestration and state

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> running: dependencies finished
    running --> paused: action needs approval
    paused --> pending: operator decides
    running --> completed
    running --> failed
    running --> pending: server restart
```

The supervisor returns a graph of delegations. Runs without open dependencies start in parallel. Each agent run stores its transcript, its queue of tool calls and its current action after every step.

- **Pause** ends the in-process work completely. A paused run costs no memory or timer.
- **Resume** loads the stored state and continues at the same action.
- **Recovery** runs at startup. It closes interrupted spans and continues unfinished workflows. The effect of an action, its audit entry and the agent's new state are committed together, so a finished action is not repeated.
- **Decisions are first come, first served.** A conditional update guarantees that two operators cannot both decide.

## Fault tolerance

| Failure | Response |
| --- | --- |
| Upstream returns 429 or 503 | Up to 3 attempts with exponential backoff and jitter. `Retry-After` sets the minimum wait |
| Upstream stays down | A circuit breaker per system and workspace opens after 3 failures and lets one probe through after 10 seconds |
| Slack is unavailable | The message takes the email route as a **new** action that passes the firewall from the start |
| LLM provider fails | The SDK retries, then the run moves to the next provider and finally to the simulator |
| Model refuses, is cut off or returns a broken plan | Treated as a provider failure. Tool calls from such a reply never run |
| Unknown tool or wrong arguments | The schema check returns a clear error to the agent |
| Agent loops | A limit of 12 turns per run and a rate limit per agent |
| Data changes during a check | The action is inspected again, up to 3 times |

The **Fault injection** menu in the UI triggers the first three.

## Audit chain

Each entry holds canonical JSON, and:

```text
payloadHash = SHA-256(payload)
hash        = SHA-256(seq \n createdAt \n kind \n payloadHash \n previousHash)
signature   = Ed25519(hash)
```

| Attack | Detected by |
| --- | --- |
| Edit a payload | Payload hash |
| Edit any other field | Entry hash |
| Remove or reorder entries | Sequence numbers and links |
| Remove the newest entries | The stored head of the chain |
| Rewrite the chain and recompute every hash | Signatures |

The server checks everything. The browser separately recomputes all SHA-256 hashes from the export. `scripts/verify-export.mjs` verifies an exported file offline, signatures included.

An attacker who holds both the database and the signing key can forge a chain. In production, set `AUDIT_SIGNING_KEY` from a secret manager and publish the head hash to a second system.

## LLM layer

`Brain` has three methods: `plan`, `act` and `summarize`. The Anthropic adapter, the OpenAI adapter and the simulator implement it.

- The supervisor uses structured output, and the plan is validated again for unknown agents, duplicates and cycles.
- Provider-native blocks are stored and sent back unchanged, so thinking blocks and tool calls stay valid over many turns.
- Requests carry no sampling parameters, prefill or forced tool choice, because current Claude models reject them.
- The four scenarios always use scripted agents. A current model would often refuse the injected request, and then the demo would show the model's caution and not the firewall.
- **The firewall runs the same code in every mode.** Only the agents' choices are simulated.
- A daily token budget protects a public demo. Above it, runs use the simulator.

## Latency

The firewall makes no network or model calls, so its cost is local compute. The Control Tower shows the measured time per action, also in simulator mode. Independent delegations run in parallel, small worker models handle the steps, and prompt caching covers repeated context.

## Multi-tenancy and scale

Every visitor gets an anonymous workspace, with its own data, policies, approvals and audit chain. The id is a random UUID that stays in the browser and works like an access token. Idle workspaces are deleted after 72 hours.

SQLite allows one process per database, which fits a demo or one team. To scale out:

1. Move `Repo` to PostgreSQL. All SQL for control-plane data is in that class and in `AuditChain`.
2. Replace the in-process scheduler with a queue. Run state is already stored after each step.
3. Send `StreamHub` events through Redis or NATS. Events are hints, and clients reload over REST.

## Known limits

- **The tools act on a sandbox.** Stripe, GitHub, Slack, email and IAM are realistic stand-ins stored in SQLite. A real connector needs a way to preview its effect, such as a dry-run endpoint or a read before the write.
- **Pattern matching misses new injections.** This is why grants, taint and simulation do not depend on the scanner alone.
- **There are no operator accounts.** The demo has no login by design. Production needs single sign-on, roles for approvers and a rule that nobody approves their own request.
- **The gateway gives verdicts and does not execute.** A framework that calls `/api/firewall/evaluate` must enforce the answer.
