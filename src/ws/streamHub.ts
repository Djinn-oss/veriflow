import type { WebSocket } from "ws";
import type { Action, Span, Stats, Workflow } from "../db/repo.js";

export type RunView = { id: string; delegationId: string; agent: string; objective: string; dependsOn: string[]; status: string; result: string; taint: string };

export type StreamEvent =
  | { type: "workflow"; workflow: Workflow; runs: RunView[] }
  | { type: "span"; span: Span }
  | { type: "action"; action: Action }
  | { type: "token"; workflowId: string; spanId: string; delta: string }
  | { type: "approvals"; count: number }
  | { type: "stats"; stats: Stats }
  | { type: "reset" };

const HEARTBEAT_MS = 25_000;
const MAX_BUFFERED_BYTES = 1_000_000;
const MAX_SOCKETS_PER_WORKSPACE = 10;

/** Sends events to the browsers of one workspace. Events are hints: every fact is also in SQLite. */
export class StreamHub {
  private readonly rooms = new Map<string, Set<WebSocket>>();
  private readonly alive = new WeakSet<WebSocket>();
  private readonly timer = setInterval(() => this.heartbeat(), HEARTBEAT_MS);

  constructor() {
    this.timer.unref();
  }

  join(workspaceId: string, socket: WebSocket): void {
    const room = this.rooms.get(workspaceId) ?? new Set<WebSocket>();
    if (room.size >= MAX_SOCKETS_PER_WORKSPACE) {
      socket.close(1013, "Too many connections");
      return;
    }
    this.rooms.set(workspaceId, room);
    room.add(socket);
    this.alive.add(socket);
    socket.on("pong", () => this.alive.add(socket));
    socket.on("error", () => socket.terminate());
    socket.on("close", () => {
      room.delete(socket);
      if (room.size === 0 && this.rooms.get(workspaceId) === room) this.rooms.delete(workspaceId);
    });
  }

  publish(workspaceId: string, event: StreamEvent): void {
    const room = this.rooms.get(workspaceId);
    if (!room) return;
    const message = JSON.stringify(event);
    for (const socket of room) {
      if (socket.readyState !== socket.OPEN) continue;
      // A client that cannot keep up is dropped. It reconnects and reloads the state over REST.
      if (socket.bufferedAmount > MAX_BUFFERED_BYTES) socket.terminate();
      else socket.send(message);
    }
  }

  connections(): number {
    return [...this.rooms.values()].reduce((sum, room) => sum + room.size, 0);
  }

  close(): void {
    clearInterval(this.timer);
    for (const room of this.rooms.values()) for (const socket of room) socket.close(1001, "Server shutting down");
  }

  private heartbeat(): void {
    for (const room of this.rooms.values()) {
      for (const socket of room) {
        if (!this.alive.has(socket)) socket.terminate();
        else {
          this.alive.delete(socket);
          socket.ping();
        }
      }
    }
  }
}
