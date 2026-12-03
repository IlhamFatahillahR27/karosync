import { AudioCapture, formatMicrophoneError } from './audio-capture';
import {
  DEFAULT_AUDIO_CAPTURE_MODE,
  isValidWebSocketUrl,
  normalizeRoomId,
  validateClientName,
  validateRoomId,
  type AudioCaptureMode,
} from './config';
import type { RelayedSignalMessage } from './protocol';
import { SignalingClient, type SignalingClientOptions } from './signaling-client';
import { WakeLockController, type WakeLockState } from './wake-lock';
import {
  WebRtcSender,
  type RouteInfo,
  type WebRtcSenderOptions,
} from './webrtc-sender';

export type ConnectionStatus = 'disconnected' | 'connecting' | 'live' | 'muted_by_host';

export interface MicSessionState {
  status: ConnectionStatus;
  statusDetail: string;
  roomId: string;
  clientId: string | null;
  clientName: string;
  signalingUrl: string;
  audioMode: AudioCaptureMode;
  selfMuted: boolean;
  hostMuted: boolean;
  wakeLockState: WakeLockState;
  routeInfo: RouteInfo | null;
  serverPingMs: number | null;
  error: string | null;
}

export interface ConnectRequest {
  roomId: string;
  clientName: string;
  signalingUrl: string;
  audioMode?: AudioCaptureMode;
}

export interface AudioCaptureLike {
  start(callbacks?: { mode?: AudioCaptureMode; onTrackEnded?: () => void }): Promise<MediaStream>;
  setMuted(muted: boolean): boolean;
  toggleMute(): boolean;
  isMuted(): boolean;
  getStream(): MediaStream | null;
  sampleAudio(): ReturnType<AudioCapture['sampleAudio']>;
  stop(): void;
}

export interface SignalingClientLike {
  connect(): void;
  sendSignal(payload: Parameters<SignalingClient['sendSignal']>[0]): boolean;
  disconnect(): void;
}

export interface WebRtcSenderLike {
  startOffer(): Promise<void>;
  handleIncomingSignal(msg: RelayedSignalMessage): Promise<void>;
  sendSelfMute(muted: boolean): void;
  close(): void;
}

export interface WakeLockControllerLike {
  getState(): WakeLockState;
  acquire(): Promise<WakeLockState>;
  release(): Promise<void>;
}

export interface MicSessionDependencies {
  audioCapture?: AudioCaptureLike;
  createSignalingClient?: (options: SignalingClientOptions) => SignalingClientLike;
  createWebRtcSender?: (options: WebRtcSenderOptions) => WebRtcSenderLike;
  createWakeLockController?: (onStateChange: (state: WakeLockState) => void) => WakeLockControllerLike;
}

const MAX_RECONNECT_ATTEMPTS = 20;
const MAX_RECONNECT_DELAY_MS = 8000;
const P2P_DISCONNECT_GRACE_MS = 8000;
const WAITING_FOR_HOST_DETAIL = 'Panel Operator sedang tidak aktif. Menunggu tersambung kembali...';

export type SessionListener = (state: MicSessionState) => void;

export class MicSession {
  private readonly audioCapture: AudioCaptureLike;
  private readonly createSignalingClient: (options: SignalingClientOptions) => SignalingClientLike;
  private readonly createWebRtcSender: (options: WebRtcSenderOptions) => WebRtcSenderLike;
  private readonly wakeLock: WakeLockControllerLike;

  private signaling: SignalingClientLike | null = null;
  private webrtc: WebRtcSenderLike | null = null;
  private listeners = new Set<SessionListener>();
  private sessionSeq = 0;
  private linkSeq = 0;
  private rtcSeq = 0;
  private stream: MediaStream | null = null;
  /** True once the room was joined, which makes later failures recoverable. */
  private established = false;
  private hostAway = false;
  private needsMicrophone = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private p2pTimer: ReturnType<typeof setTimeout> | null = null;
  private state: MicSessionState;

