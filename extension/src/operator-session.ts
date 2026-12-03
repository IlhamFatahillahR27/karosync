import {
  AudioMixer,
  COMPRESSOR_PRESETS,
  MAX_COMPRESSOR_THRESHOLD_DB,
  MIN_COMPRESSOR_THRESHOLD_DB,
  normalizeAntiFeedbackDsp,
  type AntiFeedbackDspSettings,
  type BuiltInCompressorPresetId,
  type CompressorPresetId,
  type CompressorSettings,
  type MixerSampleSnapshot,
} from './audio-mixer';
import {
  buildMicJoinUrl,
  isValidHttpUrl,
  isValidWebSocketUrl,
  loadAntiFeedbackDsp,
  loadCompressorConfig,
  loadDuckingEnabled,
  loadOperatorSettings,
  localRoomStore,
  saveAntiFeedbackDsp,
  saveCompressorConfig,
  saveDuckingEnabled,
  saveOperatorSettings,
  type OperatorSettings,
  type RoomStore,
  type SavedCompressorConfig,
  type SavedPeerPrefs,
  type SavedRoom,
} from './config';
import { QuickDuckingController } from './ducking';
import {
  HostSignalingClient,
  WS_CLOSE_REPLACED,
  testSignalingConnection,
  type ConnectionTestResult,
  type HostSignalingOptions,
} from './host-signaling';
import type { RelayedSignalMessage, YouTubeActionResponse, YouTubeStatusResponse } from './protocol';
import {
  WebRtcReceiverManager,
  type RouteInfo,
  type WebRtcReceiverManagerOptions,
} from './webrtc-receiver';
import { YouTubeController } from './youtube-controller';

export type RoomStatus = 'idle' | 'connecting' | 'live' | 'error';

export interface PeerMicState {
  clientId: string;
  name: string;
  connectionState: RTCPeerConnectionState;
  volume: number;
  hostMuted: boolean;
  selfMuted: boolean;
  routeInfo: RouteInfo | null;
}

export interface YouTubePanelState {
  connected: boolean;
  title: string;
  targetVolume: number;
  effectiveVolume: number;
  muted: boolean;
  paused: boolean;
  duckingEnabled: boolean;
  isDucked: boolean;
}

export type ConnectionTestStatus = 'idle' | 'testing' | 'ok' | 'error';

export interface ConnectionTestState {
  status: ConnectionTestStatus;
  pingMs: number | null;
  message: string | null;
}

export interface OperatorState {
  roomStatus: RoomStatus;
  statusDetail: string;
  roomId: string | null;
  joinUrl: string | null;
  error: string | null;
  serverPingMs: number | null;
  connectionTest: ConnectionTestState;
  audioContextState: AudioContextState;
  audioLatencyMs: number | null;
  compressorPreset: CompressorPresetId;
  compressor: CompressorSettings;
  antiFeedback: AntiFeedbackDspSettings;
  settings: OperatorSettings;
  masterVocalVolume: number;
  youtube: YouTubePanelState;
  peers: PeerMicState[];
}

export interface HostSignalingLike {
  connect(): void;
  sendSignal(
    targetClientId: string,
    payload: Parameters<HostSignalingClient['sendSignal']>[1],
  ): boolean;
  kickClient(clientId: string, reason?: string): boolean;
  closeRoom?(): boolean;
  disconnect(): void;
}

export interface WebRtcReceiverLike {
  ensurePeer(clientId: string): void;
  handleIncomingSignal(msg: RelayedSignalMessage): Promise<void>;
  setHostMute(clientId: string, muted: boolean): void;
  removePeer(clientId: string): void;
  closeAll(): void;
}

export interface AudioMixerLike {
  getContextState(): AudioContextState;
  ensureRunning(): Promise<AudioContextState>;
  attachStream(clientId: string, stream: MediaStream): void;
  setPeerVolume(clientId: string, volume: number): void;
  setPeerMuted(clientId: string, muted: boolean): void;
  setMasterVolume(volume: number): void;
  getCompressorSettings?(): CompressorSettings;
  setCompressorSettings?(partial: Partial<CompressorSettings>): CompressorSettings;
  getAntiFeedbackDsp?(): AntiFeedbackDspSettings;
  setAntiFeedbackDsp?(partial: Partial<AntiFeedbackDspSettings>): AntiFeedbackDspSettings;
  getOutputLatencyMs?(): number | null;
  sampleLevels(nowMs?: number): MixerSampleSnapshot;
  setTickListener?(listener: (() => void) | null): void;
  resetFeedbackNotches?(): void;
  removePeer(clientId: string): void;
  dispose(): Promise<void>;
}

