const KEY = "veriflow.workspace";
let memoryId: string | null = null;

function randomUuid(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  // randomUUID needs HTTPS or localhost. This covers plain HTTP on a local network.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Every visitor gets a private workspace. The id stays in this browser. */
export function workspaceId(): string {
  try {
    const stored = localStorage.getItem(KEY);
    if (stored) return stored;
    const created = randomUuid();
    localStorage.setItem(KEY, created);
    return created;
  } catch {
    return (memoryId ??= randomUuid());
  }
}

export async function api<T>(path: string, options: { method?: "GET" | "POST" | "PATCH"; body?: unknown } = {}): Promise<T> {
  const response = await fetch(path, {
    method: options.method ?? "GET",
    headers: { "x-veriflow-workspace": workspaceId(), ...(options.body === undefined ? {} : { "content-type": "application/json" }) },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const data = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!response.ok) throw new Error(data?.error ?? `The server answered with status ${response.status}`);
  return data as T;
}

/** Downloads need the workspace header, so a plain link does not work. */
export async function download(path: string, filename: string): Promise<void> {
  const response = await fetch(path, { headers: { "x-veriflow-workspace": workspaceId() } });
  if (!response.ok) throw new Error("The download failed");
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
