export type ActivityKind = "thinking" | "text" | "tool" | "status" | "diagnostic";

export interface ActivityItem {
  readonly id: number;
  readonly kind: ActivityKind;
  readonly text: string;
}

/** Read-only live data supplied to the viewer; closing a view never owns the job. */
export interface ActivitySource {
  readonly items: readonly ActivityItem[];
  readonly revision: number;
  readonly lastActivityAt: number | undefined;
  readonly sessionId: string | undefined;
  readonly closed: boolean;
  subscribe(listener: () => void): () => void;
}

export interface SubagentViewInfo {
  readonly id: string;
  readonly prompt: string;
  readonly model: string;
  readonly state: string;
  readonly startedAt: number;
}