export interface YouTubeControllerLike {
  getStatus(): Promise<YouTubeStatusResponse | null>;
  setVolume(volume: number, muted?: boolean): Promise<YouTubeActionResponse | null>;
}

export interface OperatorSessionDependencies {
  initialSettings?: OperatorSettings;
  initialDuckingEnabled?: boolean;
  initialCompressorConfig?: SavedCompressorConfig;
  initialAntiFeedbackDsp?: Partial<AntiFeedbackDspSettings>;
  youtubePollIntervalMs?: number;
  createSignalingClient?: (options: HostSignalingOptions) => HostSignalingLike;
  testSignalingFn?: (url: string) => Promise<ConnectionTestResult>;
  createWebRtcManager?: (options: WebRtcReceiverManagerOptions) => WebRtcReceiverLike;
  audioMixer?: AudioMixerLike;
  youtubeController?: YouTubeControllerLike;
  duckingController?: QuickDuckingController;
  roomStore?: RoomStore;
}

export type OperatorStateListener = (state: OperatorState) => void;

const DEFAULT_YT_POLL_INTERVAL_MS = 2500;
const MAX_RECONNECT_ATTEMPTS = 20;
const MAX_RECONNECT_DELAY_MS = 8000;

export class OperatorSession {
  private readonly createSignalingClient: (options: HostSignalingOptions) => HostSignalingLike;
  private readonly testSignalingFn: (url: string) => Promise<ConnectionTestResult>;
  private readonly createWebRtcManager: (options: WebRtcReceiverManagerOptions) => WebRtcReceiverLike;
  private readonly audioMixer: AudioMixerLike;
  private readonly youtube: YouTubeControllerLike;
  private readonly ducking: QuickDuckingController;
  private readonly youtubePollIntervalMs: number;

  private signaling: HostSignalingLike | null = null;
  private webrtc: WebRtcReceiverLike | null = null;
  private ytPollTimer: ReturnType<typeof setInterval> | null = null;
  private readonly roomStore: RoomStore;
  private savedRoom: SavedRoom | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private linkSeq = 0;
  private sessionSeq = 0;
  private testSeq = 0;
  private hasOperatorSetYtVolume = false;
  private disposed = false;

  private readonly listeners = new Set<OperatorStateListener>();
  private state: OperatorState;

  constructor(deps: OperatorSessionDependencies = {}) {
    const settings = deps.initialSettings ?? loadOperatorSettings();
    const duckingEnabled = deps.initialDuckingEnabled ?? loadDuckingEnabled();
    const savedCompressor = deps.initialCompressorConfig ?? loadCompressorConfig();
    const initialCompressorSettings: CompressorSettings =
      savedCompressor.preset === 'custom'
        ? { ...COMPRESSOR_PRESETS.balanced, threshold: savedCompressor.thresholdDb }
        : { ...COMPRESSOR_PRESETS[savedCompressor.preset] };
    const initialAntiFeedback = normalizeAntiFeedbackDsp(
      deps.initialAntiFeedbackDsp,
      loadAntiFeedbackDsp(),
    );

    this.createSignalingClient =
      deps.createSignalingClient ?? ((options) => new HostSignalingClient(options));
    this.testSignalingFn = deps.testSignalingFn ?? ((url) => testSignalingConnection(url));
    this.createWebRtcManager =
      deps.createWebRtcManager ?? ((options) => new WebRtcReceiverManager(options));
    this.audioMixer =
      deps.audioMixer ??
      new AudioMixer({
        initialCompressorSettings,
        initialAntiFeedbackDsp: initialAntiFeedback,
        onStateChange: (audioContextState) => {
          this.updateState({
            audioContextState,
            audioLatencyMs: this.audioMixer.getOutputLatencyMs?.() ?? null,
          });
        },
      });
    this.youtube = deps.youtubeController ?? new YouTubeController();
    this.ducking =
      deps.duckingController ??
      new QuickDuckingController({
        initialEnabled: duckingEnabled,
        initialTargetVolume: 0.85,
      });
    this.youtubePollIntervalMs = deps.youtubePollIntervalMs ?? DEFAULT_YT_POLL_INTERVAL_MS;
    this.roomStore = deps.roomStore ?? localRoomStore;

    const resolvedCompressor =
      this.audioMixer.setCompressorSettings?.(initialCompressorSettings) ??
      this.audioMixer.getCompressorSettings?.() ??
      initialCompressorSettings;
    const resolvedAntiFeedback =
      this.audioMixer.setAntiFeedbackDsp?.(initialAntiFeedback) ??
      this.audioMixer.getAntiFeedbackDsp?.() ??
      initialAntiFeedback;

    this.state = {
      roomStatus: 'idle',
      statusDetail: 'Siap membuat Room KaroSync.',
      roomId: null,
      joinUrl: null,
      error: null,
      serverPingMs: null,
      connectionTest: {
        status: 'idle',
        pingMs: null,
        message: null,
      },
      audioContextState: this.audioMixer.getContextState(),
      audioLatencyMs: this.audioMixer.getOutputLatencyMs?.() ?? null,
      compressorPreset: savedCompressor.preset,
      compressor: resolvedCompressor,
      antiFeedback: resolvedAntiFeedback,
      settings,
      masterVocalVolume: 1,
      youtube: {
        connected: false,
        title: 'Buka tab YouTube untuk kontrol musik',
        targetVolume: this.ducking.getTargetVolume(),
        effectiveVolume: this.ducking.getEffectiveVolume(),
        muted: false,
        paused: true,
        duckingEnabled,
        isDucked: false,
      },
      peers: [],
    };

    // Ducking and feedback detection keep running while the panel is not painting
    this.audioMixer.setTickListener?.(() => {
      if (!this.disposed) {
        this.sampleMeters();
      }
    });
  }

