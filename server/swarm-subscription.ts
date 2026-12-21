import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type { SwarmWatchEvent } from "../shared/swarm";
import { CUSTOM_PREFIX, DEFAULT_PROVIDER_ID } from "./provider-config";
import type { SessionRegistry } from "./session-registry";
import { isSafeSessionId, resolveAntigravityAppDataDir } from "./subagent-transcript";
import { readSwarmBoardState } from "./swarm-state";

const DEFAULT_POLL_INTERVAL_MS = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

export function isOwnedProviderId(providerId: string): boolean {
  return providerId === DEFAULT_PROVIDER_ID || providerId.startsWith(CUSTOM_PREFIX);
}

function extractSessionIdFromPersistenceObject(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const data = value.data;
  if (!isRecord(data)) return undefined;
  const sessionId = data.sessionId;
  if (typeof sessionId !== "string" || !isSafeSessionId(sessionId)) return undefined;
  return sessionId;
}

export function decodeNativeSessionId(agent: unknown): string | undefined {
  if (!isRecord(agent)) return undefined;
  const persistence = agent.persistence;
  if (!isRecord(persistence)) return undefined;

  const metadata = persistence.metadata;
  if (isRecord(metadata)) {
    const raw = metadata.pluginProviderPersistence;
    const decoded = extractSessionIdFromPersistenceObject(raw);
    if (decoded) return decoded;
  }

  const sessionId = persistence.sessionId;
  if (typeof sessionId === "string" && sessionId.startsWith("plugin:")) {
    try {
      const parsed: unknown = JSON.parse(sessionId.slice("plugin:".length));
      return extractSessionIdFromPersistenceObject(parsed);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function waitForNextPoll(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onDone = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onDone);
      resolve();
    };
    const timer = setTimeout(onDone, ms);
    timer.unref?.();
    signal.addEventListener("abort", onDone, { once: true });
  });
}

interface ResolvedSwarmTarget {
  nativeSessionId: string;
  appDataDir: string;
}

export interface SwarmWatchHandlerDeps {
  registry: SessionRegistry;
  isEnabled: () => boolean;
  pollIntervalMs?: number;
  readState?: typeof readSwarmBoardState;
}

export function createSwarmWatchHandler(deps: SwarmWatchHandlerDeps) {
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const readState = deps.readState ?? readSwarmBoardState;

  return async (
    input: { agentId: string },
    context: PluginSubscriptionContext<SwarmWatchEvent>,
  ): Promise<void> => {
    let lastSerialized: string | undefined;

    const pushIfChanged = async (event: SwarmWatchEvent): Promise<void> => {
      if (context.signal.aborted) return;
      const serialized = JSON.stringify(event);
      if (serialized === lastSerialized) return;
      lastSerialized = serialized;
      try {
        await context.push(event);
      } catch {
        // Subscription may close concurrently while pushing.
      }
    };

    const resolveTarget = async (): Promise<ResolvedSwarmTarget | null> => {
      let refreshed: unknown;
      try {
        refreshed = await context.paseo.agents.ref(input.agentId).refresh();
      } catch {
        return null;
      }
      const agent =
        isRecord(refreshed) && isRecord(refreshed.agent) ? refreshed.agent : refreshed;
      if (!isRecord(agent)) return null;
      const providerId = agent.provider;
      if (typeof providerId !== "string" || !isOwnedProviderId(providerId)) {
        return null;
      }

      const runtimeInfo = isRecord(agent.runtimeInfo) ? agent.runtimeInfo : undefined;
      const runtimeSessionId =
        typeof runtimeInfo?.sessionId === "string" ? runtimeInfo.sessionId : undefined;
      if (runtimeSessionId) {
        const entry = deps.registry.get(runtimeSessionId);
        if (entry && isSafeSessionId(entry.nativeSessionId)) {
          return { nativeSessionId: entry.nativeSessionId, appDataDir: entry.appDataDir };
        }
      }

      const nativeSessionId = decodeNativeSessionId(agent);
      if (!nativeSessionId || !isSafeSessionId(nativeSessionId)) return null;

      const appDataDir =
        deps.registry.getDefaultAppDataDir(providerId) ??
        resolveAntigravityAppDataDir({
          command: "agy",
          args: ["acp"],
          env: stringEnv(process.env),
        });
      if (!appDataDir) return null;
      return { nativeSessionId, appDataDir };
    };

    let target: ResolvedSwarmTarget | null = null;
    while (!context.signal.aborted) {
      if (!deps.isEnabled()) {
        target = null;
        await pushIfChanged({ status: "disabled" });
        await waitForNextPoll(pollIntervalMs, context.signal);
        continue;
      }

      if (!target) {
        target = await resolveTarget();
      }
      if (context.signal.aborted) return undefined;

      if (!target) {
        await pushIfChanged({ status: "inactive" });
        await waitForNextPoll(pollIntervalMs, context.signal);
        continue;
      }

      let snapshot = null;
      try {
        snapshot = await readState(target.appDataDir, target.nativeSessionId);
      } catch {
        snapshot = null;
      }
      if (context.signal.aborted) return undefined;

      if (!snapshot) {
        await pushIfChanged({ status: "inactive" });
      } else {
        await pushIfChanged({ status: "active", snapshot });
      }
      await waitForNextPoll(pollIntervalMs, context.signal);
    }
    return undefined;
  };
}
