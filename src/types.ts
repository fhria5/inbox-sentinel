export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_ACCESS_TOKEN?: string;
  TIMEZONE?: string;
}

export type TaskStatus =
  | 'received' | 'extracted' | 'planned'
  | 'awaiting_approval' | 'executed' | 'verified'
  | 'blocked' | 'failed';

export interface Extraction {
  intent: 'meeting_request' | 'follow_up' | 'info_only' | 'other';
  summary: string;
  proposed_title: string;
  start_iso: string | null;
  end_iso: string | null;
  attendees: string[];
  action_requested: string;
  confidence: number;
}

export type ToolName =
  | 'calendar.check_conflict'
  | 'calendar.create_event'
  | 'gmail.create_draft';

export interface PlanStep { tool: ToolName; args: Record<string, unknown>; reason: string; }
export interface Plan { steps: PlanStep[]; requires_approval: boolean; approval_reason: string | null; }

export interface ToolResult {
  tool: ToolName;
  ok: boolean;
  verified: boolean;
  detail: Record<string, unknown>;
  error?: string;
}