  public getState(): OperatorState {
    return this.state;
  }

  public subscribe(listener: OperatorStateListener): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public startYouTubePolling(): void {
    this.stopYouTubePolling();
    void this.refreshYouTubeStatus();
    if (this.youtubePollIntervalMs > 0) {
      this.ytPollTimer = setInterval(() => {
        void this.refreshYouTubeStatus();
      }, this.youtubePollIntervalMs);
    }
  }

  public stopYouTubePolling(): void {
    if (this.ytPollTimer !== null) {
      clearInterval(this.ytPollTimer);
      this.ytPollTimer = null;
    }
  }

  public async testConnection(): Promise<ConnectionTestResult> {
    if (this.disposed) {
      return { ok: false, pingMs: null, error: 'Sesi sudah ditutup.' };
    }

    const url = this.state.settings.signalingUrl.trim();
    const currentTestSeq = ++this.testSeq;

    this.updateState({
      connectionTest: {
        status: 'testing',
        pingMs: null,
        message: `Menguji koneksi ke ${url}...`,
      },
    });

    const result = await this.testSignalingFn(url);
    if (this.disposed || currentTestSeq !== this.testSeq) {
      return result;
    }

    if (result.ok) {
      this.updateState({
        connectionTest: {
          status: 'ok',
          pingMs: result.pingMs,
          message:
            result.pingMs !== null
              ? `Terhubung ke Signaling Server • Ping ${result.pingMs} ms`
              : 'Terhubung ke Signaling Server.',
        },
      });
    } else {
      this.updateState({
        connectionTest: {
          status: 'error',
          pingMs: null,
          message: result.error ?? 'Gagal terhubung ke Signaling Server.',
        },
      });
    }

    return result;
  }

  /** Creates a brand new room, ending any room this panel still owns. */
  public startRoom(): void {
    if (this.disposed) {
      return;
    }

    if (!isValidWebSocketUrl(this.state.settings.signalingUrl)) {
      this.updateState({
        roomStatus: 'error',
        statusDetail: 'URL Signaling Server tidak valid.',
        error: 'URL Signaling Server harus diawali ws:// atau wss://.',
      });
      return;
    }

    this.endCurrentRoom();
    this.openRoom(null);
  }

  /** Reclaims the room that was live when the panel was last closed. */
  public restoreRoom(): void {
    if (this.disposed || this.state.roomStatus !== 'idle') {
      return;
    }
    const saved = this.roomStore.load();
    if (!saved || saved.signalingUrl !== this.state.settings.signalingUrl) {
      return;
    }
    this.openRoom(saved);
  }

