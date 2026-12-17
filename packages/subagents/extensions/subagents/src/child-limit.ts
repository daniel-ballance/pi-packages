const capBrand = Symbol("positive child limit");

type Cap = number & { readonly [capBrand]: true };

export type ChildLimit =
  | { readonly kind: "off" }
  | { readonly kind: "capped"; readonly max: Cap }
  | { readonly kind: "unlimited" };

const INVALID_MAX_CHILDREN = "maxChildren must be a positive integer, 0 to disable spawning, or -1 for no limit";

function isCap(max: number): max is Cap {
  return Number.isSafeInteger(max) && max >= 1;
}

function capped(max: number): ChildLimit {
  if (!isCap(max)) throw new Error(INVALID_MAX_CHILDREN);
  return { kind: "capped", max };
}

export const OMITTED_CHILD_LIMIT: ChildLimit = capped(4);

export interface Capacity {
  limit: number | "unlimited";
  live: number;
  available: number;
}

export function parseChildLimit(value: unknown): ChildLimit {
  if (value === undefined) return OMITTED_CHILD_LIMIT;
  if (value === 0) return { kind: "off" };
  if (value === -1) return { kind: "unlimited" };
  if (typeof value !== "number") throw new Error(INVALID_MAX_CHILDREN);
  return capped(value);
}

export function allows(limit: ChildLimit, total: number): boolean {
  switch (limit.kind) {
    case "off": return false;
    case "capped": return total <= limit.max;
    case "unlimited": return true;
    default: {
      const _exhaustive: never = limit;
      throw new Error(`Unhandled child limit: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

export function permanentRefusal(limit: ChildLimit, count: number): string | undefined {
  switch (limit.kind) {
    case "off":
      return "Spawning is disabled by policy.";
    case "capped":
      return count <= limit.max ? undefined : `Live-child limit (${reportedLimit(limit)}) cannot fit ${count} children.`;
    case "unlimited":
      return undefined;
    default: {
      const _exhaustive: never = limit;
      throw new Error(`Unhandled child limit: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

export function capacityOf(limit: ChildLimit, live: number): Capacity {
  const reported = reportedLimit(limit);
  switch (limit.kind) {
    case "off":
      return { limit: reported, live, available: 0 };
    case "capped":
      return { limit: reported, live, available: Math.max(0, limit.max - live) };
    case "unlimited":
      return { limit: reported, live, available: Number.MAX_SAFE_INTEGER };
    default: {
      const _exhaustive: never = limit;
      throw new Error(`Unhandled child limit: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

export function capacityReachedText(capacity: Pick<Capacity, "limit" | "live">): string {
  return `Live-child limit (${capacity.limit}) reached (${capacity.live} live); close an idle child first.`;
}

export function reportedLimit(limit: ChildLimit): Capacity["limit"] {
  switch (limit.kind) {
    case "off": return 0;
    case "capped": return limit.max;
    case "unlimited": return "unlimited";
    default: {
      const _exhaustive: never = limit;
      throw new Error(`Unhandled child limit: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

export function limitLabel(reported: unknown): string | undefined {
  if (reported === "unlimited") return "no child limit";
  if (typeof reported === "number" && Number.isSafeInteger(reported) && reported >= 0) return `max ${reported} children`;
  return undefined;
}

interface TrackedChild {
  id: string;
  status: string;
  pid?: number;
  uncertainSubmission?: unknown;
  uiRequests?: unknown[];
}

const isLive = (child: TrackedChild) => typeof child.pid === "number" && child.pid > 0;

/** Eligibility hints, not authorization: policy and process state are rechecked at invocation. */
export function recoverySummary(children: readonly TrackedChild[], capacity: Capacity) {
  const ids = (predicate: (child: TrackedChild) => boolean) => children.filter(predicate).map(child => child.id);
  return {
    capacity,
    idleIds: ids(child => isLive(child) && child.status === "idle" && !child.uncertainSubmission),
    uncertainIds: ids(child => !!child.uncertainSubmission),
    guidance: "Inspect before closing idle children. Capacity is a snapshot, not a reservation.",
    candidates: {
      send: ids(child => isLive(child) && child.status === "idle" && !child.uncertainSubmission),
      wait: ids(child => ["starting", "working"].includes(child.status)),
      respond: ids(child => isLive(child) && child.status === "waiting_input" && !child.uncertainSubmission && !!child.uiRequests?.length),
      resume: ids(child => !isLive(child) && child.status === "stopped" && !child.uncertainSubmission),
    },
  };
}
