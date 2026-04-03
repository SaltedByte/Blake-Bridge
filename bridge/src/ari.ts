import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { config } from './config.js';
import { createLogger } from './logger.js';

const log = createLogger('ari');

export interface AriChannel {
  id: string;
  name: string;
}

interface AriEvent {
  type: string;
  application?: string;
  channel?: AriChannel;
}

export class AriClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;

  async start(): Promise<void> {
    await this.connectWebSocket();
  }

  async stop(): Promise<void> {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ws?.close();
    this.ws = null;
  }

  async createBridge(bridgeId: string): Promise<void> {
    await this.request('POST', `bridges/${bridgeId}`, {
      type: 'mixing',
      name: bridgeId,
    });
  }

  async deleteBridge(bridgeId: string): Promise<void> {
    await this.request('DELETE', `bridges/${bridgeId}`);
  }

  async addChannelToBridge(bridgeId: string, channelId: string): Promise<void> {
    await this.request('POST', `bridges/${bridgeId}/addChannel`, {
      channel: channelId,
    });
  }

  async createExternalMedia(): Promise<AriChannel> {
    return this.request<AriChannel>('POST', 'channels/externalMedia', {
      app: config.ariApp,
      external_host: `${config.mediaAdvertiseHost}:${config.mediaAdvertisePort}`,
      encapsulation: 'rtp',
      transport: 'udp',
      connection_type: 'client',
      direction: 'both',
      format: 'ulaw',
    });
  }

  async hangupChannel(channelId: string): Promise<void> {
    await this.request('DELETE', `channels/${channelId}`);
  }

  async getChannelVar(channelId: string, variable: string): Promise<string> {
    const response = await this.request<{ value?: string }>('GET', `channels/${channelId}/variable`, { variable });
    return response.value ?? '';
  }

  private async connectWebSocket(): Promise<void> {
    const url = new URL('/ari/events', config.ariBaseUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('app', config.ariApp);
    url.searchParams.set('api_key', `${config.ariUsername}:${config.ariPassword}`);
    url.searchParams.set('subscribeAll', 'true');

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url, {
        handshakeTimeout: 15_000,
      });

      ws.once('open', () => {
        this.ws = ws;
        log.info('Connected to ARI websocket');
        resolve();
      });

      ws.once('error', reject);

      ws.on('message', (payload) => {
        try {
          const event = JSON.parse(payload.toString()) as AriEvent;
          this.emit('event', event);
        } catch (error) {
          log.warn('Failed to parse ARI event', { error: (error as Error).message });
        }
      });

      ws.on('close', () => {
        if (this.ws === ws) {
          this.ws = null;
        }
        log.warn('ARI websocket closed');
        this.scheduleReconnect();
      });
    });
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) {
      return;
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectWebSocket().catch((error) => {
        log.error('Failed to reconnect ARI websocket', { error: (error as Error).message });
        this.scheduleReconnect();
      });
    }, 2_000);
  }

  private async request<T = void>(method: string, path: string, query?: Record<string, string>): Promise<T> {
    const normalizedBase = config.ariBaseUrl.endsWith('/') ? config.ariBaseUrl : `${config.ariBaseUrl}/`;
    const url = new URL(path, normalizedBase);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        url.searchParams.set(key, value);
      }
    }

    const auth = Buffer.from(`${config.ariUsername}:${config.ariPassword}`).toString('base64');
    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Basic ${auth}`,
      },
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`ARI ${method} ${path} failed: ${response.status} ${text}`);
    }

    if (response.status === 204) {
      return undefined as T;
    }

    return response.json() as Promise<T>;
  }
}
