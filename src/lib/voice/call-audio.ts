export const PRIVATE_VOLUME = .28;

type AudioSessionType = 'auto' | 'playback' | 'transient' | 'transient-solo' | 'ambient' | 'play-and-record';
type AudioSession = { type: AudioSessionType };
type OutputContext = AudioContext & { sinkId?: string | object; setSinkId?: (id: string) => Promise<void> };

export function createCallAudioOutput(context: OutputContext, browser: Navigator) {
  const gain = context.createGain();
  gain.connect(context.destination);
  const session = (browser as Navigator & { audioSession?: AudioSession }).audioSession;
  const previous = session?.type;
  let closed = false;
  let version = 0;
  let selectedSink = '';
  let sinkChanges = Promise.resolve();
  const setCategory = (type: AudioSessionType) => {
    try { if (session && session.type !== type) session.type = type; }
    catch { /* Not all browsers support changing the category. */ }
  };
  return {
    gain,
    setMicCategory(muted: boolean) { setCategory(muted ? 'playback' : 'play-and-record'); },
    async setPrivateOutput(quiet: boolean) {
      const request = ++version;
      const { currentTime } = context;
      gain.gain.cancelScheduledValues(currentTime);
      gain.gain.setTargetAtTime(quiet ? PRIVATE_VOLUME : 1, currentTime, .02);
      // Only the context's sink affects a MediaElementAudioSourceNode or a native PCM source.
      const setSinkId = context.setSinkId?.bind(context);
      if (!setSinkId) return;
      try {
        let sink = '';
        if (quiet) {
          const devices = await browser.mediaDevices.enumerateDevices();
          // Do not pick an arbitrary non-default output: it may be another speaker.
          sink = devices.find(device => device.kind === 'audiooutput' && device.deviceId &&
            !['default', 'communications'].includes(device.deviceId) &&
            /headphones?|headset|earphones?|earpiece|earbuds?|airpods|سماعة الرأس|سماعات الأذن/i.test(device.label))?.deviceId ?? '';
        }
        // Restore the default only after a pending headset change settles.
        sinkChanges = sinkChanges.then(async () => {
          const actual = typeof context.sinkId === 'string' ? context.sinkId : selectedSink;
          if (closed || request !== version || sink === actual) return;
          await setSinkId(sink);
          selectedSink = sink;
        }).catch(() => {});
        await sinkChanges;
      } catch { /* An unavailable device or permissions API must not disable the quiet gain. */ }
    },
    dispose() {
      closed = true;
      gain.disconnect();
      if (previous) setCategory(previous);
    },
  };
}
