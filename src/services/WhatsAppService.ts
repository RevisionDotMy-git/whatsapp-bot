import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  WASocket,
  proto,
  downloadContentFromMessage,
  fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import path from 'path';
import fs from 'fs';
import qrcode from 'qrcode-terminal';
import { IWhatsAppClient, IncomingMessage, DocumentAttachment } from '../interfaces/IWhatsAppClient.js';
import { logAudit } from './db.js';
import { CONFIG } from '../config/constants.js';

export class WhatsAppService implements IWhatsAppClient {
  private sock: WASocket | null = null;
  private isReady = false;
  private messageCallbacks: ((msg: IncomingMessage) => Promise<void> | void)[] = [];
  private participantCallbacks: ((event: { groupJid: string; participants: string[]; action: 'add' | 'remove' }) => Promise<void> | void)[] = [];
  private connectionOpenCallbacks: (() => Promise<void> | void)[] = [];
  private sentMessageIds = new Set<string>();
  private lidCache = new Map<string, string>();
  private cacheFilePath = path.join(process.cwd(), 'data', 'lid_cache.json');

  constructor() {
    this.loadLidCache();
  }

  private loadLidCache() {
    try {
      if (fs.existsSync(this.cacheFilePath)) {
        const data = JSON.parse(fs.readFileSync(this.cacheFilePath, 'utf-8'));
        for (const [k, v] of Object.entries(data)) {
          this.lidCache.set(k, v as string);
        }
      }
    } catch (err) {
      console.error('Failed to load LID cache:', err);
    }
  }

  private saveLidCache(phoneJid: string, lidJid: string) {
    if (this.lidCache.get(phoneJid) === lidJid) return;
    this.lidCache.set(phoneJid, lidJid);
    try {
      const data: Record<string, string> = {};
      for (const [k, v] of this.lidCache.entries()) {
        data[k] = v;
      }
      fs.writeFileSync(this.cacheFilePath, JSON.stringify(data, null, 2), 'utf-8');
    } catch (err) {
      console.error('Failed to save LID cache:', err);
    }
  }

