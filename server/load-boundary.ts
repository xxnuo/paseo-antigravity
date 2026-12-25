import { randomUUID } from "node:crypto";
import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";

interface ReplyRun {
  id: string;
  hasText: boolean;
  endsWithNewline: boolean;
  needsSeparator: boolean;
}

const MAX_REPLY_IDS = 512;
const REPLY_BREAKERS = new Set([
  "agent_thought_chunk",
  "user_message_chunk",
  "tool_call",
  "plan",
  "compaction_update",
  "compaction_summary_chunk",
]);

// The pinned SDK retains fallback text IDs across load. Give the first anonymous
// live chunk run its own identity, without changing native IDs or text. Also
// coalesce contiguous native agent_message_chunk steps (e.g. agy step-N followed
// immediately by step-N+2 after a hidden background SYSTEM_MESSAGE) so Paseo's
// turn-collapse keeps the full reply visible outside the collapsed turn summary.
export class LoadBoundary {
  private loads = new Map<string | number, string>();
  private prompts = new Map<string | number, string>();
  private requests = new Map<string | number, string>();
  private firstRuns = new Map<string, { id: string; kind?: string }>();
  private activeReplies = new Map<string, ReplyRun>();
  private replyIds = new Map<string, Map<string, string>>();

  outgoing(frame: AcpStreamMessage) {
    if (!("method" in frame)) {
      if (frame.id !== null && this.requests.has(frame.id)) {
        const sid = this.requests.get(frame.id)!;
        this.requests.delete(frame.id);
        this.activeReplies.delete(sid);
      }
      return;
    }
    const p = frame.params as {sessionId?: string} | undefined;
    if (typeof p?.sessionId !== "string") return;
    const sid = p.sessionId;
    if (frame.method === "session/close") {
      this.dropSession(sid);
      return;
    }
    // The SDK resets its own fallback IDs when a new prompt starts. Our
    // restoration-only identity must never escape into subsequent turns.
    if (frame.method === "session/prompt" || frame.method === "session/load") {
      this.firstRuns.delete(sid);
      this.activeReplies.delete(sid);
    }
    if (frame.method === "session/load") {
      this.replyIds.delete(sid);
      if ("id" in frame && frame.id !== null) this.loads.set(frame.id, sid);
    } else if (frame.method === "session/prompt" && "id" in frame && frame.id !== null) {
      this.prompts.set(frame.id, sid);
    }
  }

  incoming(frame: AcpStreamMessage): {frame: AcpStreamMessage; boundary: boolean} {
    if (!("method" in frame) && frame.id !== null) {
      if (this.loads.has(frame.id)) {
        const sid = this.loads.get(frame.id)!;
        this.loads.delete(frame.id);
        this.activeReplies.delete(sid);
        if ("result" in frame) {
          this.firstRuns.set(sid, {id: "paseo-live:" + randomUUID()});
          return {frame, boundary:true};
        }
      } else if (this.prompts.has(frame.id)) {
        const sid = this.prompts.get(frame.id)!;
        this.prompts.delete(frame.id);
        this.activeReplies.delete(sid);
      }
    }
    if ("method" in frame && (frame.method === "session/request_permission" || frame.method === "elicitation/create")) {
      const sid = (frame.params as {sessionId?: unknown} | undefined)?.sessionId;
      if (typeof sid === "string") {
        this.activeReplies.delete(sid);
        if ("id" in frame && frame.id !== null) this.requests.set(frame.id, sid);
      }
    }
    if ("method" in frame && frame.method === "session/update") {
      const p = frame.params as {sessionId?: string; update?: Record<string, unknown>} | undefined;
      const sid = p?.sessionId, u = p?.update, kind = u?.sessionUpdate;
      if (typeof sid === "string" && u && typeof kind === "string") {
        const run = this.firstRuns.get(sid);
        const hasNativeId = typeof u.messageId === "string" && u.messageId.length > 0;
        if (kind === "agent_message_chunk" && hasNativeId) {
          if (run) this.firstRuns.delete(sid);
          frame = this.coalesceReply(sid, frame, p!, u, u.messageId as string);
        } else {
          if (kind === "agent_message_chunk" || REPLY_BREAKERS.has(kind))
            this.activeReplies.delete(sid);
          if (run) {
            if (["agent_message_chunk", "agent_thought_chunk"].includes(kind)) {
              if ((run.kind && run.kind !== kind) || hasNativeId) {
                this.firstRuns.delete(sid);
              } else {
                run.kind = kind;
                frame = {...frame, params:{...p, update:{...u,messageId:run.id}}};
              }
            } else if (["user_message_chunk","tool_call","plan"].includes(kind)) {
              this.firstRuns.delete(sid);
            }
          }
        }
      }
    }
    return {frame, boundary:false};
  }

  private coalesceReply(
    sid: string,
    frame: AcpStreamMessage,
    p: {sessionId?: string; update?: Record<string, unknown>},
    u: Record<string, unknown>,
    rawId: string,
  ): AcpStreamMessage {
    const content = u.content && typeof u.content === "object" && !Array.isArray(u.content)
      ? (u.content as Record<string, unknown>) : undefined;
    if (content?.type !== "text" || typeof content.text !== "string") return frame;
    const text = content.text;
    const known = this.replyIds.get(sid)?.get(rawId);
    const active = this.activeReplies.get(sid);
    let targetId: string;
    if (known !== undefined) {
      targetId = known;
    } else if (active) {
      targetId = active.id;
      this.rememberReply(sid, rawId, targetId);
      if (active.hasText && !active.endsWithNewline) active.needsSeparator = true;
    } else {
      targetId = rawId;
      this.rememberReply(sid, rawId, targetId);
      this.activeReplies.set(sid, {
        id: targetId,
        hasText: text.length > 0,
        endsWithNewline: text.endsWith("\n"),
        needsSeparator: false,
      });
      return frame;
    }
    let nextText = text;
    if (active && active.id === targetId && text.length > 0) {
      if (active.needsSeparator) {
        active.needsSeparator = false;
        if (!text.startsWith("\n")) nextText = `\n\n${text}`;
      }
      active.hasText = true;
      active.endsWithNewline = nextText.endsWith("\n");
    }
    if (targetId === rawId && nextText === text) return frame;
    return {
      ...frame,
      params: {
        ...p,
        update: {
          ...u,
          messageId: targetId,
          ...(nextText !== text ? {content: {...content, text: nextText}} : {}),
        },
      },
    };
  }

  private rememberReply(sid: string, rawId: string, canonicalId: string) {
    let map = this.replyIds.get(sid);
    if (!map) {
      map = new Map();
      this.replyIds.set(sid, map);
    }
    if (map.size >= MAX_REPLY_IDS && !map.has(rawId)) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(rawId, canonicalId);
  }

  private dropSession(sid: string) {
    this.firstRuns.delete(sid);
    this.activeReplies.delete(sid);
    this.replyIds.delete(sid);
    for (const [id, owner] of this.loads) if (owner === sid) this.loads.delete(id);
    for (const [id, owner] of this.prompts) if (owner === sid) this.prompts.delete(id);
    for (const [id, owner] of this.requests) if (owner === sid) this.requests.delete(id);
  }

  clear() {
    this.loads.clear();
    this.prompts.clear();
    this.requests.clear();
    this.firstRuns.clear();
    this.activeReplies.clear();
    this.replyIds.clear();
  }
}
