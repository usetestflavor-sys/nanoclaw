import fs from 'fs';
import path from 'path';

// Isolate WeChat SDK state from OpenClaw — use NanoClaw's own store directory
process.env.OPENCLAW_STATE_DIR = path.resolve(
  process.cwd(),
  'store',
  'wechat-sdk',
);

import { ASSISTANT_NAME, STORE_DIR } from '../config.js';
import { logger } from '../logger.js';
import { Channel, RegisteredGroup } from '../types.js';
import { registerChannel, ChannelOpts } from './registry.js';

const WECHAT_AUTH_DIR = path.join(STORE_DIR, 'wechat-auth');

// Marker file: created after first successful login so we know auth exists
const AUTH_MARKER = path.join(WECHAT_AUTH_DIR, '.authenticated');

export class WeChatChannel implements Channel {
  name = 'wechat';

  private connected = false;
  private outgoingQueue: Array<{ jid: string; text: string }> = [];
  private flushing = false;
  private abortController: AbortController | null = null;
  // Pending response resolvers keyed by conversationId.
  // When sendMessage is called, we resolve the pending chat() call.
  private pendingResponses = new Map<
    string,
    { resolve: (text: string) => void; timer: ReturnType<typeof setTimeout> }
  >();

  private opts: {
    onMessage: ChannelOpts['onMessage'];
    onChatMetadata: ChannelOpts['onChatMetadata'];
    registeredGroups: () => Record<string, RegisteredGroup>;
  };

  constructor(opts: ChannelOpts) {
    this.opts = opts;
  }

  async connect(): Promise<void> {
    // Dynamic import since weixin-agent-sdk is ESM-only
    const { login, start } = await import('weixin-agent-sdk');

    // Login if no auth marker exists
    if (!fs.existsSync(AUTH_MARKER)) {
      logger.info('WeChat authentication required, starting QR login...');
      fs.mkdirSync(WECHAT_AUTH_DIR, { recursive: true });
      try {
        await login({ log: (msg) => logger.info({ channel: 'wechat' }, msg) });
        fs.writeFileSync(AUTH_MARKER, new Date().toISOString());
        logger.info('WeChat login successful');
      } catch (err) {
        logger.error({ err }, 'WeChat login failed');
        throw err;
      }
    }

    this.abortController = new AbortController();
    this.connected = true;
    logger.info('Connected to WeChat');

    // Flush any queued messages
    this.flushOutgoingQueue().catch((err) =>
      logger.error({ err }, 'Failed to flush WeChat outgoing queue'),
    );

    // Start the message loop in the background
    start(
      {
        chat: async (request) => {
          try {
            return await this.handleInbound(request);
          } catch (err) {
            logger.error({ err }, 'Error handling WeChat inbound message');
            return { text: '' };
          }
        },
      },
      {
        abortSignal: this.abortController.signal,
        log: (msg) => logger.debug({ channel: 'wechat' }, msg),
      },
    ).catch((err) => {
      if (this.abortController?.signal.aborted) return;
      logger.error({ err }, 'WeChat message loop error');
      this.connected = false;
      // Auto-reconnect after 10s
      setTimeout(() => {
        logger.info('Attempting WeChat reconnection...');
        this.connect().catch((e) =>
          logger.error({ err: e }, 'WeChat reconnection failed'),
        );
      }, 10000);
    });
  }

  private async handleInbound(request: {
    conversationId: string;
    text: string;
    media?: {
      type: string;
      filePath: string;
      mimeType: string;
      fileName?: string;
    };
  }): Promise<{ text?: string }> {
    const conversationId = request.conversationId;
    const jid = `wx:${conversationId}`;
    const timestamp = new Date().toISOString();
    const content = request.text || '';

    // Skip empty messages
    if (!content && !request.media) return { text: '' };

    // Notify about chat metadata for discovery
    // WeChat group IDs typically contain @chatroom, DMs end with @im.wechat
    const isGroup = conversationId.includes('@chatroom');
    this.opts.onChatMetadata(jid, timestamp, undefined, 'wechat', isGroup);

    // Only deliver full message for registered groups
    const groups = this.opts.registeredGroups();
    if (groups[jid]) {
      // Detect bot messages (messages that start with our assistant name prefix)
      const isBotMessage = content.startsWith(`${ASSISTANT_NAME}:`);

      this.opts.onMessage(jid, {
        id: `wx-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        chat_jid: jid,
        sender: conversationId,
        sender_name: conversationId,
        content,
        timestamp,
        is_from_me: false,
        is_bot_message: isBotMessage,
      });

      // Wait for the agent to respond via sendMessage.
      // The SDK expects us to return a response from chat().
      // We wait up to 120s for sendMessage to be called for this JID.
      const response = await new Promise<string>((resolve) => {
        const timer = setTimeout(() => {
          this.pendingResponses.delete(jid);
          resolve('');
        }, 120000);
        this.pendingResponses.set(jid, { resolve, timer });
      });

      if (response) {
        return { text: response };
      }
    }

    return { text: '' };
  }

  async sendMessage(jid: string, text: string): Promise<void> {
    const prefixed = `${ASSISTANT_NAME}: ${text}`;

    // Check if there's a pending chat() call waiting for this response
    const pending = this.pendingResponses.get(jid);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingResponses.delete(jid);
      pending.resolve(prefixed);
      logger.info(
        { jid, length: prefixed.length },
        'WeChat message sent via chat response',
      );
      return;
    }

    // No pending chat() call — queue for later
    if (!this.connected) {
      this.outgoingQueue.push({ jid, text: prefixed });
      logger.info(
        { jid, length: prefixed.length, queueSize: this.outgoingQueue.length },
        'WeChat disconnected, message queued',
      );
      return;
    }

    // If the agent sends a message without a pending request
    // (e.g. scheduled tasks), queue it for the next opportunity
    this.outgoingQueue.push({ jid, text: prefixed });
    logger.debug(
      { jid, length: prefixed.length },
      'WeChat message queued (no pending request)',
    );
  }

  isConnected(): boolean {
    return this.connected;
  }

  ownsJid(jid: string): boolean {
    return jid.startsWith('wx:');
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.abortController?.abort();
    // Clear all pending responses
    for (const [, pending] of this.pendingResponses) {
      clearTimeout(pending.timer);
      pending.resolve('');
    }
    this.pendingResponses.clear();
  }

  async setTyping(_jid: string, _isTyping: boolean): Promise<void> {
    // WeChat doesn't support typing indicators
  }

  private async flushOutgoingQueue(): Promise<void> {
    if (this.flushing || this.outgoingQueue.length === 0) return;
    this.flushing = true;
    try {
      logger.info(
        { count: this.outgoingQueue.length },
        'Flushing WeChat outgoing queue',
      );
      // Queued messages will be sent via the next chat() response
      // Keep them in the queue until a chat() call arrives
    } finally {
      this.flushing = false;
    }
  }
}

registerChannel('wechat', (opts: ChannelOpts) => {
  // Only activate if auth exists
  if (!fs.existsSync(AUTH_MARKER)) return null;
  return new WeChatChannel(opts);
});
