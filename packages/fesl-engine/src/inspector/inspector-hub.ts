import * as crypto from 'node:crypto';
import { IncomingMessage } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { InspectorPacketEvent, InspectorConnectionEvent } from '@mohpa/shared';
import { config } from '../config/config.js';
import { redactSensitive, redactSensitiveString } from '../utils/redact.js';

function safeSecretEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export class InspectorHub {
  private static instance: InspectorHub;
  private wss: WebSocketServer | null = null;
  private clients = new Set<WebSocket>();
  private recentPackets: InspectorPacketEvent[] = [];
  private maxHistory = 200;
  private maxClients = 20;

  private constructor() {}

  public static getInstance(): InspectorHub {
    if (!InspectorHub.instance) {
      InspectorHub.instance = new InspectorHub();
    }
    return InspectorHub.instance;
  }

  public start(port: number = config.inspectorPort): void {
    if (this.wss) return;
    if (port <= 0) return;

    const bindHost = process.env.INSPECTOR_HOST || '127.0.0.1';

    try {
      this.wss = new WebSocketServer({ port, host: bindHost, maxPayload: 16 * 1024 }, () => {
        console.log(`[InspectorHub] WebSocket inspector listening on ws://${bindHost}:${port}`);
      });

      this.wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
        if (this.clients.size >= this.maxClients) {
          ws.close(1013, 'Too many inspector clients');
          return;
        }

        // Require internal API key header (unless in unit tests with no key configured)
        if (config.internalApiKey) {
          const headerKey =
            (typeof req.headers['x-internal-api-key'] === 'string' && req.headers['x-internal-api-key']) ||
            (typeof req.headers['x-internal-key'] === 'string' && req.headers['x-internal-key']) ||
            (typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')
              ? req.headers.authorization.slice(7).trim()
              : '');
          if (!headerKey || !safeSecretEqual(headerKey, config.internalApiKey)) {
            ws.close(1008, 'Unauthorized');
            return;
          }
        }

        this.clients.add(ws);

        // Send recent packet history on connect
        const initMessage = JSON.stringify({
          type: 'history',
          packets: this.recentPackets,
        });
        ws.send(initMessage);

        ws.on('close', () => {
          this.clients.delete(ws);
        });

        ws.on('error', () => {
          this.clients.delete(ws);
        });
      });

      this.wss.on('error', (err) => {
        console.warn(`[InspectorHub] WebSocket server error: ${err.message}`);
      });
    } catch (err) {
      console.warn(`[InspectorHub] Failed to start WebSocket inspector: ${(err as Error).message}`);
    }
  }

  /**
   * Broadcasts a packet event to all connected inspector UI clients.
   */
  public broadcastPacket(event: InspectorPacketEvent): void {
    const sanitized: InspectorPacketEvent = {
      ...event,
      lkey: event.lkey ? '[REDACTED]' : event.lkey,
      payload: redactSensitive(event.payload) as Record<string, any>,
      rawPayload: redactSensitiveString(event.rawPayload || ''),
    };

    // Add to ring buffer
    this.recentPackets.push(sanitized);
    if (this.recentPackets.length > this.maxHistory) {
      this.recentPackets.shift();
    }

    if (this.clients.size === 0) return;

    const payload = JSON.stringify({
      type: 'packet',
      data: sanitized,
    });

    for (const client of this.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  }

  /**
   * Broadcasts a connection event to inspector UI clients.
   */
  public broadcastConnection(event: InspectorConnectionEvent): void {
    if (this.clients.size === 0) return;

    const payload = JSON.stringify({
      type: 'connection',
      data: event,
    });

    for (const client of this.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  }

  public getHistory(): InspectorPacketEvent[] {
    return [...this.recentPackets];
  }

  public close(): void {
    if (this.wss) {
      for (const client of this.clients) {
        try {
          client.terminate();
        } catch {}
      }
      this.wss.close();
      this.wss = null;
      this.clients.clear();
    }
  }
}

