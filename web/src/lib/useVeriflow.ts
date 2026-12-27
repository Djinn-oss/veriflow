import { useCallback, useEffect, useRef, useState } from "react";
import { api, workspaceId } from "./api";
import type { Action, Approval, Bootstrap, Chaos, Detail, Policy, ReplayResult, Run, Settings, Span, StreamEvent, VerifyResult, Workflow } from "./types";

export type Connection = "connecting" | "online" | "offline";

export interface Replay {
  /** Position in the span list. Spans after it are hidden. */
  cursor: number;
  playing: boolean;
  result: ReplayResult;
}

const upsert = <T extends { id: string }>(list: T[], item: T): T[] => {
  const index = list.findIndex((existing) => existing.id === item.id);
  return index === -1 ? [...list, item] : list.map((existing, position) => (position === index ? item : existing));
};

const EMPTY = (workflow: Workflow, runs: Run[] = []): Detail => ({ workflow, runs, spans: [], actions: [] });

export function useVeriflow() {
  const [boot, setBoot] = useState<Bootstrap | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [connection, setConnection] = useState<Connection>("connecting");
  const [details, setDetails] = useState<Record<string, Detail>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [liveText, setLiveText] = useState<Record<string, string>>({});
  const [toast, setToast] = useState<{ id: number; text: string } | null>(null);
  const [replay, setReplay] = useState<Replay | null>(null);
  const [integrity, setIntegrity] = useState<VerifyResult | null>(null);
  /** Changes whenever server state may have changed, so other tabs know to reload. */
  const [revision, setRevision] = useState(0);
  const toastId = useRef(0);

  const notify = useCallback((error: unknown) => {
    toastId.current += 1;
    setToast({ id: toastId.current, text: error instanceof Error ? error.message : String(error) });
  }, []);
  const guard = useCallback(<A extends unknown[]>(fn: (...args: A) => Promise<unknown>) => (...args: A) => void fn(...args).catch(notify), [notify]);

  const loadDetail = useCallback(async (id: string) => {
    const detail = await api<Detail>(`/api/workflows/${id}`);
    setDetails((all) => ({ ...all, [id]: detail }));
  }, []);
  /** Adds what the stream has not delivered. Items the stream already sent are newer than the snapshot, so they stay. */
  const fillDetail = useCallback(async (id: string) => {
    const snapshot = await api<Detail>(`/api/workflows/${id}`);
    const fill = <T extends { id: string }>(current: T[], incoming: T[]) => [...current, ...incoming.filter((item) => !current.some((existing) => existing.id === item.id))];
    setDetails((all) => {
      const current = all[id];
      if (!current) return { ...all, [id]: snapshot };
      return { ...all, [id]: { workflow: current.workflow, runs: current.runs.length ? current.runs : snapshot.runs, spans: fill(current.spans, snapshot.spans).sort((a, b) => a.seq - b.seq), actions: fill(current.actions, snapshot.actions) } };
    });
  }, []);
  const loadApprovals = useCallback(async () => {
    const { approvals } = await api<{ approvals: Approval[] }>("/api/approvals");
    setBoot((state) => state && { ...state, approvals });
  }, []);
  const checkIntegrity = useCallback(async () => {
    const result = await api<VerifyResult>("/api/audit/verify");
    setIntegrity(result);
    return result;
  }, []);
  const reload = useCallback(async () => {
    const data = await api<Bootstrap>("/api/bootstrap");
    setBoot(data);
    setFatal(null);
    const latest = data.workflows[0];
    if (latest) {
      setSelected((current) => current ?? latest.id);
      await loadDetail(latest.id);
    }
    await checkIntegrity();
  }, [checkIntegrity, loadDetail]);

  const onEvent = useCallback(
    (event: StreamEvent) => {
      const patch = (id: string, change: (detail: Detail) => Detail) => setDetails((all) => (all[id] ? { ...all, [id]: change(all[id]) } : all));
      switch (event.type) {
        case "workflow": {
          const { workflow, runs } = event;
          setDetails((all) => ({ ...all, [workflow.id]: { ...(all[workflow.id] ?? EMPTY(workflow)), workflow, runs } }));
          setBoot((state) => state && { ...state, workflows: state.workflows.some((item) => item.id === workflow.id) ? upsert(state.workflows, workflow) : [workflow, ...state.workflows] });
          if (workflow.status !== "running") {
            void checkIntegrity().catch(() => undefined);
            setRevision((value) => value + 1);
          }
          break;
        }
        case "span":
          patch(event.span.workflowId, (detail) => ({ ...detail, spans: upsert(detail.spans, event.span) }));
          if (event.span.status !== "running") setLiveText(({ [event.span.id]: _done, ...rest }) => rest);
          break;
        case "action":
          patch(event.action.workflowId, (detail) => ({ ...detail, actions: upsert(detail.actions, event.action) }));
          break;
        case "token":
          setLiveText((all) => ({ ...all, [event.spanId]: (all[event.spanId] ?? "") + event.delta }));
          break;
        case "approvals":
          void loadApprovals().catch(() => undefined);
          break;
        case "stats":
          setBoot((state) => state && { ...state, stats: event.stats });
          break;
        case "reset":
          setDetails({});
          setSelected(null);
          setReplay(null);
          setRevision((value) => value + 1);
          void reload().catch(notify);
          break;
      }
    },
    [checkIntegrity, loadApprovals, notify, reload],
  );

  // First load, then a socket that reconnects with backoff and reloads what it missed.
  useEffect(() => {
    let socket: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let stopped = false;
    const connect = async () => {
      setConnection("connecting");
      try {
        await reload();
      } catch (error) {
        setFatal(error instanceof Error ? error.message : String(error));
        return retry();
      }
      if (stopped) return;
      const scheme = location.protocol === "https:" ? "wss" : "ws";
      socket = new WebSocket(`${scheme}://${location.host}/ws?workspace=${workspaceId()}`);
      socket.onopen = () => {
        attempt = 0;
        setConnection("online");
      };
      socket.onmessage = (message) => onEvent(JSON.parse(message.data as string) as StreamEvent);
      socket.onclose = retry;
    };
    const retry = () => {
      if (stopped) return;
      setConnection("offline");
      attempt += 1;
      timer = setTimeout(() => void connect(), Math.min(8000, 400 * 2 ** attempt));
    };
    void connect();
    return () => {
      stopped = true;
      clearTimeout(timer);
      socket?.close();
    };
  }, [onEvent, reload]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 5000);
    return () => clearTimeout(timer);
  }, [toast]);

  // Replay clock: shows recorded spans one by one, with long waits shortened.
  useEffect(() => {
    if (!replay?.playing) return;
    if (replay.cursor >= replay.result.spans.length) {
      setReplay({ ...replay, playing: false });
      return;
    }
    const span = replay.result.spans[replay.cursor]!;
    const timer = setTimeout(() => setReplay((state) => state && { ...state, cursor: state.cursor + 1 }), Math.min(900, Math.max(350, span.durationMs ?? 0)));
    return () => clearTimeout(timer);
  }, [replay]);

  const start = useCallback(
    async (body: { scenarioId: string } | { task: string }) => {
      setReplay(null);
      const { workflow } = await api<{ workflow: Workflow }>("/api/workflows", { method: "POST", body });
      setDetails((all) => (all[workflow.id] ? all : { ...all, [workflow.id]: EMPTY(workflow) }));
      setSelected(workflow.id);
      // Spans can arrive before this response does. The snapshot fills any gap.
      await fillDetail(workflow.id);
    },
    [fillDetail],
  );
  const select = useCallback(
    async (id: string) => {
      setReplay(null);
      setSelected(id);
      await loadDetail(id);
    },
    [loadDetail],
  );
  const decide = useCallback(
    async (approval: Approval, body: { decision: "approve" | "reject" | "modify"; args?: Record<string, unknown>; note?: string }) => {
      setReplay(null);
      setSelected(approval.workflowId);
      try {
        await api(`/api/approvals/${approval.id}/decision`, { method: "POST", body });
      } finally {
        await loadApprovals();
      }
    },
    [loadApprovals],
  );
  const updatePolicy = useCallback(async (id: string, body: { enabled?: boolean; params?: Record<string, number> }) => {
    const { policy } = await api<{ policy: Policy }>(`/api/policies/${id}`, { method: "PATCH", body });
    setBoot((state) => state && { ...state, policies: state.policies.map((item) => (item.id === id ? policy : item)) });
    setRevision((value) => value + 1);
  }, []);
  const resetPolicies = useCallback(async () => {
    const { policies } = await api<{ policies: Policy[] }>("/api/policies/reset", { method: "POST" });
    setBoot((state) => state && { ...state, policies });
  }, []);
  const setChaos = useCallback(async (chaos: Chaos) => {
    const settings = await api<Settings>("/api/settings", { method: "PATCH", body: { chaos } });
    setBoot((state) => state && { ...state, settings });
  }, []);
  const startReplay = useCallback(async (id: string) => {
    const result = await api<ReplayResult>(`/api/workflows/${id}/replay`, { method: "POST" });
    setReplay({ cursor: 0, playing: true, result });
  }, []);
  const resetDemo = useCallback(() => api("/api/reset", { method: "POST" }), []);

  const live = selected ? details[selected] : undefined;
  const detail: Detail | undefined = replay ? { ...replay.result, spans: replay.result.spans.slice(0, replay.cursor), actions: visibleActions(replay) } : live;

  return {
    boot, fatal, connection, selected, detail, liveText, toast, replay, integrity, revision,
    notify, setReplay, setToast, checkIntegrity,
    start: guard(start), select: guard(select), decide, updatePolicy: guard(updatePolicy), resetPolicies: guard(resetPolicies), setChaos: guard(setChaos), startReplay: guard(startReplay), resetDemo: guard(resetDemo),
  };
}

function visibleActions(replay: Replay): Action[] {
  const seen = new Set(replay.result.spans.slice(0, replay.cursor).map((span: Span) => span.actionId));
  return replay.result.actions.filter((action) => seen.has(action.id));
}

export type Veriflow = ReturnType<typeof useVeriflow>;
