# Devpost submission text

Copy each section into the matching Devpost field. Two links at the end need your own addresses.

**Project name:** VeriFlow

**Elevator pitch:** A zero-trust firewall for AI agents. It scans, simulates and judges every action before it runs, and pauses for a person when the stakes are high.

---

## Inspiration

AI agents are getting real permissions: merge this pull request, refund that customer, clean up this table. The usual safety measure is a prompt that asks the model to be careful. A prompt is not an access control. One poisoned email, or one decimal in the wrong place, and the agent does the wrong thing with valid credentials.

Networks solved a similar problem with zero trust: do not trust the caller, check every request. We wanted the same for agent actions.

## What it does

A Supervisor agent splits a task and delegates it to four specialists for DevOps, finance, data and communication. Between the agents and their tools sits the VeriFlow firewall. For every tool call it:

- **scans** the input and output for prompt injection, secrets and personal data, including encoded text;
- **simulates** the call on a copy of the data, so it knows the exact rows and dollars affected;
- **judges** it with declarative YAML policy: allow, ask a person, or block with advice;
- **records** the decision in a signed SHA-256 chain.

The Control Tower shows all of this live. You can approve, reject or correct a paused action, change a policy limit and run again, replay an old run under the current policy, and tamper with the audit log to see it get caught.

Four one-click scenarios show a safe workflow, a refund with a slipped decimal, a prompt injection attack and a destructive SQL statement. You can also type any task and try to get past the firewall.

## How we built it

The backend is strict TypeScript on Node.js with Fastify, Zod and SQLite. The UI is React with Tailwind CSS and gets its events over a WebSocket. One process and one port serve everything.

Custom tasks can run on Claude or OpenAI models. Without a key, a deterministic simulator makes the agents' choices, so judges can test at once. The firewall runs the same code in both modes.

The parts we are most careful about:

- **Preview and execution are the same code.** Tools write to a copy-on-write overlay. A preview discards it, and an execution commits it.
- **Approvals are bound to an effect.** We hash the exact changes the operator saw. If the data changes before execution, the hash differs and a new approval is needed.
- **Check and commit are one transaction**, so nothing can change in between.
- **State is stored after every step.** A paused agent survives a restart and continues at the same action.

## Challenges we ran into

**The gap between approval and execution.** An approved call can do something different a minute later, because the data changed. This led us to effect fingerprints and a second check inside the write transaction.

**Letting agents write SQL safely.** Reading the query text is not enough. `WHERE 1=1` looks like a filter and changes everything. We run each statement on an in-memory copy and compare the rows. This also keeps agent SQL away from the policies and the audit log.

**Keeping secrets out of the evidence.** Our own test found a credential in the recorded policy facts of a blocked email. The block had worked, but the log would have leaked the secret. Facts are now built from redacted arguments, and a test guards it.

## Accomplishments that we're proud of

- The firewall holds even when the agent is fully compromised. In the injection scenario we script an agent that obeys the attacker, and several rules stop it independently.
- Blocked agents often recover. The firewall tells them the safe way, and in the SQL scenario the agent uses it to finish the job.
- More than 100 automated tests cover sandbox escapes, approval races, crash recovery, outages and forged audit logs.

## What we learned

Agent safety is mostly systems engineering. Transactions, least privilege, idempotency and good error messages did more for us than any prompt. We also learned that a preview earns trust only when it is exact.

## What's next for VeriFlow

- Connectors for real services, each with a preview of its effect
- An MCP proxy, so existing agents get the firewall without code changes
- Single sign-on, approver roles and approvals in Slack
- A hosted version, with an open-source core and paid plans for teams that need long audit retention and compliance exports

## Built with

typescript, node.js, fastify, react, vite, tailwindcss, sqlite, websocket, zod, anthropic-claude, openai, vitest, playwright, docker

## Image gallery

Upload these three files from `docs/images/`, in this order. The first one becomes a good thumbnail.

| File | Caption |
| --- | --- |
| [`control-tower.png`](../images/control-tower.png) | A refund with a slipped decimal waits for a person |
| [`blocked-injection.png`](../images/blocked-injection.png) | A compromised agent is stopped, with every rule that objected |
| [`audit-tamper.png`](../images/audit-tamper.png) | The audit chain points at the entry that was edited |

## Links

- Code: https://github.com/Djinn-oss/veriflow
- Live demo: *add your Render or Fly.io address*
- Video: *add your YouTube address*
