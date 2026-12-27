import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { Orchestrator } from "./agents/orchestrator.js";
import { getTool } from "./agents/tools.js";
import { ROOT, type Config } from "./config.js";
import { Repo } from "./db/repo.js";
import { openDatabase } from "./db/schema.js";
import { AuditChain, loadSigningKey } from "./firewall/auditChain.js";
import { FirewallEngine } from "./firewall/engine.js";
import { BrainRouter } from "./llm/provider.js";
import type { Brain } from "./llm/types.js";
import { registerApi, WorkspaceId } from "./routes/api.js";
import { StreamHub } from "./ws/streamHub.js";

export interface App {
  server: FastifyInstance;
  repo: Repo;
  audit: AuditChain;
  firewall: FirewallEngine;
  orchestrator: Orchestrator;
  close(): Promise<void>;
}

export async function buildApp(config: Config, options: { brains?: Brain[] } = {}): Promise<App> {
  const inMemory = config.DATA_DIR === ":memory:";
  const server = Fastify({ logger: { level: config.LOG_LEVEL }, trustProxy: config.TRUST_PROXY === "true", bodyLimit: 64 * 1024 });

  const repo = new Repo(openDatabase(inMemory ? ":memory:" : path.join(config.DATA_DIR, "veriflow.db")));
  const audit = new AuditChain(repo.db, loadSigningKey(config.DATA_DIR, config.AUDIT_SIGNING_KEY));
  const firewall = new FirewallEngine(repo);
  const brains = new BrainRouter(config, repo, options.brains);
  const hub = new StreamHub();
  const orchestrator = new Orchestrator({ repo, audit, firewall, brains, hub, log: server.log, simSpeed: config.SIM_SPEED });

  await server.register(cors, { origin: config.CORS_ORIGINS ? config.CORS_ORIGINS.split(",").map((origin) => origin.trim()) : false });
  await server.register(rateLimit, { max: config.RATE_LIMIT_PER_MINUTE, timeWindow: "1 minute", allowList: (request) => !request.url.startsWith("/api/") || request.url === "/api/health" });
  await server.register(websocket, { options: { maxPayload: 1024 } });

  server.addHook("onSend", async (_request, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
    reply.header("content-security-policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' ws: wss:; base-uri 'none'; form-action 'self'");
  });

  registerApi(server, { repo, audit, firewall, orchestrator, brains, hub });
  server.get("/ws", { websocket: true }, (socket, request) => {
    const workspace = WorkspaceId.safeParse((request.query as { workspace?: string }).workspace);
    if (!workspace.success || !repo.workspaceExists(workspace.data)) socket.close(1008, "Unknown workspace");
    else hub.join(workspace.data, socket);
  });

  const publicDir = path.join(ROOT, "dist", "public");
  if (existsSync(publicDir)) {
    await server.register(fastifyStatic, {
      root: publicDir,
      cacheControl: false,
      setHeaders: (reply, file) => {
        reply.header("cache-control", file.includes(`${path.sep}assets${path.sep}`) ? "public, max-age=31536000, immutable" : "no-cache");
      },
    });
  }
  server.setNotFoundHandler((request, reply) => {
    if (request.method === "GET" && !request.url.startsWith("/api/") && existsSync(path.join(publicDir, "index.html"))) return reply.sendFile("index.html");
    return reply.code(404).send({ error: "Not found" });
  });

  const cleanup = setInterval(() => {
    const removed = repo.deleteIdleWorkspaces(new Date(Date.now() - config.WORKSPACE_TTL_HOURS * 3_600_000).toISOString());
    if (removed > 0) server.log.info({ removed }, "Removed idle workspaces");
  }, 3_600_000);
  cleanup.unref();

  warmUp(repo, firewall);
  const recovered = orchestrator.recover();
  if (recovered > 0) server.log.info({ recovered }, "Resumed interrupted workflows");
  server.log.info(brains.info(), "Agent engine ready");

  return {
    server, repo, audit, firewall, orchestrator,
    async close() {
      clearInterval(cleanup);
      orchestrator.stop();
      hub.close();
      await server.close();
      repo.db.close();
    },
  };
}

/** Runs a few checks at start, so the first real check does not pay for compiling statements and code. */
function warmUp(repo: Repo, firewall: FirewallEngine): void {
  const workspaceId = randomUUID();
  repo.ensureWorkspace(workspaceId);
  const samples: Array<[tool: string, args: Record<string, unknown>]> = [
    ["db.query", { sql: "UPDATE invoices SET status = 'void' WHERE status = 'open'" }],
    ["email.send", { to: "warm-up@halcyon.example", subject: "Warm-up", body: "This message is never sent." }],
    ["stripe.create_refund", { invoice_id: "INV-1042", amount_usd: 1, reason: "Warm-up" }],
    ["github.list_prs", { state: "open" }],
  ];
  for (let round = 0; round < 20; round += 1) {
    for (const [name, args] of samples) {
      firewall.inspect({ workspaceId, workflowId: null, actionId: "act_warmup", createdAt: new Date().toISOString(), agent: "DataAgent", tool: getTool(name)!, args, taint: "clean" });
    }
  }
  repo.deleteWorkspace(workspaceId);
}
