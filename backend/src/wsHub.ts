import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { WsEvent } from './types.ts';

export class WireTapWsHub {
  private readonly wss: WebSocketServer;
  private readonly rooms = new Map<string, Set<WebSocket>>();

  constructor(httpServer: HttpServer) {
    this.wss = new WebSocketServer({ noServer: true });

    httpServer.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      const slug = this.extractBucketSlug(request.url ?? '');
      if (!slug) {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }

      this.wss.handleUpgrade(request, socket, head, (ws) => {
        this.registerClient(slug, ws);
      });
    });
  }

  private extractBucketSlug(rawUrl: string): string | null {
    try {
      const parsed = new URL(rawUrl, 'http://localhost');
      const match = /^\/ws\/buckets\/([a-zA-Z0-9_-]+)\/?$/.exec(parsed.pathname);
      return match ? match[1] : null;
    } catch {
      return null;
    }
  }

  private registerClient(bucketSlug: string, ws: WebSocket): void {
    let room = this.rooms.get(bucketSlug);
    if (!room) {
      room = new Set<WebSocket>();
      this.rooms.set(bucketSlug, room);
    }
    room.add(ws);

    const welcome: WsEvent = {
      type: 'bucket.connected',
      bucketSlug,
      timestamp: new Date().toISOString(),
    };
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(welcome));
    }

    const cleanup = () => {
      const currentRoom = this.rooms.get(bucketSlug);
      if (currentRoom) {
        currentRoom.delete(ws);
        if (currentRoom.size === 0) {
          this.rooms.delete(bucketSlug);
        }
      }
    };

    ws.on('close', cleanup);
    ws.on('error', cleanup);
  }

  public broadcast(bucketSlug: string, event: WsEvent): void {
    const room = this.rooms.get(bucketSlug);
    if (!room || room.size === 0) return;

    const serialized = JSON.stringify(event);
    for (const client of room) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(serialized);
      }
    }
  }

  public getSubscriberCount(bucketSlug: string): number {
    return this.rooms.get(bucketSlug)?.size ?? 0;
  }

  public close(): Promise<void> {
    for (const room of this.rooms.values()) {
      for (const client of room) {
        client.terminate();
      }
    }
    this.rooms.clear();
    return new Promise((resolve) => {
      this.wss.close(() => resolve());
    });
  }
}