  private openRoom(saved: SavedRoom | null): void {
    const currentSeq = ++this.sessionSeq;
    this.savedRoom = saved;
    this.reconnectAttempt = 0;

    void this.audioMixer.ensureRunning().then((audioContextState) => {
      if (!this.disposed) {
        this.updateState({ audioContextState });
      }
    });

    this.updateState({
      roomStatus: 'connecting',
      statusDetail: saved
        ? `Menyambung kembali ke Room ${saved.roomId}...`
        : `Menghubungi ${this.state.settings.signalingUrl}...`,
      roomId: null,
      joinUrl: null,
      error: null,
      serverPingMs: null,
      peers: [],
    });

    const webrtc = this.createWebRtcManager({
      callbacks: {
        sendSignal: (targetClientId, payload) => {
          if (currentSeq !== this.sessionSeq) {
            return;
          }
          this.signaling?.sendSignal(targetClientId, payload);
        },
        onStream: (clientId, stream) => {
          if (currentSeq !== this.sessionSeq) {
            return;
          }
          this.audioMixer.attachStream(clientId, stream);
          this.updateState({
            audioContextState: this.audioMixer.getContextState(),
          });
        },
        onConnectionStateChange: (clientId, connectionState) => {
          if (currentSeq !== this.sessionSeq) {
            return;
          }
          this.patchPeer(clientId, { connectionState });
        },
        onSelfMuteChange: (clientId, selfMuted) => {
          if (currentSeq !== this.sessionSeq) {
            return;
          }
          this.patchPeer(clientId, { selfMuted });
        },
        onRouteInfoChange: (clientId, routeInfo) => {
          if (currentSeq !== this.sessionSeq) {
            return;
          }
          this.patchPeer(clientId, { routeInfo });
        },
      },
    });
    this.webrtc = webrtc;
    this.openSignaling(currentSeq);
  }

  private openSignaling(currentSeq: number): void {
    const currentLink = ++this.linkSeq;
    const isStale = () => currentSeq !== this.sessionSeq || currentLink !== this.linkSeq;
    const resume = this.savedRoom
      ? { roomId: this.savedRoom.roomId, hostToken: this.savedRoom.hostToken }
      : undefined;

    const signaling = this.createSignalingClient({
      url: this.state.settings.signalingUrl,
      ...(resume ? { resume } : {}),
      callbacks: {
        onRoomCreated: (msg) => {
          if (isStale()) {
            return;
          }
          if (msg.hostToken) {
            this.savedRoom = {
              roomId: msg.roomId,
              hostToken: msg.hostToken,
              signalingUrl: this.state.settings.signalingUrl,
              peers: {},
            };
            this.roomStore.save(this.savedRoom);
          }
          this.enterLiveRoom(
            msg.roomId,
            'Room aktif — scan QR Code dari HP untuk mulai bernyanyi.',
          );
        },

        onRoomResumed: (msg) => {
          if (isStale()) {
            return;
          }
          this.reconnectAttempt = 0;
          const present = new Set(msg.clients.map((client) => client.clientId));
          for (const peer of this.state.peers) {
            if (!present.has(peer.clientId)) {
              this.removePeerLocally(peer.clientId);
            }
          }
          this.enterLiveRoom(msg.roomId, 'Room tersambung kembali.');
          for (const client of msg.clients) {
            this.addPeer(client.clientId, client.clientName);
          }
        },

        onClientJoined: (msg) => {
          if (isStale()) {
            return;
          }
          this.addPeer(msg.clientId, msg.clientName);
        },

        onClientLeft: (msg) => {
          if (isStale()) {
            return;
          }
          this.removePeerLocally(msg.clientId);
        },

        onSignal: (msg) => {
          if (isStale() || !this.webrtc) {
            return;
          }
          void this.webrtc.handleIncomingSignal(msg).catch(() => {
            // Non-fatal per-peer WebRTC signal error
          });
        },

        onError: (code, message) => {
          if (isStale()) {
            return;
          }
          if (this.savedRoom && (code === 'ROOM_NOT_FOUND' || code === 'FORBIDDEN')) {
            this.abandonRoom('Room sebelumnya sudah berakhir. Buat Session Room baru.');
            return;
          }
          if (this.savedRoom && (code === 'CONNECTION_ERROR' || code === 'TIMEOUT')) {
            this.scheduleReconnect(currentSeq, message);
            return;
          }
          if (this.state.roomStatus !== 'live') {
            this.teardownRoomResources();
            this.updateState({
              roomStatus: 'error',
              statusDetail: 'Gagal membuat room.',
              roomId: null,
              joinUrl: null,
              error: message,
              peers: [],
            });
          } else {
            this.updateState({ error: message });
          }
        },

        onClose: ({ code, expected }) => {
          if (isStale() || expected) {
            return;
          }
          if (code === WS_CLOSE_REPLACED) {
            // The other panel owns the saved room now, so leave it in storage
            this.sessionSeq += 1;
            this.savedRoom = null;
            this.teardownRoomResources();
            this.showRoomError('Room diambil alih oleh panel Operator lain.');
            return;
          }
          if (this.savedRoom) {
            this.scheduleReconnect(currentSeq, 'Signaling Server terputus.');
            return;
          }
          this.teardownRoomResources();
          this.showRoomError(
            'Signaling Server terputus. Klik Buat Room Ulang untuk menyambung kembali.',
          );
        },
      },
    });

    this.signaling = signaling;
    signaling.connect();
  }

