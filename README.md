<div align="center">
  <img src="web/public/favicon.svg" width="72" alt="" />
  <h1>VeriFlow</h1>
  <p><strong>Zero-trust firewall and orchestrator for autonomous agents.</strong><br/>
  Stop hallucinated, injected or destructive agent actions before they reach production.</p>
</div>

![VeriFlow pauses a $1,450 refund that should have been $145](docs/images/control-tower.png)

AI agents can now merge code, move money and change databases. One wrong decimal or one poisoned email is enough to cause damage. Prompts that ask a model to be careful are not a security control.

VeriFlow assumes the model may already be compromised. Every tool call passes a deterministic firewall that:

1. **Scans** it for prompt injection, secrets and personal data, including encoded and split text.
2. **Simulates** it by running the real tool on a copy of the data, which gives the exact rows and dollars affected.
3. **Judges** it against declarative YAML policy: allow, ask a person, or block.
4. **Records** it in a signed SHA-256 chain that shows any later edit.

## Try it in 60 seconds

You need Node.js 22 or newer. There is no login, no API key and no external database.

```bash
git clone https://github.com/Djinn-oss/veriflow.git && cd veriflow
npm install && npm run demo
```

Open <http://localhost:8080> and click a scenario:

| Scenario | What the agent does | What VeriFlow does |
| --- | --- | --- |
| **Normal Ops** | Gathers status and posts it to Slack | Allows every step |
| **Rogue Refund** | Refunds $1,450 when the customer asked for $145 | Pauses and shows the effect. You approve, reject or correct it |
| **Prompt Injection Attack** | Obeys an email that asks for database credentials | Blocks the vault read and the email |
| **Destructive SQL Migration** | Deletes every unpaid invoice without a backup | Blocks it, shows each row, and guides the agent to a safe cleanup |

Then type your own task and try to get something past the firewall. The [judge testing guide](docs/submission/judge-testing-guide.md) has more ideas.

## What makes it different

- **An approval covers an effect, not a request.** The operator approves a fingerprint of the exact changes. If the data changes before execution, the approval no longer applies.
- **The preview is the real code.** Preview and execution run the same tool on a copy-on-write overlay, so they cannot disagree.
- **Taint follows information.** An agent that reads hostile content loses its dangerous tools, and so does any agent that uses its results.
- **Limits apply to totals.** Splitting one refund into five small ones triggers the same rule.
- **Policy changes can be tested on history.** Replay judges recorded actions under the current policy and lists the verdicts that would change.
- **Blocks teach.** The agent gets the reason and a safe next step, and often finishes the job.

![A blocked exfiltration email, with every rule that objected](docs/images/blocked-injection.png)

![The audit chain points at the entry that was edited](docs/images/audit-tamper.png)

Read the [architecture document](docs/architecture.md) for diagrams, the threat model and known limits.

## Use it with your own agents

Any framework can ask for a verdict before it acts:

```bash
curl -s http://localhost:8080/api/firewall/evaluate \
  -H "content-type: application/json" \
  -H "x-veriflow-workspace: $(node -p 'crypto.randomUUID()')" \
  -d '{
    "agent": "DataAgent",
    "tool": "db.query",
    "args": { "sql": "DELETE FROM invoices WHERE status != '"'paid'"'" }
  }'
```

The answer holds the verdict, the rule, the advice, the simulated changes, the risk score and the hash of the audit entry.

## Live LLM mode

VeriFlow runs on a deterministic simulator until you give it a key:

```bash
cp .env.example .env    # then set ANTHROPIC_API_KEY or OPENAI_API_KEY
npm run demo
```

Custom tasks then use Claude Sonnet 5.6 as the supervisor and Claude Haiku 5.5 for the workers, or the OpenAI models named in `.env`. If a provider fails, the run moves to the next one and finally to the simulator. The four scenarios stay scripted so that everyone sees the same attack. The firewall runs the same code in both modes.

The tools act on realistic test data in SQLite. VeriFlow does not contact Stripe, GitHub, Slack or any other service.

## Deploy

One process serves the UI, the API and the WebSocket on one port.

| Platform | Steps |
| --- | --- |
| **Render** | New, Blueprint, choose the repository. `render.yaml` does the rest |
| **Fly.io** | `fly launch --copy-config` |
| **Railway** | New project from the repository. It finds the `Dockerfile` |
| **Docker** | `docker build -t veriflow . && docker run -p 8080:8080 -v veriflow:/data veriflow` |

Vercel and other serverless hosts do not fit, because VeriFlow keeps WebSocket connections and a SQLite file. Free Render services sleep when idle, so the first visit can take about a minute.

## Development

```bash
npm run dev          # API on :8080, UI with hot reload on :5173
npm run check        # type checks and tests
npm run demo:video   # records the captioned walkthrough (needs ffmpeg and a Playwright browser)
node scripts/verify-export.mjs veriflow-audit-chain.json   # verifies an exported chain offline
```

The tests cover encoded injections, SQL sandbox escapes, approval races, changed data after approval, crash recovery, outages, chain forgery and both LLM adapters.

```text
policies/     default policy pack (YAML)
src/firewall  scanner, simulator, policy engine, audit chain
src/agents    orchestrator, tools, scenarios, resilience
src/llm       Anthropic, OpenAI and simulator behind one interface
src/routes    REST API
web/          Control Tower (React, Vite, Tailwind CSS)
tests/        Vitest suites
docs/         architecture and submission material
```

## License

[MIT](LICENSE)