  async connect(): Promise<void> {
    // If there is an existing socket, end it and remove its listeners
    if (this.sock) {
      try {
        this.sock.ev.removeAllListeners('connection.update');
        this.sock.ev.removeAllListeners('creds.update');
        this.sock.ev.removeAllListeners('messages.upsert');
        this.sock.ev.removeAllListeners('group-participants.update');
        this.sock.end(undefined);
      } catch (err) {
        console.error('Failed to clean up old socket:', err);
      }
      this.sock = null;
      this.isReady = false;
    }

    const sessionDir = path.join(process.cwd(), 'whatsapp_session');
    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      auth: state,
      printQRInTerminal: false,
      defaultQueryTimeoutMs: CONFIG.WHATSAPP.DEFAULT_QUERY_TIMEOUT_MS,
      connectTimeoutMs: CONFIG.WHATSAPP.CONNECT_TIMEOUT_MS,
      keepAliveIntervalMs: CONFIG.WHATSAPP.KEEP_ALIVE_INTERVAL_MS,
      fireInitQueries: CONFIG.WHATSAPP.FIRE_INIT_QUERIES,
      maxMsgRetryCount: 1,
    });

    this.sock = sock;

    // Request pairing code if phone number is configured and not registered
    if (!state.creds.registered) {
      const phoneNumber = process.env.BOT_PHONE_NUMBER;
      if (phoneNumber) {
        setTimeout(async () => {
          try {
            const code = await sock.requestPairingCode(phoneNumber);
            console.log(`\n===================================`);
            console.log(`🔑 WHATSAPP PAIRING CODE: ${code}`);
            console.log(`===================================\n`);
            await logAudit('INFO', 'WHATSAPP_PAIRING_CODE', `WhatsApp Pairing Code generated: ${code}`);
          } catch (err: any) {
            console.error('Failed to request pairing code:', err);
          }
        }, 3000);
      }
    }

    // Listen for credentials updates to persist login
    sock.ev.on('creds.update', saveCreds);

    // Listen for connection states
    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        console.log('\n--- SCAN THIS QR CODE TO LOG IN ---');
        qrcode.generate(qr, { small: true });
        console.log('-----------------------------------\n');
      }
      
      if (connection === 'close') {
        this.isReady = false;
        const isLoggedOut = (lastDisconnect?.error as Boom)?.output?.statusCode === DisconnectReason.loggedOut;
        const shouldReconnect = !isLoggedOut;
        
        await logAudit(
          'WARN',
          'WHATSAPP_CONNECTION_CLOSE',
          `WhatsApp connection closed. Reason: ${lastDisconnect?.error?.message || 'Unknown'}. Reconnecting: ${shouldReconnect}`
        );

        if (isLoggedOut) {
          await logAudit('INFO', 'WHATSAPP_SESSION_CLEAR', 'Clearing expired WhatsApp session credentials.');
          try {
            fs.rmSync(sessionDir, { recursive: true, force: true });
          } catch (err) {
            console.error('Failed to clear credentials directory:', err);
          }
          // Reconnect to print a fresh QR code
          this.connect();
        } else if (shouldReconnect) {
          this.connect();
        }
      } else if (connection === 'open') {
        this.isReady = true;
        await logAudit('INFO', 'WHATSAPP_CONNECTION_OPEN', 'WhatsApp Bot successfully connected to server.');
        for (const callback of this.connectionOpenCallbacks) {
          try {
            await callback();
          } catch (err: any) {
            console.error('Error running connection open callback:', err);
          }
        }
      }
    });

    // Listen for group participant changes
    sock.ev.on('group-participants.update', async (update) => {
      const { id: groupJid, participants, action } = update;
      if (action === 'add' || action === 'remove') {
        for (const callback of this.participantCallbacks) {
          try {
            await callback({ groupJid, participants, action });
          } catch (err: any) {
            await logAudit(
              'ERROR',
              'WHATSAPP_PARTICIPANT_CALLBACK_ERROR',
              `Error in participant update callback: ${err.message}`
            );
          }
        }
      }
    });

    // Listen for incoming messages
    sock.ev.on('messages.upsert', async (m) => {
      if (m.type === 'notify') {
        for (const msg of m.messages) {
          // Ignore self messages to avoid infinite loops, but only if they were sent by the bot client programmatically
          if (msg.key.fromMe && msg.key.id && this.sentMessageIds.has(msg.key.id)) {
            continue;
          }

          const senderJid = msg.key.participant || msg.key.remoteJid || '';
          const chatJid = msg.key.remoteJid || '';
          
          const docMessage = this.getDocumentMessage(msg.message);
          const text = this.getMessageText(msg.message);

          console.log(`📩 RECEIVED MESSAGE from ${senderJid} in chat ${chatJid}: "${text || (docMessage ? `[Document: ${docMessage.fileName}]` : '')}"`);

          if (!senderJid) continue;
          if (!text && !docMessage) continue;

          let documentAttachment: DocumentAttachment | undefined;
          if (docMessage) {
            documentAttachment = {
              fileName: docMessage.fileName || '',
              mimetype: docMessage.mimetype || '',
              mediaKey: docMessage.mediaKey instanceof Uint8Array ? docMessage.mediaKey : new Uint8Array(docMessage.mediaKey || []),
              url: docMessage.url || '',
              fileLength: typeof docMessage.fileLength === 'number' ? docMessage.fileLength : Number(docMessage.fileLength || 0),
              directPath: docMessage.directPath || '',
            };
          }

          const isGroup = chatJid.endsWith('@g.us');

          let senderPn = (msg.key as any).senderPn || undefined;
          if (!senderPn && senderJid.endsWith('@lid')) {
            const mappedPhone = this.getPhoneJidFromLid(senderJid);
            if (mappedPhone) {
              senderPn = mappedPhone;
            }
          }

          const incoming: IncomingMessage = {
            senderJid,
            chatJid,
            text: text || docMessage?.caption || docMessage?.fileName || '',
            isGroup,
            timestamp: typeof msg.messageTimestamp === 'number' ? msg.messageTimestamp : Number(msg.messageTimestamp),
            document: documentAttachment,
            senderPn,
            rawKey: msg.key,
          };

          // If we receive a message from an LID JID and we have their primary phonePn, cache the mapping
          if (incoming.senderPn && incoming.senderPn !== incoming.senderJid && incoming.senderJid.endsWith('@lid')) {
            this.saveLidCache(incoming.senderPn, incoming.senderJid);
          }

          // Trigger registered callbacks
          for (const callback of this.messageCallbacks) {
            try {
              await callback(incoming);
            } catch (err: any) {
              await logAudit('ERROR', 'WHATSAPP_CALLBACK_ERROR', `Error in message processing callback: ${err.message}`);
            }
          }
        }
      }
    });

    // Listen for message ACK updates to detect Error 463 and trigger retry
    sock.ev.on('messages.update', async (updates) => {
      for (const update of updates) {
        const msgId = update.key?.id;
        if (!msgId) continue;

        // Check if this is an update for a message we sent
        const retryEntry = this.retryQueue.get(msgId);
        if (!retryEntry) continue;

        // Successful delivery — clean up
        if (update.update?.status && update.update.status >= 2) {
          this.retryQueue.delete(msgId);
          continue;
        }
      }
    });

    // The 463 retry queue is no longer needed since Baileys v6.17.16 supports tctoken/cstoken natively.
    // We remove the CB:ack raw listener to avoid interfering with the library's internal message tracking.

    // Listen for phone number sharing events to map LID to phone number
    sock.ev.on('chats.phoneNumberShare', async (update) => {
      const lid = update.lid;
      const jid = update.jid;
      if (lid && jid) {
        console.log(`📱 [LID MAPPING] chats.phoneNumberShare mapping ${lid} -> ${jid}`);
        this.saveLidCache(jid, lid);
      }
    });
  }

  async createGroup(subject: string, participants: string[]): Promise<string> {
    if (!this.sock || !this.isReady) throw new Error('WhatsApp client not initialized or not connected');
    
    try {
      const response = await this.sock.groupCreate(subject, participants);
      await logAudit(
        'INFO',
        'WHATSAPP_GROUP_CREATE',
        `Created group: ${subject} with ID: ${response.id}. Participants: ${participants.join(', ')}`
      );
      return response.id;
    } catch (err: any) {
      await logAudit('ERROR', 'WHATSAPP_GROUP_CREATE_FAILED', `Failed to create group ${subject}: ${err.message}`);
      throw err;
    }
  }

  // Retry queue for messages that fail with 463 ACK errors
  private retryQueue = new Map<string, { jid: string; text: string; retryCount: number }>();
  private maxRetries = 2;
  private retryDelays = [5000, 15000]; // 5s, 15s

  async sendMessage(jid: string, text: string): Promise<void> {
    if (!this.sock || !this.isReady) throw new Error('WhatsApp client not initialized or not connected');

    // We MUST send to the exact JID requested. If a student messaged us via an @lid JID,
    // we must reply to the @lid JID so Baileys can attach the correct privacy tctoken.
    // If we translate it to a phone JID, the reply will fail with Error 463.
    let targetJid = jid;

    try {
      const sent = await this.sock.sendMessage(targetJid, { text });
      if (sent?.key?.id) {
        console.log(`✅ [MSG_SENT] Successfully sent message to ${targetJid} (ID: ${sent.key.id})`);
        this.sentMessageIds.add(sent.key.id);
        // Store message info for potential 463 retry
        this.retryQueue.set(sent.key.id, { jid: targetJid, text, retryCount: 0 });
        // Bounded size to prevent memory leaks
        if (this.sentMessageIds.size > 1000) {
          const firstKey = this.sentMessageIds.values().next().value;
          if (firstKey) this.sentMessageIds.delete(firstKey);
        }
      } else {
        console.warn(`⚠️ [MSG_SENT_WARN] Sent message to ${targetJid} but no ID returned from Baileys.`);
      }
    } catch (err: any) {
      console.error(`💥 [SEND_CRASH] jid: ${jid} | target: ${targetJid} | stack: ${err.stack}`);
      await logAudit('ERROR', 'WHATSAPP_SEND_MSG_FAILED', `Failed to send message to ${jid} (resolved: ${targetJid}): ${err.message}`);
      throw err;
    }
  }

  /**
   * Retry a message that failed with 463 ACK error
   */
  private async retryMessage(msgId: string): Promise<void> {
    const entry = this.retryQueue.get(msgId);
    if (!entry || !this.sock || !this.isReady) return;

    entry.retryCount++;
    if (entry.retryCount > this.maxRetries) {
      console.log(`⚠️ [RETRY_463] Max retries (${this.maxRetries}) reached for ${entry.jid}. Giving up.`);
      this.retryQueue.delete(msgId);
      return;
    }

    const delay = this.retryDelays[entry.retryCount - 1] || 15000;
    console.log(`🔄 [RETRY_463] Scheduling retry #${entry.retryCount} for ${entry.jid} in ${delay / 1000}s`);

    setTimeout(async () => {
      try {
        if (!this.sock || !this.isReady) return;
        console.log(`🔄 [RETRY_463] Retrying send to ${entry.jid} (attempt #${entry.retryCount})`);
        const sent = await this.sock.sendMessage(entry.jid, { text: entry.text });
        if (sent?.key?.id) {
          this.sentMessageIds.add(sent.key.id);
          // Transfer retry tracking to the new message ID
          this.retryQueue.delete(msgId);
          this.retryQueue.set(sent.key.id, entry);
        }
      } catch (err: any) {
        console.error(`❌ [RETRY_463] Retry failed for ${entry.jid}: ${err.message}`);
        this.retryQueue.delete(msgId);
      }
    }, delay);
  }

  async addParticipants(groupJid: string, participants: string[]): Promise<void> {
    if (!this.sock || !this.isReady) throw new Error('WhatsApp client not initialized or not connected');
    try {
      await this.sock.groupParticipantsUpdate(groupJid, participants, 'add');
      await logAudit('INFO', 'WHATSAPP_PARTICIPANT_ADD', `Added users to ${groupJid}: ${participants.join(', ')}`);
    } catch (err: any) {
      await logAudit('ERROR', 'WHATSAPP_PARTICIPANT_ADD_FAILED', `Failed to add users to ${groupJid}: ${err.message}`);
      throw err;
    }
  }

  async removeParticipants(groupJid: string, participants: string[]): Promise<void> {
    if (!this.sock || !this.isReady) throw new Error('WhatsApp client not initialized or not connected');
    try {
      await this.sock.groupParticipantsUpdate(groupJid, participants, 'remove');
      await logAudit('INFO', 'WHATSAPP_PARTICIPANT_REMOVE', `Removed users from ${groupJid}: ${participants.join(', ')}`);
    } catch (err: any) {
      await logAudit('ERROR', 'WHATSAPP_PARTICIPANT_REMOVE_FAILED', `Failed to remove users from ${groupJid}: ${err.message}`);
      throw err;
    }
  }

  async promoteAdmins(groupJid: string, participants: string[]): Promise<void> {
    if (!this.sock || !this.isReady) throw new Error('WhatsApp client not initialized or not connected');
    try {
      await this.sock.groupParticipantsUpdate(groupJid, participants, 'promote');
      await logAudit('INFO', 'WHATSAPP_ADMIN_PROMOTE', `Promoted users to admin in ${groupJid}: ${participants.join(', ')}`);
    } catch (err: any) {
      await logAudit('ERROR', 'WHATSAPP_ADMIN_PROMOTE_FAILED', `Failed to promote users in ${groupJid}: ${err.message}`);
      throw err;
    }
  }

  onMessage(callback: (message: IncomingMessage) => Promise<void> | void): void {
    this.messageCallbacks.push(callback);
  }

  async getGroups(): Promise<{ id: string; subject: string }[]> {
    if (!this.sock || !this.isReady) throw new Error('WhatsApp client not initialized or not connected');
    try {
      const groups = await this.sock.groupFetchAllParticipating();
      return Object.values(groups).map((g) => ({
        id: g.id,
        subject: g.subject,
      }));
    } catch (err: any) {
      await logAudit('ERROR', 'WHATSAPP_GET_GROUPS_FAILED', `Failed to fetch groups: ${err.message}`);
      throw err;
    }
  }

  async getGroupInviteCode(groupJid: string): Promise<string> {
    if (!this.sock || !this.isReady) throw new Error('WhatsApp client not initialized or not connected');
    try {
      const code = await this.sock.groupInviteCode(groupJid);
      return code || '';
    } catch (err: any) {
      await logAudit('ERROR', 'WHATSAPP_GET_INVITE_CODE_FAILED', `Failed to fetch group invite code for ${groupJid}: ${err.message}`);
      throw err;
    }
  }

  async downloadDocument(attachment: DocumentAttachment): Promise<Buffer> {
    try {
      const stream = await downloadContentFromMessage(
        {
          url: attachment.url,
          mediaKey: attachment.mediaKey,
          directPath: attachment.directPath,
        },
        'document'
      );
      const buffer: any[] = [];
      for await (const chunk of stream) {
        buffer.push(chunk);
      }
      return Buffer.concat(buffer);
    } catch (err: any) {
      await logAudit('ERROR', 'WHATSAPP_DOWNLOAD_FAIL', `Failed to download document: ${err.message}`);
      throw err;
    }
  }

  onGroupParticipantUpdate(callback: (event: { groupJid: string; participants: string[]; action: 'add' | 'remove' }) => Promise<void> | void): void {
    this.participantCallbacks.push(callback);
  }

  isConnected(): boolean {
    return this.isReady;
  }

  onConnectionOpen(callback: () => Promise<void> | void): void {
    this.connectionOpenCallbacks.push(callback);
    // If already connected, trigger immediately
    if (this.isReady) {
      try {
        callback();
      } catch (err: any) {
        console.error('Error running connection open callback:', err);
      }
    }
  }

  getBotJid(): string | null {
    if (!this.sock || !this.sock.user) return null;
    const id = this.sock.user.id;
    if (id.includes(':')) {
      const parts = id.split(':');
      const suffix = id.includes('@lid') ? '@lid' : '@s.whatsapp.net';
      return parts[0] + suffix;
    }
    return id;
  }

  private getPhoneJidFromLid(lidJid: string): string | null {
    const cleanLid = lidJid.split('@')[0].split(':')[0];
    for (const [phoneJid, cachedLid] of this.lidCache.entries()) {
      const cleanCachedLid = cachedLid.split('@')[0].split(':')[0];
      if (cleanCachedLid === cleanLid) {
        return phoneJid;
      }
    }
    return null;
  }

  async clearSessionForJid(jid: string): Promise<void> {
    const cleanJid = jid.split('@')[0].split(':')[0];
    const sessionDir = path.join(process.cwd(), 'whatsapp_session');
    try {
      if (fs.existsSync(sessionDir)) {
        const files = fs.readdirSync(sessionDir);
        let clearedCount = 0;
        for (const file of files) {
          if (file.startsWith(`session-${cleanJid}.`)) {
            const filePath = path.join(sessionDir, file);
            fs.unlinkSync(filePath);
            clearedCount++;
          }
        }
        if (clearedCount > 0) {
          await logAudit('INFO', 'SESSION_CLEARED_FOR_JID', `Cleared ${clearedCount} corrupt session file(s) for JID ${jid}`);
        }
      }

      // Also clear any mapped LID JIDs for this primary JID
      if (jid.endsWith('@s.whatsapp.net')) {
        const mappedLid = this.lidCache.get(jid);
        if (mappedLid) {
          const cleanLid = mappedLid.split('@')[0].split(':')[0];
          if (fs.existsSync(sessionDir)) {
            const files = fs.readdirSync(sessionDir);
            let lidClearedCount = 0;
            for (const file of files) {
              if (file.startsWith(`session-${cleanLid}.`)) {
                const filePath = path.join(sessionDir, file);
                fs.unlinkSync(filePath);
                lidClearedCount++;
              }
            }
            if (lidClearedCount > 0) {
              await logAudit('INFO', 'SESSION_CLEARED_FOR_JID', `Cleared ${lidClearedCount} corrupt session file(s) for mapped LID JID ${mappedLid}`);
            }
          }
        }
      }
    } catch (err: any) {
      console.error(`Failed to clear session for JID ${jid}:`, err);
    }
  }

  async deleteMessage(jid: string, key: any): Promise<void> {
    if (!this.sock || !this.isReady) throw new Error('WhatsApp client not initialized or not connected');
    try {
      await this.sock.sendMessage(jid, { delete: key });
      await logAudit('INFO', 'WHATSAPP_MESSAGE_DELETE', `Deleted message in chat ${jid}`);
    } catch (err: any) {
      await logAudit('ERROR', 'WHATSAPP_MESSAGE_DELETE_FAILED', `Failed to delete message in ${jid}: ${err.message}`);
      throw err;
    }
  }

  private getDocumentMessage(message: proto.IMessage | null | undefined): proto.IMessage['documentMessage'] | null | undefined {
    if (!message) return null;
    if (message.documentMessage) return message.documentMessage;
    if (message.documentWithCaptionMessage?.message?.documentMessage) return message.documentWithCaptionMessage.message.documentMessage;
    if (message.ephemeralMessage?.message) return this.getDocumentMessage(message.ephemeralMessage.message);
    if (message.viewOnceMessage?.message) return this.getDocumentMessage(message.viewOnceMessage.message);
    if (message.viewOnceMessageV2?.message) return this.getDocumentMessage(message.viewOnceMessageV2.message);
    return null;
  }

  private getMessageText(message: proto.IMessage | null | undefined): string {
    if (!message) return '';
    if (message.conversation) return message.conversation;
    if (message.extendedTextMessage?.text) return message.extendedTextMessage.text;
    if (message.documentMessage?.caption) return message.documentMessage.caption;
    if (message.documentWithCaptionMessage?.message?.documentMessage?.caption) {
      return message.documentWithCaptionMessage.message.documentMessage.caption;
    }
    if (message.imageMessage?.caption) return message.imageMessage.caption;
    if (message.videoMessage?.caption) return message.videoMessage.caption;
    if (message.ephemeralMessage?.message) return this.getMessageText(message.ephemeralMessage.message);
    if (message.viewOnceMessage?.message) return this.getMessageText(message.viewOnceMessage.message);
    if (message.viewOnceMessageV2?.message) return this.getMessageText(message.viewOnceMessageV2.message);
    return '';
  }
}
