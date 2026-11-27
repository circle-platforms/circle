export interface ChatFile {
  name: string;
  size: number;
  sha256: string;
}

export type BotApprovalDecision = 'approve' | 'reject' | 'always';

export type BotApprovalMode = 'auto' | 'manual';

export interface PendingBotApproval {
  id: string;
  conversation: string;
  request: string;
  toolName: string;
  summary: string;
  argsPreview: string;
  status: 'pending' | 'approved' | 'rejected';
  decision?: BotApprovalDecision;
  decidedAt?: string;
  createdAt: string;
}

export interface BotDeliverable {
  name: string;
  path: string;
  size: number;
  sha256: string;
  conversation?: string;
  createdAt: string;
}

export interface BotStepProgress {
  activeStep: string | null;
  completedSteps: string[];
}

export interface BotMemberMcpServer {
  url: string;
  token?: string;
  headers?: Record<string, string>;
  type?: 'http' | 'sse';
}

export interface BotConversationSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  active: boolean;
  lastText?: string;
  mindmapNames?: string[];
}