  constructor(
    initial: {
      roomId: string;
      clientName: string;
      signalingUrl: string;
      audioMode?: AudioCaptureMode;
    },
    deps: MicSessionDependencies = {},
  ) {
    this.audioCapture = deps.audioCapture ?? new AudioCapture();
    this.createSignalingClient =
      deps.createSignalingClient ?? ((options) => new SignalingClient(options));
    this.createWebRtcSender =
      deps.createWebRtcSender ?? ((options) => new WebRtcSender(options));
    this.wakeLock =
      deps.createWakeLockController?.((wakeLockState) => {
        this.updateState({ wakeLockState });
      }) ??
      new WakeLockController({
        onStateChange: (wakeLockState) => {
          this.updateState({ wakeLockState });
        },
      });

    this.state = {
      status: 'disconnected',
      statusDetail: 'Siap terhubung ke panggung KaroSync.',
      roomId: normalizeRoomId(initial.roomId),
      clientId: null,
      clientName: initial.clientName.trim(),
      signalingUrl: initial.signalingUrl,
      audioMode: initial.audioMode ?? DEFAULT_AUDIO_CAPTURE_MODE,
      selfMuted: false,
      hostMuted: false,
      wakeLockState: this.wakeLock.getState(),
      routeInfo: null,
      serverPingMs: null,
      error: null,
    };
  }

  public getState(): MicSessionState {
    return this.state;
  }

  public getAudioCapture(): AudioCaptureLike {
    return this.audioCapture;
  }

  public subscribe(listener: SessionListener): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public async connect(request: ConnectRequest): Promise<void> {
    const roomId = normalizeRoomId(request.roomId);
    const clientName = request.clientName.trim();
    const signalingUrl = request.signalingUrl.trim();
    const audioMode = request.audioMode ?? this.state.audioMode;

    const roomError = validateRoomId(roomId);
    if (roomError) {
      this.updateState({ roomId, clientName, signalingUrl, error: roomError });
      return;
    }

    const nameError = validateClientName(clientName);
    if (nameError) {
      this.updateState({ roomId, clientName, signalingUrl, error: nameError });
      return;
    }

    if (!isValidWebSocketUrl(signalingUrl)) {
      this.updateState({
        roomId,
        clientName,
        signalingUrl,
        error: 'URL Signaling Server harus diawali ws:// atau wss://.',
      });
      return;
    }

    this.teardownResources();
    const currentSeq = ++this.sessionSeq;

    this.updateState({
      status: 'connecting',
      statusDetail: 'Meminta izin mikrofon...',
      roomId,
      clientId: null,
      clientName,
      signalingUrl,
      audioMode,
      selfMuted: false,
      hostMuted: false,
      routeInfo: null,
      serverPingMs: null,
      error: null,
    });

    try {
      await this.startMicrophone(currentSeq);
    } catch (error) {
      if (currentSeq !== this.sessionSeq) {
        return;
      }
      const message =
        error instanceof Error ? error.message : formatMicrophoneError(error);
      this.failAndDisconnect(message, 'Gagal mengaktifkan mikrofon.');
      return;
    }

    if (currentSeq !== this.sessionSeq) {
      this.audioCapture.stop();
      return;
    }

    const wakeLockState = await this.wakeLock.acquire();
    if (currentSeq !== this.sessionSeq) {
      await this.wakeLock.release();
      return;
    }

    this.updateState({
      wakeLockState,
      statusDetail: `Menghubungi Room ${roomId}...`,
    });

    this.openSignaling(currentSeq);
  }

  /** Skips the backoff wait, e.g. when the phone wakes up or the network returns. */
  public retryNow(): void {
    if (this.reconnectTimer === null) {
      return;
    }
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    void this.runReconnect(this.sessionSeq);
  }

  private async startMicrophone(currentSeq: number): Promise<void> {
    this.stream = await this.audioCapture.start({
      mode: this.state.audioMode,
      onTrackEnded: () => {
        if (currentSeq !== this.sessionSeq) {
          return;
        }
        if (!this.established) {
          this.failAndDisconnect(
            'Mikrofon terputus oleh sistem atau perangkat audio berubah.',
            'Mikrofon terputus.',
          );
          return;
        }
        this.needsMicrophone = true;
        this.scheduleReconnect('Mikrofon terputus oleh sistem.');
      },
    });
  }

