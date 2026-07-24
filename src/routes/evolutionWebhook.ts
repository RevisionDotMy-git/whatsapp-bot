import { FastifyInstance } from 'fastify';
import { EvolutionApiService } from '../services/EvolutionApiService.js';
import { IncomingMessage } from '../interfaces/IWhatsAppClient.js';
import { logAudit } from '../services/db.js';

export function registerEvolutionWebhookRoutes(server: FastifyInstance, evolutionService: EvolutionApiService) {
  server.post('/api/webhook/evolution', async (request, reply) => {
    // 1. Security Check
    const expectedKey = process.env.EVOLUTION_API_KEY || 'secure_evolution_api_key_2026';
    const reqKey = request.headers['apikey'] || request.headers['x-api-key'] || request.headers['authorization'];
    
    // Sometimes authorization header contains "Bearer "
    const cleanReqKey = typeof reqKey === 'string' ? reqKey.replace('Bearer ', '') : '';

    if (cleanReqKey !== expectedKey) {
      console.warn(`[Evolution Webhook] Invalid or missing API key. Received headers:`, request.headers);
      return reply.status(401).send({ error: 'Unauthorized' });
    }

    try {
      const payload = request.body as any;
      if (!payload || !payload.event) {
        return reply.status(400).send({ error: 'Invalid payload' });
      }

      if (payload.event === 'messages.upsert') {
        const messageData = payload.data;
        if (messageData.key && messageData.message) {
          // Determine text
          let text = '';
          if (messageData.message.conversation) {
            text = messageData.message.conversation;
          } else if (messageData.message.extendedTextMessage?.text) {
            text = messageData.message.extendedTextMessage.text;
          }

          // In Evolution API, remoteJid is the chat JID
          const chatJid = messageData.key.remoteJid;
          
          // Participant is the actual sender in a group, or same as remoteJid in DM
          const senderJid = messageData.key.participant || chatJid;
          
          // Build standardized IncomingMessage
          const incoming: IncomingMessage = {
            senderJid: senderJid,
            chatJid: chatJid,
            text: text,
            isGroup: chatJid.endsWith('@g.us'),
            timestamp: messageData.messageTimestamp || Math.floor(Date.now() / 1000),
            rawKey: messageData.key,
            senderPn: undefined // Will be resolved by CommandRouter logic if necessary, or we can try to extract from senderJid
          };

          // Handle LIDs and real phone numbers. Evolution API often provides real JID in participant.
          // If the bot itself sent the message from a companion device (fromMe=true), we want to process it.
          if (incoming.rawKey.fromMe) {
            // Orchestrator needs to handle this as a self-message
          }

          // Forward to the EvolutionApiService which triggers Orchestrator
          await evolutionService.triggerMessageWebhook(incoming);
        }
      }

      return reply.status(200).send({ status: 'SUCCESS' });
    } catch (err: any) {
      console.error(`[Evolution Webhook Error]: ${err.message}`);
      await logAudit('ERROR', 'EVOLUTION_WEBHOOK_FAIL', `Failed to process webhook: ${err.message}`);
      return reply.status(500).send({ error: 'Internal Server Error' });
    }
  });
}