  private enterLiveRoom(roomId: string, statusDetail: string): void {
    this.updateState({
      roomStatus: 'live',
      statusDetail,
      roomId,
      joinUrl: buildMicJoinUrl({
        clientBaseUrl: this.state.settings.clientBaseUrl,
        roomId,
        signalingUrl: this.state.settings.signalingUrl,
        includeWsInQr: this.state.settings.includeWsInQr,
      }),
      error: null,
    });
    this.startYouTubePolling();
  }

  /** Adds a mic, or renews its connection when the same mic negotiates again. */
  private addPeer(clientId: string, name: string): void {
    const existing = this.state.peers.find((p) => p.clientId === clientId);
    const prefs: SavedPeerPrefs = existing ??
      this.savedRoom?.peers[clientId] ?? { volume: 1, hostMuted: false };

    if (existing) {
      this.webrtc?.removePeer(clientId);
    }
    this.webrtc?.ensurePeer(clientId);
    this.audioMixer.setPeerVolume(clientId, prefs.volume);
    this.audioMixer.setPeerMuted(clientId, prefs.hostMuted);
    if (prefs.hostMuted) {
      this.webrtc?.setHostMute(clientId, true);
    }

    const nextPeer: PeerMicState = {
      clientId,
      name,
      connectionState: 'connecting',
      volume: prefs.volume,
      hostMuted: prefs.hostMuted,
      selfMuted: false,
      routeInfo: null,
    };
    this.updateState({
      peers: existing
        ? this.state.peers.map((p) => (p.clientId === clientId ? nextPeer : p))
        : [...this.state.peers, nextPeer],
    });
  }

  private scheduleReconnect(currentSeq: number, reason: string): void {
    // Invalidate the broken link; P2P audio that is still flowing stays untouched
    this.linkSeq += 1;
    this.signaling?.disconnect();
    this.signaling = null;

    if (this.reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) {
      this.sessionSeq += 1;
      this.savedRoom = null;
      this.teardownRoomResources();
      this.showRoomError(`${reason} Gagal menyambung kembali.`);
      return;
    }

    const delayMs = Math.min(MAX_RECONNECT_DELAY_MS, 1000 * 2 ** this.reconnectAttempt);
    this.reconnectAttempt += 1;
    const detail = `Menyambung kembali ke server (percobaan ${this.reconnectAttempt})...`;
    this.updateState({
      statusDetail: detail,
      error: `${reason} ${detail}`,
      serverPingMs: null,
    });

    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (currentSeq === this.sessionSeq && !this.disposed) {
        this.openSignaling(currentSeq);
      }
    }, delayMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private showRoomError(error: string): void {
    this.updateState({
      roomStatus: 'error',
      statusDetail: 'Koneksi ke Signaling Server terputus.',
      roomId: null,
      joinUrl: null,
      serverPingMs: null,
      error,
      peers: [],
    });
  }

  /** The server no longer has the saved room. */
  private abandonRoom(error: string): void {
    this.sessionSeq += 1;
    this.forgetRoom();
    this.teardownRoomResources();
    this.showRoomError(error);
  }

  private forgetRoom(): void {
    this.savedRoom = null;
    this.roomStore.clear();
  }

  private endCurrentRoom(): void {
    this.signaling?.closeRoom?.();
    this.forgetRoom();
    this.teardownRoomResources();
  }

  private persistPeers(): void {
    if (!this.savedRoom || this.state.peers.length === 0) {
      return;
    }
    // Departed mics keep their entry so a rejoin restores volume and mute
    for (const peer of this.state.peers) {
      this.savedRoom.peers[peer.clientId] = { volume: peer.volume, hostMuted: peer.hostMuted };
    }
    this.roomStore.save(this.savedRoom);
  }

