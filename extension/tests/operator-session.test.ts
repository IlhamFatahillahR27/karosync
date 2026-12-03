import { describe, expect, it, vi } from 'vitest';
import type { SavedRoom } from '../src/config';
import type { HostSignalingOptions } from '../src/host-signaling';
import {
  OperatorSession,
  type AudioMixerLike,
  type HostSignalingLike,
  type WebRtcReceiverLike,
  type YouTubeControllerLike,
} from '../src/operator-session';
import type { WebRtcReceiverManagerOptions } from '../src/webrtc-receiver';

describe('OperatorSession', () => {
  it('orchestrates room creation, peer mute/kick, and YouTube volume with Quick Ducking', async () => {
    let signalingOpts: HostSignalingOptions | null = null;
    let webrtcOpts: WebRtcReceiverManagerOptions | null = null;

    const fakeSignaling: HostSignalingLike = {
      connect: vi.fn(),
      sendSignal: vi.fn(() => true),
      kickClient: vi.fn(() => true),
      disconnect: vi.fn(),
    };

    const fakeWebRtc: WebRtcReceiverLike = {
      ensurePeer: vi.fn(),
      handleIncomingSignal: vi.fn(async () => undefined),
      setHostMute: vi.fn(),
      removePeer: vi.fn(),
      closeAll: vi.fn(),
    };

    let currentRms = 0;
    let currentCompressor = {
      threshold: -18,
      knee: 12,
      ratio: 8,
      attack: 0.003,
      release: 0.15,
    };
    const fakeMixer: AudioMixerLike = {
      getContextState: () => 'running',
      ensureRunning: vi.fn(async () => 'running' as AudioContextState),
      attachStream: vi.fn(),
      setPeerVolume: vi.fn(),
      setPeerMuted: vi.fn(),
      setMasterVolume: vi.fn(),
      getCompressorSettings: () => ({ ...currentCompressor }),
      setCompressorSettings: vi.fn((partial) => {
        currentCompressor = { ...currentCompressor, ...partial };
        return { ...currentCompressor };
      }),
      getOutputLatencyMs: () => 18,
      sampleLevels: () => ({
        levels: new Map([
          ['c1', { rms: currentRms, peak: currentRms, normalized: currentRms, gateOpen: true }],
        ]),
        maxActiveRms: currentRms,
        compressorReductionDb: 0,
      }),
      removePeer: vi.fn(),
      dispose: vi.fn(async () => undefined),
    };

    const fakeYouTube: YouTubeControllerLike = {
      getStatus: vi.fn(async () => ({
        found: true,
        volume: 0.8,
        muted: false,
        paused: false,
        title: 'Bohemian Rhapsody Karaoke',
        url: 'https://www.youtube.com/watch?v=123',
      })),
      setVolume: vi.fn(async (volume: number) => ({
        ok: true,
        found: true,
        volume,
        muted: volume === 0,
        paused: false,
        title: 'Bohemian Rhapsody Karaoke',
        url: 'https://www.youtube.com/watch?v=123',
      })),
    };

    const session = new OperatorSession({
      initialSettings: {
        signalingUrl: 'ws://localhost:8080',
        clientBaseUrl: 'https://mic.karosync.app',
        includeWsInQr: true,
      },
      initialDuckingEnabled: true,
      youtubePollIntervalMs: 0,
      createSignalingClient: (opts) => {
        signalingOpts = opts;
        return fakeSignaling;
      },
      testSignalingFn: vi.fn(async () => ({ ok: true, pingMs: 14, error: null })),
      createWebRtcManager: (opts) => {
        webrtcOpts = opts;
        return fakeWebRtc;
      },
      audioMixer: fakeMixer,
      youtubeController: fakeYouTube,
    });

    expect(session.getState().roomStatus).toBe('idle');
    expect(session.getState().roomId).toBeNull();
    expect(session.getState().compressorPreset).toBe('balanced');
    expect(session.getState().compressor.threshold).toBe(-18);
    expect(session.getState().audioLatencyMs).toBe(18);

    // Pre-room connection test updates state with measured ping
    const testResult = await session.testConnection();
    expect(testResult.ok).toBe(true);
    expect(session.getState().connectionTest.status).toBe('ok');
    expect(session.getState().connectionTest.pingMs).toBe(14);
    expect(session.getState().connectionTest.message).toContain('14 ms');

    // Tune vocal limiter preset & custom threshold
    session.setCompressorPreset('tv_safe');
    expect(session.getState().compressorPreset).toBe('tv_safe');
    expect(session.getState().compressor.threshold).toBe(-22);
    expect(session.getState().compressor.ratio).toBe(12);

    session.setCompressorThreshold(-26);
    expect(session.getState().compressorPreset).toBe('custom');
    expect(session.getState().compressor.threshold).toBe(-26);

    session.startRoom();
    signalingOpts!.callbacks.onRoomCreated({ type: 'ROOM_CREATED', roomId: 'K7M2PX' });
    await Promise.resolve();
    expect(session.getState().roomStatus).toBe('live');
    expect(session.getState().joinUrl).toContain('room=K7M2PX');
    expect(session.getState().youtube.connected).toBe(true);
    expect(session.getState().youtube.targetVolume).toBe(0.8);

    // Client joins and connects stream
    signalingOpts!.callbacks.onClientJoined({
      type: 'CLIENT_JOINED',
      roomId: 'K7M2PX',
      clientId: 'c1',
      clientName: 'Siti',
    });
    expect(session.getState().peers).toHaveLength(1);
    expect(fakeWebRtc.ensurePeer).toHaveBeenCalledWith('c1');

    const stream = { id: 's1' } as unknown as MediaStream;
    webrtcOpts!.callbacks.onStream('c1', stream);
    expect(fakeMixer.attachStream).toHaveBeenCalledWith('c1', stream);

    // Speech triggers Quick Ducking -> drops YouTube volume to 0.3
    currentRms = 0.15;
    session.sampleMeters(1000);
    expect(session.getState().youtube.isDucked).toBe(true);
    expect(fakeYouTube.setVolume).toHaveBeenCalledWith(0.3);

    // Host mute -> mutes mixer + notifies client via DataChannel
    session.togglePeerHostMute('c1');
    expect(fakeMixer.setPeerMuted).toHaveBeenCalledWith('c1', true);
    expect(fakeWebRtc.setHostMute).toHaveBeenCalledWith('c1', true);
    expect(session.getState().peers[0]!.hostMuted).toBe(true);

    // Add second peer -> test Solo & Mute All
    signalingOpts!.callbacks.onClientJoined({
      type: 'CLIENT_JOINED',
      roomId: 'K7M2PX',
      clientId: 'c2',
      clientName: 'Budi',
    });
    session.soloPeer('c1');
    expect(session.getState().peers.find((p) => p.clientId === 'c1')!.hostMuted).toBe(false);
    expect(session.getState().peers.find((p) => p.clientId === 'c2')!.hostMuted).toBe(true);

    session.muteAllPeers();
    expect(session.getState().peers.every((p) => p.hostMuted)).toBe(true);

    // Anti-Feedback DSP toggles update state cleanly
    session.setHighPassEnabled(false);
    session.setNoiseGateThreshold(0.06);
    expect(session.getState().antiFeedback.highPassEnabled).toBe(false);
    expect(session.getState().antiFeedback.noiseGateThreshold).toBeCloseTo(0.06, 4);

    // Remove second peer before kick check
    session.kickPeer('c2');

    // Kick peer -> sends KICK_CLIENT and cleans up peer & restores ducking
    session.kickPeer('c1');
    expect(fakeSignaling.kickClient).toHaveBeenCalledWith('c1', expect.any(String));
    expect(fakeWebRtc.removePeer).toHaveBeenCalledWith('c1');
    expect(fakeMixer.removePeer).toHaveBeenCalledWith('c1');
    expect(session.getState().peers).toHaveLength(0);
    expect(session.getState().youtube.isDucked).toBe(false);

    // Exit room -> disconnects signaling, clears roomId, returns to idle lobby
    session.stopRoom();
    expect(fakeSignaling.disconnect).toHaveBeenCalledTimes(1);
    expect(fakeWebRtc.closeAll).toHaveBeenCalledTimes(1);
    expect(session.getState().roomStatus).toBe('idle');
    expect(session.getState().roomId).toBeNull();
    expect(session.getState().joinUrl).toBeNull();

    await session.dispose();
    expect(fakeMixer.dispose).toHaveBeenCalledTimes(1);
  });

  it('restores the saved room after the panel reopens and keeps mic settings', async () => {
    let saved: SavedRoom | null = {
      roomId: 'K7M2PX',
      hostToken: 'secret',
      signalingUrl: 'ws://localhost:8080',
      peers: { c1: { volume: 0.5, hostMuted: true } },
    };
    let options: HostSignalingOptions | null = null;
    const closeRoom = vi.fn(() => true);
    const webrtc: WebRtcReceiverLike = {
      ensurePeer: vi.fn(),
      handleIncomingSignal: vi.fn(async () => undefined),
      setHostMute: vi.fn(),
      removePeer: vi.fn(),
      closeAll: vi.fn(),
    };
    const session = new OperatorSession({
      initialSettings: {
        signalingUrl: 'ws://localhost:8080',
        clientBaseUrl: 'https://mic.karosync.app',
        includeWsInQr: true,
      },
      youtubePollIntervalMs: 0,
      roomStore: {
        load: () => saved,
        save: (room) => {
          saved = room;
        },
        clear: () => {
          saved = null;
        },
      },
      createSignalingClient: (opts) => {
        options = opts;
        return {
          connect: vi.fn(),
          sendSignal: vi.fn(() => true),
          kickClient: vi.fn(() => true),
          closeRoom,
          disconnect: vi.fn(),
        };
      },
      createWebRtcManager: () => webrtc,
      youtubeController: {
        getStatus: vi.fn(async () => null),
        setVolume: vi.fn(async () => null),
      },
      audioMixer: {
        getContextState: () => 'running',
        ensureRunning: async () => 'running',
        attachStream: vi.fn(),
        setPeerVolume: vi.fn(),
        setPeerMuted: vi.fn(),
        setMasterVolume: vi.fn(),
        sampleLevels: () => ({ levels: new Map(), maxActiveRms: 0, compressorReductionDb: 0 }),
        removePeer: vi.fn(),
        dispose: async () => undefined,
      },
    });

    session.restoreRoom();
    expect(options!.resume).toEqual({ roomId: 'K7M2PX', hostToken: 'secret' });
    options!.callbacks.onRoomResumed!({
      type: 'ROOM_RESUMED',
      roomId: 'K7M2PX',
      clients: [{ clientId: 'c1', clientName: 'Siti' }],
    });
    expect(session.getState().roomStatus).toBe('live');
    expect(session.getState().peers[0]).toMatchObject({ volume: 0.5, hostMuted: true });
    expect(webrtc.setHostMute).toHaveBeenCalledWith('c1', true);

    // Closing the panel keeps the room resumable
    await session.dispose();
    expect(closeRoom).not.toHaveBeenCalled();
    expect(saved).not.toBeNull();
  });

  it('forgets a saved room the server no longer has', () => {
    const clear = vi.fn();
    let options: HostSignalingOptions | null = null;
    const session = new OperatorSession({
      initialSettings: {
        signalingUrl: 'ws://localhost:8080',
        clientBaseUrl: 'https://mic.karosync.app',
        includeWsInQr: true,
      },
      youtubePollIntervalMs: 0,
      roomStore: {
        load: () => ({
          roomId: 'GONE22',
          hostToken: 'secret',
          signalingUrl: 'ws://localhost:8080',
          peers: {},
        }),
        save: vi.fn(),
        clear,
      },
      audioMixer: {
        getContextState: () => 'running',
        ensureRunning: async () => 'running',
        attachStream: vi.fn(),
        setPeerVolume: vi.fn(),
        setPeerMuted: vi.fn(),
        setMasterVolume: vi.fn(),
        sampleLevels: () => ({ levels: new Map(), maxActiveRms: 0, compressorReductionDb: 0 }),
        removePeer: vi.fn(),
        dispose: async () => undefined,
      },
      createSignalingClient: (opts) => {
        options = opts;
        return {
          connect: vi.fn(),
          sendSignal: vi.fn(() => true),
          kickClient: vi.fn(() => true),
          disconnect: vi.fn(),
        };
      },
    });

    session.restoreRoom();
    options!.callbacks.onError('ROOM_NOT_FOUND', 'Room not found.');
    expect(clear).toHaveBeenCalled();
    expect(session.getState().roomStatus).toBe('error');
    expect(session.getState().roomId).toBeNull();
  });
});

