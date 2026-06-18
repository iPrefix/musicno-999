// Shared audio quality config for the music bots.
//
// discord-player runs a chain of PCM DSP stages after FFmpeg (volume →
// equalizer → biquad → compressor → reverb → resampler) before the Opus
// encoder. We only ever use volume, so every other stage is dead weight that
// can only color the signal or add subtle noise ("electric"/buzzy artifacts).
// Disabling the unused stages keeps the path bit-clean: FFmpeg PCM → volume →
// Opus, nothing else touching the samples.
//
// We intentionally KEEP:
//   - volume    → needed for the `v` / `volume` command
//   - resampler → harmless (source is already 48k) but left on as a safety net
//                 for the rare track FFmpeg emits at a different rate
const CLEAN_AUDIO_NODE_OPTIONS = {
  disableEqualizer: true,
  disableBiquad: true,
  disableCompressor: true,
  disableReverb: true,
};

// Music queue options. Every source goes through FFmpeg (separate process) then
// one Opus encode — NOT passthrough. Keep volume + resampler ON so native SABR
// streams and our WAV path both reach Discord at 48 kHz. Only disable the DSP
// stages we never use (eq/compressor/reverb/filters). Property names must match
// discord-player's GuildNodeCreateOptions exactly (disableFilterer, not
// disableFilters).
//
// pauseOnEmpty:false → keep playing even when nobody is in the channel.
// discord-player defaults this to TRUE (auto-pause when the channel empties,
// auto-resume on rejoin); we turn it off so leaving does not pause the song.
const MUSIC_NODE_OPTIONS = {
  ...CLEAN_AUDIO_NODE_OPTIONS,
  disableFilterer: true,
  disableSeeker: true,
  pauseOnEmpty: false,
  connectionTimeout: 60_000,
  // When YouTube createStream fails, discord-player searches "title author" via
  // other extractors and can fire playerStart with a silent/wrong stream.
  disableFallbackStream: true,
};

// Datacenter / VPS hosts (Cybrancee, Bot-Hosting.net, etc.): set USE_NATIVE_STREAM=1
// so YouTube uses PoToken/SABR — the only path that works on blocked hosting IPs.
// Leave unset on a home/residential connection to use our resilient FFmpeg path.
function isNativeYoutubeStream() {
  return process.env.USE_NATIVE_STREAM === '1' || process.env.USE_NATIVE_STREAM === 'true';
}

const PLAY_VOLUME = 100;

// Merge the clean-audio flags into a set of node options without clobbering
// caller-provided values (metadata, volume, leave-on-* etc.).
function withCleanAudio(nodeOptions = {}) {
  return { ...CLEAN_AUDIO_NODE_OPTIONS, ...nodeOptions };
}

// Music-bot variant: clean DSP (eq/compressor/reverb/filters off), volume +
// resampler left on for the FFmpeg encode path.
function withMusicAudio(nodeOptions = {}) {
  return { ...MUSIC_NODE_OPTIONS, ...nodeOptions };
}

module.exports = {
  CLEAN_AUDIO_NODE_OPTIONS,
  MUSIC_NODE_OPTIONS,
  withCleanAudio,
  withMusicAudio,
  isNativeYoutubeStream,
  PLAY_VOLUME,
};
