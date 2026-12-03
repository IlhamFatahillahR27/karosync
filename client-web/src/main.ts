import './style.css';
import {
  getEnvSignalingUrl,
  loadSavedAudioMode,
  loadSavedSingerName,
  parseLaunchParams,
  resolveSignalingUrl,
} from './config';
import { MicSession } from './mic-session';
import { KaroSyncMicUI } from './ui';

const appRoot = document.querySelector<HTMLDivElement>('#app');

if (appRoot) {
  const launch = parseLaunchParams(window.location.search);
  const envWs = getEnvSignalingUrl();
  const savedName = loadSavedSingerName();
  const savedAudioMode = loadSavedAudioMode();

  const defaultSignalingUrl = resolveSignalingUrl({
    queryWs: launch.querySignalingUrl,
    envWs,
    location: window.location,
  });

  const session = new MicSession({
    roomId: launch.roomId,
    clientName: savedName,
    signalingUrl: defaultSignalingUrl,
    audioMode: savedAudioMode,
  });

  const ui = new KaroSyncMicUI({
    root: appRoot,
    session,
    initialRoomFromQuery: launch.fromQuery,
    defaultSignalingUrl,
  });

  const cleanup = () => {
    session.disconnect('Halaman ditutup.');
    ui.destroy();
  };

  window.addEventListener('online', () => session.retryNow());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      session.retryNow();
    }
  });

  window.addEventListener('pagehide', cleanup);
  window.addEventListener('beforeunload', cleanup);
}