  public stopRoom(): void {
    this.sessionSeq += 1;
    this.stopYouTubePolling();
    this.restoreDuckingIfActive();
    this.endCurrentRoom();
    this.hasOperatorSetYtVolume = false;
    this.updateState({
      roomStatus: 'idle',
      statusDetail: 'Siap membuat Session Room baru.',
      roomId: null,
      joinUrl: null,
      serverPingMs: null,
      error: null,
      peers: [],
    });
  }

  public updateSettings(next: OperatorSettings): { ok: boolean; error?: string } {
    const signalingUrl = next.signalingUrl.trim();
    const clientBaseUrl = next.clientBaseUrl.trim();

    if (!isValidWebSocketUrl(signalingUrl)) {
      return { ok: false, error: 'Signaling URL harus diawali ws:// atau wss://.' };
    }
    if (!isValidHttpUrl(clientBaseUrl)) {
      return { ok: false, error: 'Mic Client URL harus diawali http:// atau https://.' };
    }

    const prevSignalingUrl = this.state.settings.signalingUrl;
    const cleaned: OperatorSettings = {
      signalingUrl,
      clientBaseUrl,
      includeWsInQr: next.includeWsInQr,
    };

    saveOperatorSettings(cleaned);

    const joinUrl = this.state.roomId
      ? buildMicJoinUrl({
          clientBaseUrl: cleaned.clientBaseUrl,
          roomId: this.state.roomId,
          signalingUrl: cleaned.signalingUrl,
          includeWsInQr: cleaned.includeWsInQr,
        })
      : null;

    this.testSeq += 1;
    this.updateState({
      settings: cleaned,
      joinUrl,
      connectionTest: {
        status: 'idle',
        pingMs: null,
        message: null,
      },
    });

    if (
      prevSignalingUrl !== cleaned.signalingUrl &&
      (this.state.roomStatus === 'live' || this.state.roomStatus === 'connecting')
    ) {
      this.startRoom();
    }

    return { ok: true };
  }

  public async resumeAudio(): Promise<void> {
    const audioContextState = await this.audioMixer.ensureRunning();
    this.updateState({
      audioContextState,
      audioLatencyMs: this.audioMixer.getOutputLatencyMs?.() ?? null,
    });
  }

  public setCompressorPreset(preset: BuiltInCompressorPresetId): void {
    const presetSettings = { ...COMPRESSOR_PRESETS[preset] };
    const applied = this.audioMixer.setCompressorSettings?.(presetSettings) ?? presetSettings;
    saveCompressorConfig({
      preset,
      thresholdDb: applied.threshold,
    });
    this.updateState({
      compressorPreset: preset,
      compressor: applied,
    });
  }

  public setCompressorThreshold(thresholdDb: number): void {
    const clamped = Math.min(
      MAX_COMPRESSOR_THRESHOLD_DB,
      Math.max(
        MIN_COMPRESSOR_THRESHOLD_DB,
        Number.isFinite(thresholdDb) ? Math.round(thresholdDb) : COMPRESSOR_PRESETS.balanced.threshold,
      ),
    );
    const applied = this.audioMixer.setCompressorSettings?.({ threshold: clamped }) ?? {
      ...this.state.compressor,
      threshold: clamped,
    };
    saveCompressorConfig({
      preset: 'custom',
      thresholdDb: applied.threshold,
    });
    this.updateState({
      compressorPreset: 'custom',
      compressor: applied,
    });
  }

  public setHighPassEnabled(enabled: boolean): void {
    const applied =
      this.audioMixer.setAntiFeedbackDsp?.({ highPassEnabled: enabled }) ??
      normalizeAntiFeedbackDsp({ highPassEnabled: enabled }, this.state.antiFeedback);
    saveAntiFeedbackDsp(applied);
    this.updateState({ antiFeedback: applied });
  }

  public setNoiseGateEnabled(enabled: boolean): void {
    const applied =
      this.audioMixer.setAntiFeedbackDsp?.({ noiseGateEnabled: enabled }) ??
      normalizeAntiFeedbackDsp({ noiseGateEnabled: enabled }, this.state.antiFeedback);
    saveAntiFeedbackDsp(applied);
    this.updateState({ antiFeedback: applied });
  }

  public setFeedbackSuppressorEnabled(enabled: boolean): void {
    this.applyAntiFeedback({ feedbackSuppressorEnabled: enabled });
  }

