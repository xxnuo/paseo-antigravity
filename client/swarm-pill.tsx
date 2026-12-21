import * as PluginClient from "@getpaseo/plugin/client";
import {
  type PluginHostProps,
  useSubscription,
  useTranslation,
} from "@getpaseo/plugin/client";
import type { PluginSubscriptionContract } from "@getpaseo/plugin";
import * as PluginUi from "@getpaseo/plugin/client/ui";
import { type ComponentType, type ReactNode, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { ZodType, input as ZodInput } from "zod";
import { messages } from "./messages";

type PluginTheme = PluginHostProps["theme"];
type WireInput<Value> = Value extends Uint8Array ? Uint8Array : Value;
import {
  type SwarmBoardSnapshot,
  type SwarmMember,
  type SwarmPanelInputContext,
  type SwarmWatchEvent,
  clipText,
  formatBoardTime,
} from "./swarm-board-panel";

export interface ComposerPillPropsLike {
  label?: string;
  title?: string;
  icon?: string;
  tone?: "muted" | "accent" | "success" | "warning" | "danger";
  children?: ReactNode;
}

export interface WorkspaceLayoutOpenTarget {
  panelId: string;
}

export interface WorkspaceLayoutOpenOptions {
  placement?: "panel" | "side" | "bottom" | "explorer" | "workspace";
}

export interface WorkspaceLayoutHandle {
  open(target: WorkspaceLayoutOpenTarget, options?: WorkspaceLayoutOpenOptions): void;
}

export type UseWorkspaceLayoutHook = () => WorkspaceLayoutHandle | null | undefined;

export interface SwarmPillViewProps {
  theme: PluginTheme;
  layout: PluginHostProps["layout"];
  event?: SwarmWatchEvent | null;
  loading?: boolean;
  errorMessage?: string | null;
  onOpenBoard?: () => void;
  ComposerPillComponent?: ComponentType<ComposerPillPropsLike>;
}

export interface SwarmPillItemComponentProps extends PluginHostProps {
  workspaceId: string;
  agentId: string;
  openScreen?: (input: { screenId: string; params?: Record<string, string> }) => void;
  close?: () => void;
}

export interface SwarmPillItemOptions<
  InputSchema extends ZodType = ZodType,
  EventSchema extends ZodType = ZodType,
> {
  contract: PluginSubscriptionContract<InputSchema, EventSchema>;
  panelId: string;
  ComposerPillComponent?: ComponentType<ComposerPillPropsLike>;
  useWorkspaceLayoutHook?: UseWorkspaceLayoutHook;
  mapInput?: (context: SwarmPanelInputContext) => WireInput<ZodInput<InputSchema>>;
  onOpenBoard?: (context: { workspaceId: string; agentId: string; panelId: string }) => void;
}

function readOptionalExport<T>(namespace: object, name: string): T | undefined {
  const value = (namespace as Readonly<Record<string, unknown>>)[name];
  return typeof value === "function" ? (value as T) : undefined;
}

function memberPhaseColor(theme: PluginTheme, phase: SwarmMember["phase"]): string {
  switch (phase) {
    case "working":
      return theme.colors.statusSuccess;
    case "waiting":
      return theme.colors.statusWarning;
    case "killed":
      return theme.colors.statusDanger;
    case "stopped":
    case "unknown":
      return theme.colors.foregroundMuted;
  }
}

interface SwarmActivitySummary {
  snapshot: SwarmBoardSnapshot;
  liveMembers: SwarmMember[];
  workingMembers: number;
  activeSubagents: number;
  runningSubagents: number;
  mode: "swarm" | "subagents";
  tone: "muted" | "accent" | "success";
}

function summarizeSwarmActivity(event?: SwarmWatchEvent | null): SwarmActivitySummary | null {
  if (!event || event.status !== "active") return null;
  const { snapshot } = event;
  const liveMembers = snapshot.members.filter((m) => !m.killed);
  const workingMembers = liveMembers.filter((m) => m.phase === "working").length;
  const activeSubagents = snapshot.subagents.filter((s) => s.status !== "closed").length;
  const runningSubagents = snapshot.subagents.filter((s) => s.status === "running").length;

  if (liveMembers.length === 0 && activeSubagents === 0) return null;

  if (liveMembers.length > 0) {
    return {
      snapshot,
      liveMembers,
      workingMembers,
      activeSubagents,
      runningSubagents,
      mode: "swarm",
      tone: workingMembers > 0 ? "accent" : "muted",
    };
  }

  return {
    snapshot,
    liveMembers,
    workingMembers,
    activeSubagents,
    runningSubagents,
    mode: "subagents",
    tone: runningSubagents > 0 ? "success" : "muted",
  };
}

function SwarmPillPopoverContent({
  theme,
  layout,
  summary,
  onOpenBoard,
}: {
  theme: PluginTheme;
  layout: PluginHostProps["layout"];
  summary: SwarmActivitySummary;
  onOpenBoard?: () => void;
}) {
  const { t, locale } = useTranslation(messages);
  const latestPosts = useMemo(
    () =>
      [...summary.snapshot.board]
        .sort((a, b) => b.seq - a.seq)
        .slice(0, 5),
    [summary.snapshot.board],
  );

  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 10,
        padding: layout.compact ? 10 : 12,
        gap: 10,
      }}
    >
      {summary.liveMembers.length > 0 ? (
        <View style={{ gap: 6 }}>
          <Text
            accessibilityLanguage={locale}
            style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}
          >
            {t("swarmMembersSection")}
          </Text>
          <View style={{ gap: 4 }}>
            {summary.liveMembers.map((member) => (
              <View
                key={`${member.name}:${member.conversationId}`}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <Text
                  accessibilityLanguage={locale}
                  style={{ color: theme.colors.foreground, fontSize: 12 }}
                >
                  {member.name}
                </Text>
                <Text
                  accessibilityLanguage={locale}
                  style={{
                    color: memberPhaseColor(theme, member.phase),
                    fontSize: 11,
                    fontWeight: "600",
                  }}
                >
                  {member.phase === "working"
                    ? t("swarmPhaseWorking")
                    : member.phase === "waiting"
                      ? t("swarmPhaseWaiting")
                      : member.phase === "stopped"
                        ? t("swarmPhaseStopped")
                        : member.phase === "killed"
                          ? t("swarmPhaseKilled")
                          : t("swarmPhaseUnknown")}
                </Text>
              </View>
            ))}
          </View>
        </View>
      ) : null}

      <View style={{ gap: 6 }}>
        <Text
          accessibilityLanguage={locale}
          style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}
        >
          {t("swarmBoardSection")}
        </Text>
        {latestPosts.length === 0 ? (
          <Text
            accessibilityLanguage={locale}
            style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
          >
            {t("swarmEmptyBoard")}
          </Text>
        ) : (
          <View style={{ gap: 6 }}>
            {latestPosts.map((post) => (
              <View
                key={post.seq}
                style={{
                  backgroundColor: theme.colors.surface0,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  borderRadius: 8,
                  padding: 8,
                  gap: 2,
                }}
              >
                <View
                  style={{
                    flexDirection: "row",
                    justifyContent: "space-between",
                    gap: 6,
                  }}
                >
                  <Text
                    accessibilityLanguage={locale}
                    style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "600" }}
                  >
                    {`#${post.seq} ${post.agent}`}
                  </Text>
                  <Text
                    accessibilityLanguage={locale}
                    style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
                  >
                    {formatBoardTime(post.time)}
                  </Text>
                </View>
                <Text
                  accessibilityLanguage={locale}
                  numberOfLines={2}
                  style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
                >
                  {clipText(post.text, 120)}
                </Text>
              </View>
            ))}
          </View>
        )}
      </View>

      {onOpenBoard ? (
        <Pressable
          accessibilityRole="button"
          onPress={onOpenBoard}
          style={{
            backgroundColor: theme.colors.accent,
            borderRadius: 8,
            paddingHorizontal: 12,
            paddingVertical: 8,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Text
            accessibilityLanguage={locale}
            style={{
              color: theme.colors.accentForeground,
              fontSize: 12,
              fontWeight: "600",
            }}
          >
            {t("swarmOpenBoard")}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function SwarmPillView({
  theme,
  layout,
  event,
  loading,
  errorMessage,
  onOpenBoard,
  ComposerPillComponent,
}: SwarmPillViewProps) {
  const { t, locale } = useTranslation(messages);
  const [expanded, setExpanded] = useState(false);

  const summary = useMemo(() => summarizeSwarmActivity(event), [event]);

  if (loading || errorMessage || !summary) {
    return null;
  }

  const label =
    summary.mode === "swarm"
      ? summary.workingMembers > 0
        ? `${t("swarmPillLabel")} · ${t("swarmPillWorking", {
            active: summary.workingMembers,
            total: summary.liveMembers.length,
          })}`
        : `${t("swarmPillLabel")} · ${t("swarmPillIdle")}`
      : summary.runningSubagents > 0
        ? `${t("swarmSubagentsPillLabel")} · ${t("swarmPillWorking", {
            active: summary.runningSubagents,
            total: summary.activeSubagents,
          })}`
        : `${t("swarmSubagentsPillLabel")} · ${t("swarmPillIdle")}`;

  const popover = (
    <SwarmPillPopoverContent
      theme={theme}
      layout={layout}
      summary={summary}
      onOpenBoard={onOpenBoard}
    />
  );

  if (ComposerPillComponent) {
    return (
      <ComposerPillComponent
        label={label}
        title={summary.snapshot.title || t("swarmPanelTitle")}
        icon="Users"
        tone={summary.tone}
      >
        {popover}
      </ComposerPillComponent>
    );
  }

  const pillBorderColor =
    summary.tone === "accent"
      ? theme.colors.accent
      : summary.tone === "success"
        ? theme.colors.statusSuccess
        : theme.colors.border;

  return (
    <View style={{ gap: 6 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((prev) => !prev)}
        style={{
          backgroundColor: theme.colors.surface1,
          borderWidth: 1,
          borderColor: pillBorderColor,
          borderRadius: 999,
          paddingHorizontal: 10,
          paddingVertical: 5,
          alignSelf: "flex-start",
        }}
      >
        <Text
          accessibilityLanguage={locale}
          style={{
            color: theme.colors.foreground,
            fontSize: 12,
            fontWeight: "600",
          }}
        >
          {label}
        </Text>
      </Pressable>
      {expanded ? popover : null}
    </View>
  );
}

export function createSwarmPillItem<
  InputSchema extends ZodType,
  EventSchema extends ZodType,
>(
  options: SwarmPillItemOptions<InputSchema, EventSchema>,
): ComponentType<SwarmPillItemComponentProps> {
  const ComposerPillComponent =
    options.ComposerPillComponent ??
    readOptionalExport<ComponentType<ComposerPillPropsLike>>(PluginUi, "ComposerPill");
  const useWorkspaceLayoutHook =
    options.useWorkspaceLayoutHook ??
    readOptionalExport<UseWorkspaceLayoutHook>(PluginClient, "useWorkspaceLayout");

  const defaultMapInput = (context: SwarmPanelInputContext) =>
    ({
      workspaceId: context.workspaceId,
      ...(context.agentId ? { agentId: context.agentId } : {}),
    }) as WireInput<ZodInput<InputSchema>>;

  const mapInput = options.mapInput ?? defaultMapInput;

  return function SwarmPillItem(props: SwarmPillItemComponentProps) {
    const workspaceLayout = useWorkspaceLayoutHook ? useWorkspaceLayoutHook() : null;
    const key = `${props.workspaceId}:${props.agentId}`;
    const [state, setState] = useState<{ key: string; event: SwarmWatchEvent } | null>(null);

    const input = useMemo(
      () => mapInput({ workspaceId: props.workspaceId, agentId: props.agentId }),
      [props.workspaceId, props.agentId],
    );

    const subscription = useSubscription(options.contract, input, (nextEvent) => {
      setState({ key, event: nextEvent as SwarmWatchEvent });
    });

    const event = state && state.key === key ? state.event : null;
    const errorMessage = subscription.status === "error" ? subscription.error.message : null;
    const loading = subscription.status === "connecting" && !event;

    const handleOpenBoard = () => {
      if (options.onOpenBoard) {
        options.onOpenBoard({
          workspaceId: props.workspaceId,
          agentId: props.agentId,
          panelId: options.panelId,
        });
        props.close?.();
        return;
      }
      if (workspaceLayout && typeof workspaceLayout.open === "function") {
        try {
          workspaceLayout.open({ panelId: options.panelId }, { placement: "side" });
          props.close?.();
          return;
        } catch {
          // Fall through if the host rejects the requested layout placement.
        }
      }
      if (typeof props.openScreen === "function") {
        try {
          props.openScreen({
            screenId: options.panelId,
            params: { workspaceId: props.workspaceId, agentId: props.agentId },
          });
          props.close?.();
        } catch {
          // Ignore unavailable navigation target on older hosts.
        }
      }
    };

    return (
      <SwarmPillView
        theme={props.theme}
        layout={props.layout}
        event={event}
        loading={loading}
        errorMessage={errorMessage}
        onOpenBoard={handleOpenBoard}
        ComposerPillComponent={ComposerPillComponent}
      />
    );
  };
}
