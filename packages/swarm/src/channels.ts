/** The runtime binding supplies identity separately. A model cannot select the sender or change membership. */
export type SwarmChannelInput =
  | { action: 'read'; channelId?: string; after?: number }
  | {
      action: 'send';
      channelId: string;
      to?: string;
      text: string;
      replyTo?: string;
      requestId: string;
      kind?: 'finding' | 'question' | 'reply';
    };

export interface SwarmChannelMessage {
  id: string;
  seq: number;
  from: string;
  to: string | null;
  kind: string;
  text: string;
  replyTo: string | null;
  at: number;
}

export interface SwarmChannelData {
  channels?: Array<{ channelId: string; name: string; runIds: string[]; latest: number }>;
  messages?: SwarmChannelMessage[];
  messageId?: string;
  timedOut?: boolean;
}

export type SwarmChannelResult =
  | ({ ok: true } & SwarmChannelData)
  | { ok: false; error: { code: string; message: string } };