  public setLowLatencyEnabled(enabled: boolean): void {
    this.applyAntiFeedback({ lowLatencyEnabled: enabled });
  }

  public resetFeedbackNotches(): void {
    this.audioMixer.resetFeedbackNotches?.();
  }

  private applyAntiFeedback(partial: Partial<AntiFeedbackDspSettings>): void {
    const applied =
      this.audioMixer.setAntiFeedbackDsp?.(partial) ??
      normalizeAntiFeedbackDsp(partial, this.state.antiFeedback);
    saveAntiFeedbackDsp(applied);
    this.updateState({ antiFeedback: applied });
  }

  public setNoiseGateThreshold(threshold: number): void {
    const applied =
      this.audioMixer.setAntiFeedbackDsp?.({ noiseGateThreshold: threshold }) ??
      normalizeAntiFeedbackDsp({ noiseGateThreshold: threshold }, this.state.antiFeedback);
    saveAntiFeedbackDsp(applied);
    this.updateState({ antiFeedback: applied });
  }

  public setMasterVocalVolume(volume: number): void {
    const clamped = Math.min(1.5, Math.max(0, Number.isFinite(volume) ? volume : 1));
    void this.audioMixer.ensureRunning().then((audioContextState) => {
      if (!this.disposed && audioContextState !== this.state.audioContextState) {
        this.updateState({ audioContextState });
      }
    });
    this.audioMixer.setMasterVolume(clamped);
    this.updateState({ masterVocalVolume: clamped });
  }

  public setPeerVolume(clientId: string, volume: number): void {
    const clamped = Math.min(1.5, Math.max(0, Number.isFinite(volume) ? volume : 1));
    void this.audioMixer.ensureRunning().then((audioContextState) => {
      if (!this.disposed && audioContextState !== this.state.audioContextState) {
        this.updateState({ audioContextState });
      }
    });
    this.audioMixer.setPeerVolume(clientId, clamped);
    this.patchPeer(clientId, { volume: clamped });
  }

  public togglePeerHostMute(clientId: string): void {
    const peer = this.state.peers.find((p) => p.clientId === clientId);
    if (!peer) {
      return;
    }
    const nextMuted = !peer.hostMuted;
    this.audioMixer.setPeerMuted(clientId, nextMuted);
    this.webrtc?.setHostMute(clientId, nextMuted);
    this.patchPeer(clientId, { hostMuted: nextMuted });
  }

  public muteAllPeers(): void {
    if (this.state.peers.length === 0) {
      return;
    }
    const nextPeers = this.state.peers.map((peer) => {
      if (!peer.hostMuted) {
        this.audioMixer.setPeerMuted(peer.clientId, true);
        this.webrtc?.setHostMute(peer.clientId, true);
      }
      return peer.hostMuted ? peer : { ...peer, hostMuted: true };
    });
    this.updateState({ peers: nextPeers });
  }

  public soloPeer(clientId: string): void {
    const exists = this.state.peers.some((p) => p.clientId === clientId);
    if (!exists) {
      return;
    }
    const nextPeers = this.state.peers.map((peer) => {
      const shouldMute = peer.clientId !== clientId;
      if (peer.hostMuted !== shouldMute) {
        this.audioMixer.setPeerMuted(peer.clientId, shouldMute);
        this.webrtc?.setHostMute(peer.clientId, shouldMute);
        return { ...peer, hostMuted: shouldMute };
      }
      return peer;
    });
    this.updateState({ peers: nextPeers });
  }

  public kickPeer(clientId: string): void {
    this.signaling?.kickClient(clientId, 'Dikeluarkan oleh Operator');
    this.removePeerLocally(clientId);
  }

  public async refreshYouTubeStatus(): Promise<void> {
    const status = await this.youtube.getStatus();
    if (this.disposed) {
      return;
    }

    if (!status || !status.found) {
      if (this.state.youtube.connected) {
        this.updateState({
          youtube: {
            ...this.state.youtube,
            connected: false,
            title: 'Buka tab YouTube untuk kontrol musik',
            paused: true,
          },
        });
      }
      return;
    }

    let targetVolume = this.state.youtube.targetVolume;
    let effectiveVolume = this.state.youtube.effectiveVolume;

    if (!this.hasOperatorSetYtVolume && !this.ducking.getIsDucked()) {
      this.ducking.setTargetVolume(status.volume);
      targetVolume = status.volume;
      effectiveVolume = status.volume;
    }

    this.updateState({
      youtube: {
        ...this.state.youtube,
        connected: true,
        title: status.title || 'YouTube',
        targetVolume,
        effectiveVolume,
        muted: status.muted,
        paused: status.paused,
      },
    });
  }