  private openSignaling(currentSeq: number): void {
    const currentLink = ++this.linkSeq;
    const isStale = () => currentSeq !== this.sessionSeq || currentLink !== this.linkSeq;
    const resumeId = this.established ? this.state.clientId : null;

    const signaling = this.createSignalingClient({
      url: this.state.signalingUrl,
      roomId: this.state.roomId,
      clientName: this.state.clientName,
      ...(resumeId ? { resumeId } : {}),
      callbacks: {
        onJoined: (msg) => {
          if (isStale()) {
            return;
          }
          this.established = true;
          this.hostAway = false;
          this.updateState({
            roomId: msg.roomId,
            clientId: msg.clientId,
            clientName: msg.clientName,
          });
          this.startWebRtc(currentSeq);
        },

        onHostPresence: (away) => {
          if (isStale()) {
            return;
          }
          this.hostAway = away;
          if (!away) {
            this.startWebRtc(currentSeq);
            return;
          }
          this.reconnectAttempt = 0;
          // Audio already flowing peer-to-peer is left alone
          if (this.state.status !== 'live' && this.state.status !== 'muted_by_host') {
            this.waitForHost();
          }
        },

        onSignal: (msg) => {
          if (isStale() || !this.webrtc) {
            return;
          }
          const currentRtc = this.rtcSeq;
          void this.webrtc.handleIncomingSignal(msg).catch(() => {
            if (!isStale() && currentRtc === this.rtcSeq) {
              this.scheduleReconnect('Sinyal WebRTC bermasalah.');
            }
          });
        },

        onKicked: (msg) => {
          if (isStale()) {
            return;
          }
          this.failAndDisconnect(
            `Anda dikeluarkan oleh Operator: ${msg.reason}`,
            'Dikeluarkan oleh Operator.',
          );
        },

        onRoomClosed: (msg) => {
          if (isStale()) {
            return;
          }
          this.failAndDisconnect(
            `Sesi karaoke ditutup oleh Operator (${msg.reason}).`,
            'Room ditutup oleh Operator.',
          );
        },

        onError: (code, message) => {
          if (isStale()) {
            return;
          }
          if (!this.established || code === 'ROOM_NOT_FOUND' || code === 'ROOM_FULL') {
            this.failAndDisconnect(message, 'Koneksi gagal.');
            return;
          }
          if (code === 'CONNECTION_ERROR' || code === 'TIMEOUT') {
            this.scheduleReconnect('Signaling Server tidak terjangkau.');
          }
        },

        onClose: ({ expected }) => {
          if (isStale() || expected) {
            return;
          }
          if (!this.established) {
            this.failAndDisconnect(
              'Koneksi ke Signaling Server terputus. Coba hubungkan ulang.',
              'Terputus dari server.',
            );
            return;
          }
          this.scheduleReconnect('Koneksi ke server terputus.');
        },
      },
    });

    this.signaling = signaling;
    signaling.connect();
  }

  private startWebRtc(currentSeq: number): void {
    const stream = this.stream;
    if (!stream) {
      return;
    }
    this.closeWebRtc();
    const currentRtc = this.rtcSeq;
    const isStale = () => currentSeq !== this.sessionSeq || currentRtc !== this.rtcSeq;

    this.updateState({
      status: 'connecting',
      statusDetail: 'Menyiapkan jalur audio WebRTC P2P...',
      hostMuted: false,
      routeInfo: null,
    });

    const webrtc = this.createWebRtcSender({
      stream,
      initialSelfMuted: this.state.selfMuted,
      callbacks: {
        sendSignal: (payload) => {
          if (!isStale()) {
            this.signaling?.sendSignal(payload);
          }
        },
        onConnectionStateChange: (connState) => {
          if (!isStale()) {
            this.handleWebRtcStateChange(connState);
          }
        },
        onHostMuteChange: (muted) => {
          if (!isStale()) {
            this.handleHostMuteChange(muted);
          }
        },
        onRouteInfoChange: (routeInfo) => {
          if (!isStale()) {
            this.updateState({ routeInfo });
          }
        },
      },
    });

    this.webrtc = webrtc;

    void webrtc.startOffer().catch(() => {
      if (!isStale()) {
        this.scheduleReconnect('Negosiasi WebRTC gagal.');
      }
    });
  }

  private closeWebRtc(): void {
    this.rtcSeq += 1;
    this.clearP2pTimer();
    this.webrtc?.close();
    this.webrtc = null;
  }

  private waitForHost(): void {
    this.closeWebRtc();
    this.updateState({
      status: 'connecting',
      statusDetail: WAITING_FOR_HOST_DETAIL,
      hostMuted: false,
      routeInfo: null,
    });
  }

  private recoverAudio(): void {
    if (this.hostAway) {
      this.waitForHost();
      return;
    }
    this.scheduleReconnect('Koneksi audio P2P terputus.');
  }

