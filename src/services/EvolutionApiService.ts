import axios, { AxiosInstance } from 'axios';
import { IWhatsAppClient, IncomingMessage, DocumentAttachment } from '../interfaces/IWhatsAppClient.js';
import { logAudit } from './db.js';

export class EvolutionApiService implements IWhatsAppClient {
  private api: AxiosInstance;
  private instanceName: string;
  private messageCallback?: (msg: IncomingMessage) => void;
  private groupParticipantCallback?: (event: { groupJid: string; participants: string[]; action: "add" | "remove"; }) => void;
  private ready: boolean = false;
  private botJid: string | null = null;

  constructor() {
    this.instanceName = process.env.EVOLUTION_INSTANCE_NAME || 'revision_bot';
    const baseUrl = process.env.EVOLUTION_API_URL || 'http://127.0.0.1:8080';
    const apiKey = process.env.EVOLUTION_API_KEY || 'secure_evolution_api_key_2026';

    this.api = axios.create({
      baseURL: baseUrl,
      headers: {
        'apikey': apiKey,
        'Content-Type': 'application/json'
      }
    });
  }

  async connect(): Promise<void> {
    try {
      // Create instance if not exists
      try {
        await this.api.post(`/instance/create`, {
          instanceName: this.instanceName,
          token: "",
          qrcode: true,
          integration: "WHATSAPP-BAILEYS"
        });
        console.log(`[Evolution API] Created instance: ${this.instanceName}`);
      } catch (err: any) {
        if (err.response?.status !== 403 && err.response?.data?.message !== 'Instance already exists') {
          console.warn(`[Evolution API] Warning creating instance: ${err.message}`);
        }
      }
      // Ensure webhook is explicitly set for this instance with correct security headers
      try {
        const webhookUrl = process.env.WEBHOOK_URL || 'http://host.docker.internal:4000/api/webhook/evolution';
        const apiKey = process.env.EVOLUTION_API_KEY || 'secure_evolution_api_key_2026';
        await this.api.post(`/webhook/set/${this.instanceName}`, {
          webhook: {
            enabled: true,
            url: webhookUrl,
            byEvents: false,
            base64: false,
            headers: {
              "apikey": apiKey
            },
            events: [
              "MESSAGES_UPSERT",
              "GROUPS_UPSERT"
            ]
          }
        });
        console.log(`[Evolution API] Webhook configured successfully for ${this.instanceName}`);
      } catch (err: any) {
        console.warn(`[Evolution API] Warning setting webhook: ${err.message}`);
      }
      // Check connection state
      const stateRes = await this.api.get(`/instance/connectionState/${this.instanceName}`);
      if (stateRes.data?.instance?.state === 'open') {
        this.ready = true;
        this.botJid = stateRes.data?.instance?.owner || null;
        console.log(`✅ [Evolution API] Connected as ${this.botJid}`);
      } else {
        console.warn(`⚠️ [Evolution API] Instance ${this.instanceName} is not connected to WhatsApp. Status: ${stateRes.data?.instance?.state}. Please scan QR code via Evolution dashboard or API.`);
        this.ready = true; // Still mark as "ready" for webhook receiving, but sending might fail
      }
    } catch (err: any) {
      console.error(`💥 [Evolution API] Connection check failed: ${err.message}`);
    }
  }

  async createGroup(subject: string, participants: string[]): Promise<string> {
    try {
      const res = await this.api.post(`/group/create/${this.instanceName}`, {
        subject,
        participants
      });
      // Evolution v2 returns group object with .id
      return res.data?.id || res.data?.groupMetadata?.id || '';
    } catch (err: any) {
      throw new Error(`Failed to create group: ${err.response?.data?.message || err.message}`);
    }
  }

  async sendMessage(jid: string, text: string): Promise<void> {
    try {
      const res = await this.api.post(`/message/sendText/${this.instanceName}`, {
        number: jid,
        text: text,
        delay: 1000 // Built-in human delay
      });
      console.log(`✅ [Evolution API] Sent message to ${jid} (ID: ${res.data?.key?.id})`);
    } catch (err: any) {
      console.error(`💥 [Evolution API] Send fail to ${jid}: ${err.response?.data?.message || err.message}`);
      throw new Error(`Failed to send message: ${err.response?.data?.message || err.message}`);
    }
  }