  public async setYouTubeVolume(volume: number): Promise<void> {
    const clamped = Math.min(1, Math.max(0, Number.isFinite(volume) ? volume : 1));
    this.hasOperatorSetYtVolume = true;
    const duckResult = this.ducking.setTargetVolume(clamped);

    this.updateState({
      youtube: {
        ...this.state.youtube,
        targetVolume: clamped,
        effectiveVolume: duckResult.effectiveVolume,
        muted: duckResult.effectiveVolume === 0,
        isDucked: duckResult.isDucked,
      },
    });

    const response = await this.youtube.setVolume(duckResult.effectiveVolume);
    if (this.disposed || !response) {
      return;
    }

    this.updateState({
      youtube: {
        ...this.state.youtube,
        connected: response.found,
        title: response.title || this.state.youtube.title,
        muted: response.muted,
        paused: response.paused,
      },
    });
  }

  public setDuckingEnabled(enabled: boolean): void {
    saveDuckingEnabled(enabled);
    const result = this.ducking.setEnabled(enabled);

    this.updateState({
      youtube: {
        ...this.state.youtube,
        duckingEnabled: enabled,
        isDucked: result.isDucked,
        effectiveVolume: result.effectiveVolume,
      },
    });

    if (result.changed && this.state.youtube.connected) {
      void this.youtube.setVolume(result.effectiveVolume);
    }
  }

  public sampleMeters(nowMs = Date.now()): MixerSampleSnapshot {
    const snapshot = this.audioMixer.sampleLevels(nowMs);

    const nextLatencyMs = this.audioMixer.getOutputLatencyMs?.() ?? null;
    if (nextLatencyMs !== this.state.audioLatencyMs) {
      this.updateState({ audioLatencyMs: nextLatencyMs });
    }

    const duckResult = this.ducking.processSpeechLevel(snapshot.maxActiveRms, nowMs);
    if (duckResult.changed) {
      this.updateState({
        youtube: {
          ...this.state.youtube,
          isDucked: duckResult.isDucked,
          effectiveVolume: duckResult.effectiveVolume,
        },
      });
      if (this.state.youtube.connected) {
        void this.youtube.setVolume(duckResult.effectiveVolume);
      }
    }

    return snapshot;
  }

  public async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.sessionSeq += 1;
    this.stopYouTubePolling();
    this.restoreDuckingIfActive();
    this.teardownRoomResources();
    await this.audioMixer.dispose();
  }

  private removePeerLocally(clientId: string): void {
    this.webrtc?.removePeer(clientId);
    this.audioMixer.removePeer(clientId);
    const filtered = this.state.peers.filter((p) => p.clientId !== clientId);
    if (filtered.length !== this.state.peers.length) {
      this.updateState({ peers: filtered });
    }
    if (filtered.length === 0) {
      this.restoreDuckingIfActive();
    }
  }

  private patchPeer(clientId: string, patch: Partial<PeerMicState>): void {
    let changed = false;
    const nextPeers = this.state.peers.map((peer) => {
      if (peer.clientId !== clientId) {
        return peer;
      }
      changed = true;
      return { ...peer, ...patch };
    });
    if (changed) {
      this.updateState({ peers: nextPeers });
    }
  }

  private restoreDuckingIfActive(): void {
    const result = this.ducking.reset();
    if (result.changed) {
      this.updateState({
        youtube: {
          ...this.state.youtube,
          isDucked: false,
          effectiveVolume: result.effectiveVolume,
        },
      });
      if (this.state.youtube.connected) {
        void this.youtube.setVolume(result.effectiveVolume);
      }
    }
  }

  private teardownRoomResources(): void {
    this.stopYouTubePolling();
    this.clearReconnectTimer();
    this.linkSeq += 1;

    if (this.webrtc) {
      this.webrtc.closeAll();
      this.webrtc = null;
    }

    if (this.signaling) {
      this.signaling.disconnect();
      this.signaling = null;
    }

    for (const peer of this.state.peers) {
      this.audioMixer.removePeer(peer.clientId);
    }
  }

  private updateState(partial: Partial<OperatorState>): void {
    this.state = { ...this.state, ...partial };
    if (partial.peers) {
      this.persistPeers();
    }
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }
}
