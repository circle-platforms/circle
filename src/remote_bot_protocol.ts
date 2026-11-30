import type { SealedSecret } from './member_secret_seal.js';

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

/**
 * How a member's bot reaches the Hub's tools, as one frame of the Hub brings it: the credential that stands for the
 * member on the Hub's MCP endpoint (his rights, no more and no less) and the endpoint it is good for.
 */
export interface BotHubAccess {
  /** The Hub's MCP endpoint. Without it the credential is never sent anywhere. */
  url?: string;
  /**
   * The delegated credential. It expires: the Hub gives a new one with each call of the member, and renews it, with no call
   * of his, while a request of his is queued or running (the host keeps the address; a renewal brings the token alone).
   */
  token: string;
  /** The SHA-256 of the Hub's own certificate, when the Hub serves HTTPS with one. */
  certificateSha256?: string;
}

/** What one frame of the Hub tells the host about the member it is for. */
export interface BotCallContext {
  /** The member's own workspace, as the Hub names it. */
  workspace?: string;
  /** How many requests may run at once, as the administrator set it. */
  concurrencyLimit?: number;
  hub?: BotHubAccess;
  /**
   * The copies the Hub keeps of the secrets he saved in his own Circle, sealed: all of them, which are none when he saved none.
   * A frame that says nothing of them leaves what the host holds.
   */
  memberSecrets?: SealedSecret[];
  /** The key his own Circle sealed them with, which comes only with a call of his and which the Hub keeps nowhere. */
  memberSecretKey?: Buffer;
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