  async addParticipants(groupJid: string, participants: string[]): Promise<void> {
    try {
      await this.api.put(`/group/updateParticipant/${this.instanceName}?groupJid=${groupJid}`, {
        action: 'add',
        participants
      });
    } catch (err: any) {
      throw new Error(`Failed to add participants: ${err.response?.data?.message || err.message}`);
    }
  }

  async removeParticipants(groupJid: string, participants: string[]): Promise<void> {
    try {
      await this.api.put(`/group/updateParticipant/${this.instanceName}?groupJid=${groupJid}`, {
        action: 'remove',
        participants
      });
    } catch (err: any) {
      throw new Error(`Failed to remove participants: ${err.response?.data?.message || err.message}`);
    }
  }

  async promoteAdmins(groupJid: string, participants: string[]): Promise<void> {
    try {
      await this.api.put(`/group/updateParticipant/${this.instanceName}?groupJid=${groupJid}`, {
        action: 'promote',
        participants
      });
    } catch (err: any) {
      throw new Error(`Failed to promote admins: ${err.response?.data?.message || err.message}`);
    }
  }

  async getGroupInviteCode(groupJid: string): Promise<string> {
    try {
      const res = await this.api.get(`/group/inviteCode/${this.instanceName}?groupJid=${groupJid}`);
      return res.data?.code || '';
    } catch (err: any) {
      throw new Error(`Failed to get invite code: ${err.response?.data?.message || err.message}`);
    }
  }

  onMessage(callback: (message: IncomingMessage) => void | Promise<void>): void {
    this.messageCallback = callback;
  }

  /**
   * Internal router method called by evolutionWebhook.ts
   */
  async triggerMessageWebhook(message: IncomingMessage): Promise<void> {
    if (this.messageCallback) {
      await this.messageCallback(message);
    }
  }

  async getGroups(): Promise<{ id: string; subject: string; }[]> {
    try {
      const res = await this.api.get(`/group/fetchAllGroups/${this.instanceName}?getParticipants=false`);
      // Adapt evolution API payload
      return (res.data || []).map((g: any) => ({
        id: g.id,
        subject: g.subject
      }));
    } catch (err: any) {
      return [];
    }
  }

  async downloadDocument(attachment: DocumentAttachment): Promise<Buffer> {
    try {
      // In evolution API, we can either use /message/downloadMedia or receive base64 in webhook.
      // If we configured webhook to include base64, we can decode it directly here if we stash it in directPath or url.
      // Assuming we pass base64 in `directPath` for simplicity during webhook parsing:
      if (attachment.directPath && attachment.directPath.startsWith('data:')) {
        const base64Data = attachment.directPath.split(',')[1] || attachment.directPath;
        return Buffer.from(base64Data, 'base64');
      }
      throw new Error('Not implemented for URL downloads without Base64 webhook mode.');
    } catch (err: any) {
      throw new Error(`Failed to download document: ${err.message}`);
    }
  }

  onGroupParticipantUpdate(callback: (event: { groupJid: string; participants: string[]; action: "add" | "remove"; }) => void | Promise<void>): void {
    this.groupParticipantCallback = callback;
  }

  isConnected(): boolean {
    return this.ready;
  }

  onConnectionOpen(callback: () => void | Promise<void>): void {
    // Handled inherently by the webhook system now, but can execute once on connect
    if (this.ready) {
      callback();
    }
  }

  getBotJid(): string | null {
    return this.botJid;
  }

  async clearSessionForJid(jid: string): Promise<void> {
    // No-op for Evolution API. It handles sessions internally.
    console.log(`[Evolution API] clearSessionForJid bypassed for ${jid}`);
  }

  async deleteMessage(jid: string, key: any): Promise<void> {
    try {
      await this.api.delete(`/message/delete/${this.instanceName}`, {
        data: {
          remoteJid: jid,
          messageId: key.id
        }
      });
    } catch (err: any) {
      console.warn(`[Evolution API] deleteMessage failed: ${err.message}`);
    }
  }
}