  private scheduleReconnect(reason: string): void {
    if (this.reconnectTimer !== null) {
      return;
    }
    this.linkSeq += 1;
    this.hostAway = false;
    this.closeWebRtc();
    this.signaling?.disconnect();
    this.signaling = null;

    if (this.reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) {
      this.failAndDisconnect(
        `${reason} Gagal menyambung ulang. Periksa Wi-Fi lalu hubungkan lagi.`,
        'Terputus.',
      );
      return;
    }

    const delayMs = Math.min(MAX_RECONNECT_DELAY_MS, 1000 * 2 ** this.reconnectAttempt);
    this.reconnectAttempt += 1;
    this.updateState({
      status: 'connecting',
      statusDetail: `${reason} Menyambung ulang (percobaan ${this.reconnectAttempt})...`,
      hostMuted: false,
      routeInfo: null,
    });

    const currentSeq = this.sessionSeq;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.runReconnect(currentSeq);
    }, delayMs);
  }

  private async runReconnect(currentSeq: number): Promise<void> {
    if (currentSeq !== this.sessionSeq) {
      return;
    }
    if (this.needsMicrophone) {
      try {
        await this.startMicrophone(currentSeq);
      } catch {
        if (currentSeq === this.sessionSeq) {
          this.scheduleReconnect('Mikrofon belum tersedia.');
        }
        return;
      }
      if (currentSeq !== this.sessionSeq) {
        this.audioCapture.stop();
        return;
      }
      this.needsMicrophone = false;
      this.audioCapture.setMuted(this.state.selfMuted);
    }
    this.openSignaling(currentSeq);
  }

  private clearP2pTimer(): void {
    if (this.p2pTimer !== null) {
      clearTimeout(this.p2pTimer);
      this.p2pTimer = null;
    }
  }

  public toggleSelfMute(): void {
    if (this.state.status === 'disconnected') {
      return;
    }
    const nextMuted = this.audioCapture.toggleMute();
    this.webrtc?.sendSelfMute(nextMuted);
    this.updateState({ selfMuted: nextMuted });
  }

  public disconnect(detail = 'Mikrofon diputus.'): void {
    this.sessionSeq += 1;
    this.teardownResources();
    this.updateState({
      status: 'disconnected',
      statusDetail: detail,
      clientId: null,
      selfMuted: false,
      hostMuted: false,
      routeInfo: null,
      serverPingMs: null,
      error: null,
    });
  }

  private handleWebRtcStateChange(connState: RTCPeerConnectionState): void {
    switch (connState) {
      case 'connecting':
      case 'new':
        this.updateState({
          status: 'connecting',
          statusDetail: 'Menghubungkan audio P2P ke Operator...',
        });
        break;

      case 'connected':
        this.clearP2pTimer();
        this.reconnectAttempt = 0;
        this.updateState({
          status: this.state.hostMuted ? 'muted_by_host' : 'live',
          statusDetail: this.state.hostMuted
            ? 'Mikrofon dibisukan sementara oleh Operator.'
            : 'Suara Anda tersambung langsung ke panggung.',
          error: null,
        });
        break;

      case 'disconnected':
        this.updateState({
          status: 'connecting',
          statusDetail: 'Koneksi P2P terganggu, mencoba menyambung ulang...',
        });
        // Brief Wi-Fi drops often heal by themselves before a full rejoin is needed
        this.clearP2pTimer();
        this.p2pTimer = setTimeout(() => {
          this.p2pTimer = null;
          this.recoverAudio();
        }, P2P_DISCONNECT_GRACE_MS);
        break;

      case 'failed':
      case 'closed':
        this.recoverAudio();
        break;
    }
  }

  private handleHostMuteChange(muted: boolean): void {
    if (this.state.status === 'disconnected') {
      return;
    }

    const isLiveOrHostMuted =
      this.state.status === 'live' || this.state.status === 'muted_by_host';

    this.updateState({
      hostMuted: muted,
      ...(isLiveOrHostMuted
        ? {
            status: muted ? 'muted_by_host' : 'live',
            statusDetail: muted
              ? 'Mikrofon dibisukan sementara oleh Operator.'
              : 'Suara Anda tersambung langsung ke panggung.',
          }
        : {}),
    });
  }

  private failAndDisconnect(errorMessage: string, statusDetail: string): void {
    this.sessionSeq += 1;
    this.teardownResources();
    this.updateState({
      status: 'disconnected',
      statusDetail,
      clientId: null,
      selfMuted: false,
      hostMuted: false,
      routeInfo: null,
      serverPingMs: null,
      error: errorMessage,
    });
  }

  private teardownResources(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.linkSeq += 1;
    this.established = false;
    this.hostAway = false;
    this.needsMicrophone = false;
    this.reconnectAttempt = 0;
    this.stream = null;
    this.closeWebRtc();

    if (this.signaling) {
      this.signaling.disconnect();
      this.signaling = null;
    }

    this.audioCapture.stop();
    void this.wakeLock.release();
  }

  private updateState(partial: Partial<MicSessionState>): void {
    this.state = { ...this.state, ...partial };
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }
}
