import { randomBytes, randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import {
  HOST_PEER_ID,
  ROOM_ID_LENGTH,
  WS_CLOSE_KICKED,
  WS_CLOSE_REPLACED,
  WS_CLOSE_ROOM_CLOSED,
  type ClientEntry,
  type ErrorCode,
  type JoinRoomMessage,
  type KickClientMessage,
  type OutgoingMessage,
  type RelayedSignalMessage,
  type ResumeRoomMessage,
  type Room,
  type ServerStats,
  type SignalMessage,
  type SocketMeta,
} from './types.js';
import { parseIncomingMessage } from './validation.js';

// Unambiguous uppercase alphanumeric alphabet (excludes 0, O, 1, I, L)
const ROOM_ID_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export interface RoomManagerOptions {
  maxClientsPerRoom?: number;
  /** How long a room survives without its host. 0 closes it immediately. */
  hostGraceMs?: number;
}

export const DEFAULT_HOST_GRACE_MS = 10 * 60 * 1000;

export class RoomManager {
  private readonly rooms = new Map<string, Room>();
  private readonly socketMeta = new Map<WebSocket, SocketMeta>();
  private readonly maxClientsPerRoom: number;
  private readonly hostGraceMs: number;

  constructor(options: RoomManagerOptions = {}) {
    this.maxClientsPerRoom = options.maxClientsPerRoom ?? 8;
    this.hostGraceMs = options.hostGraceMs ?? DEFAULT_HOST_GRACE_MS;
  }

  public handleRawMessage(socket: WebSocket, rawText: string): void {
    const result = parseIncomingMessage(rawText);
    if (!result.ok) {
      this.sendError(socket, result.code, result.message);
      return;
    }

    const msg = result.value;
    switch (msg.type) {
      case 'CREATE_ROOM':
        this.handleCreateRoom(socket);
        break;
      case 'RESUME_ROOM':
        this.handleResumeRoom(socket, msg);
        break;
      case 'CLOSE_ROOM':
        this.handleCloseRoom(socket);
        break;
      case 'JOIN_ROOM':
        this.handleJoinRoom(socket, msg);
        break;
      case 'SIGNAL':
        this.handleSignal(socket, msg);
        break;
      case 'KICK_CLIENT':
        this.handleKickClient(socket, msg);
        break;
      case 'PING':
        this.send(socket, {
          type: 'PONG',
          ...(msg.ts !== undefined ? { ts: msg.ts } : {}),
          serverTime: Date.now(),
        });
        break;
    }
  }

  public handleCreateRoom(socket: WebSocket): void {
    if (this.socketMeta.has(socket)) {
      this.sendError(
        socket,
        'ALREADY_IN_ROOM',
        'This connection is already associated with an active room.',
      );
      return;
    }

    const roomId = this.generateUniqueRoomId();
    const room: Room = {
      id: roomId,
      hostSocket: socket,
      hostToken: randomBytes(24).toString('hex'),
      hostGraceTimer: null,
      clients: new Map<string, ClientEntry>(),
      createdAt: Date.now(),
    };

    this.rooms.set(roomId, room);
    this.socketMeta.set(socket, { role: 'host', roomId });

    this.send(socket, {
      type: 'ROOM_CREATED',
      roomId,
      hostToken: room.hostToken,
    });
  }

  public handleResumeRoom(socket: WebSocket, msg: ResumeRoomMessage): void {
    if (this.socketMeta.has(socket)) {
      this.sendError(
        socket,
        'ALREADY_IN_ROOM',
        'This connection is already associated with an active room.',
      );
      return;
    }

    const room = this.rooms.get(msg.roomId);
    if (!room) {
      this.sendError(socket, 'ROOM_NOT_FOUND', `Room "${msg.roomId}" was not found.`);
      return;
    }
    if (room.hostToken !== msg.hostToken) {
      this.sendError(socket, 'FORBIDDEN', 'Invalid host token for this room.');
      return;
    }

    if (room.hostSocket) {
      this.dropSocket(room.hostSocket, 'Host resumed from another connection');
    }
    this.clearHostGrace(room);
    room.hostSocket = socket;
    this.socketMeta.set(socket, { role: 'host', roomId: room.id });

    this.send(socket, {
      type: 'ROOM_RESUMED',
      roomId: room.id,
      clients: Array.from(room.clients.values(), (client) => ({
        clientId: client.id,
        clientName: client.name,
      })),
    });

    // Sent after ROOM_RESUMED so the host knows each mic before its new offer arrives
    for (const client of room.clients.values()) {
      this.send(client.socket, { type: 'HOST_RESUMED', roomId: room.id });
    }
  }

  public handleCloseRoom(socket: WebSocket): void {
    const meta = this.socketMeta.get(socket);
    if (!meta || meta.role !== 'host') {
      this.sendError(socket, 'FORBIDDEN', 'Only the room host can close the room.');
      return;
    }

    this.socketMeta.delete(socket);
    const room = this.rooms.get(meta.roomId);
    if (room) {
      this.closeRoom(room, 'Closed by host');
    }
  }

  public handleJoinRoom(socket: WebSocket, msg: JoinRoomMessage): void {
    if (this.socketMeta.has(socket)) {
      this.sendError(
        socket,
        'ALREADY_IN_ROOM',
        'This connection is already associated with an active room.',
      );
      return;
    }

    const room = this.rooms.get(msg.roomId);
    if (!room) {
      this.sendError(socket, 'ROOM_NOT_FOUND', `Room "${msg.roomId}" was not found.`);
      return;
    }

    // A rejoining mic replaces its own stale entry, which may not have timed out yet
    const stale = msg.resumeId ? room.clients.get(msg.resumeId) : undefined;
    if (stale) {
      room.clients.delete(stale.id);
      this.dropSocket(stale.socket, 'Rejoined from another connection');
    }

    if (room.clients.size >= this.maxClientsPerRoom) {
      this.sendError(
        socket,
        'ROOM_FULL',
        `Room "${msg.roomId}" has reached the maximum capacity of ${this.maxClientsPerRoom} clients.`,
      );
      return;
    }

    const clientId = msg.resumeId ?? randomUUID();
    const clientEntry: ClientEntry = {
      id: clientId,
      name: msg.clientName,
      socket,
      joinedAt: Date.now(),
    };

    room.clients.set(clientId, clientEntry);
    this.socketMeta.set(socket, {
      role: 'client',
      roomId: room.id,
      clientId,
    });

    this.send(socket, {
      type: 'ROOM_JOINED',
      roomId: room.id,
      clientId,
      clientName: clientEntry.name,
    });

    if (!room.hostSocket) {
      this.send(socket, { type: 'HOST_AWAY', roomId: room.id });
      return;
    }

    this.send(room.hostSocket, {
      type: 'CLIENT_JOINED',
      roomId: room.id,
      clientId,
      clientName: clientEntry.name,
    });
  }

  public handleSignal(socket: WebSocket, msg: SignalMessage): void {
    const meta = this.socketMeta.get(socket);
    if (!meta) {
      this.sendError(socket, 'NOT_IN_ROOM', 'Join or create a room before sending SIGNAL messages.');
      return;
    }

    const room = this.rooms.get(meta.roomId);
    if (!room) {
      this.sendError(socket, 'ROOM_NOT_FOUND', 'Associated room no longer exists.');
      return;
    }

    if (meta.role === 'host') {
      const targetClient = room.clients.get(msg.targetId);
      if (!targetClient) {
        this.sendError(
          socket,
          'TARGET_NOT_FOUND',
          `Client "${msg.targetId}" is not connected to room "${room.id}".`,
        );
        return;
      }

      const relayed: RelayedSignalMessage = {
        type: 'SIGNAL',
        senderId: HOST_PEER_ID,
        targetId: targetClient.id,
        ...(msg.sdp !== undefined ? { sdp: msg.sdp } : {}),
        ...(msg.candidate !== undefined ? { candidate: msg.candidate } : {}),
      };
      this.send(targetClient.socket, relayed);
      return;
    }

    // Star topology: clients may only signal the room host
    if (msg.targetId !== HOST_PEER_ID) {
      this.sendError(socket, 'FORBIDDEN', 'Clients can only relay SIGNAL messages to "host".');
      return;
    }

    const relayed: RelayedSignalMessage = {
      type: 'SIGNAL',
      senderId: meta.clientId,
      targetId: HOST_PEER_ID,
      ...(msg.sdp !== undefined ? { sdp: msg.sdp } : {}),
      ...(msg.candidate !== undefined ? { candidate: msg.candidate } : {}),
    };
    this.send(room.hostSocket, relayed);
  }

  public handleKickClient(socket: WebSocket, msg: KickClientMessage): void {
    const meta = this.socketMeta.get(socket);
    if (!meta) {
      this.sendError(socket, 'NOT_IN_ROOM', 'You must host a room to kick clients.');
      return;
    }

    if (meta.role !== 'host') {
      this.sendError(socket, 'FORBIDDEN', 'Only the room host can kick clients.');
      return;
    }

    const room = this.rooms.get(meta.roomId);
    if (!room) {
      this.sendError(socket, 'ROOM_NOT_FOUND', 'Associated room no longer exists.');
      return;
    }

    const targetClient = room.clients.get(msg.clientId);
    if (!targetClient) {
      this.sendError(
        socket,
        'CLIENT_NOT_FOUND',
        `Client "${msg.clientId}" was not found in room "${room.id}".`,
      );
      return;
    }

    // Remove state before closing to avoid duplicate CLIENT_LEFT notifications on close
    room.clients.delete(targetClient.id);
    this.socketMeta.delete(targetClient.socket);

    const reason = msg.reason ?? 'Removed by host';

    this.send(targetClient.socket, {
      type: 'KICKED',
      roomId: room.id,
      reason,
    });

    if (
      targetClient.socket.readyState === WebSocket.OPEN ||
      targetClient.socket.readyState === WebSocket.CONNECTING
    ) {
      targetClient.socket.close(WS_CLOSE_KICKED, reason);
    }

    this.send(room.hostSocket, {
      type: 'CLIENT_LEFT',
      roomId: room.id,
      clientId: targetClient.id,
      reason: 'kicked',
    });
  }

  public handleDisconnect(socket: WebSocket): void {
    const meta = this.socketMeta.get(socket);
    if (!meta) {
      return;
    }

    this.socketMeta.delete(socket);

    const room = this.rooms.get(meta.roomId);
    if (!room) {
      return;
    }

    if (meta.role === 'client') {
      const removed = room.clients.delete(meta.clientId);
      if (removed) {
        this.send(room.hostSocket, {
          type: 'CLIENT_LEFT',
          roomId: room.id,
          clientId: meta.clientId,
          reason: 'disconnected',
        });
      }
      return;
    }

    if (room.hostSocket !== socket) {
      return;
    }

    if (this.hostGraceMs <= 0) {
      this.closeRoom(room, 'Host disconnected');
      return;
    }

    // Keep the room so the operator can reopen the panel or recover from a network drop
    room.hostSocket = null;
    this.clearHostGrace(room);
    room.hostGraceTimer = setTimeout(() => {
      this.closeRoom(room, 'Host disconnected');
    }, this.hostGraceMs);
    room.hostGraceTimer.unref();

    for (const client of room.clients.values()) {
      this.send(client.socket, { type: 'HOST_AWAY', roomId: room.id });
    }
  }

  private closeRoom(room: Room, closeReason: string): void {
    this.clearHostGrace(room);
    this.rooms.delete(room.id);

    for (const client of room.clients.values()) {
      this.socketMeta.delete(client.socket);
      this.send(client.socket, {
        type: 'ROOM_CLOSED',
        roomId: room.id,
        reason: closeReason,
      });

      if (
        client.socket.readyState === WebSocket.OPEN ||
        client.socket.readyState === WebSocket.CONNECTING
      ) {
        client.socket.close(WS_CLOSE_ROOM_CLOSED, closeReason);
      }
    }

    room.clients.clear();
  }

  public getRoom(roomId: string): Room | undefined {
    return this.rooms.get(roomId);
  }

  public getStats(activeConnections: number): ServerStats {
    let clientCount = 0;
    for (const room of this.rooms.values()) {
      clientCount += room.clients.size;
    }

    return {
      rooms: this.rooms.size,
      clients: clientCount,
      connections: activeConnections,
    };
  }

  public clear(): void {
    for (const room of this.rooms.values()) {
      this.clearHostGrace(room);
    }
    this.rooms.clear();
    this.socketMeta.clear();
  }

  private clearHostGrace(room: Room): void {
    if (room.hostGraceTimer) {
      clearTimeout(room.hostGraceTimer);
      room.hostGraceTimer = null;
    }
  }

  /** Detaches a superseded connection without announcing a departure. */
  private dropSocket(socket: WebSocket, reason: string): void {
    this.socketMeta.delete(socket);
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      socket.close(WS_CLOSE_REPLACED, reason);
    }
  }

  private generateUniqueRoomId(): string {
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const bytes = randomBytes(ROOM_ID_LENGTH);
      let id = '';
      for (let i = 0; i < ROOM_ID_LENGTH; i += 1) {
        const byte = bytes[i] ?? 0;
        id += ROOM_ID_ALPHABET[byte % ROOM_ID_ALPHABET.length];
      }
      if (!this.rooms.has(id)) {
        return id;
      }
    }
    throw new Error('Failed to generate a unique room ID.');
  }

  private send(socket: WebSocket | null, message: OutgoingMessage): void {
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message));
    }
  }

  private sendError(socket: WebSocket, code: ErrorCode, message: string): void {
    this.send(socket, {
      type: 'ERROR',
      code,
      message,
    });
  }
}
