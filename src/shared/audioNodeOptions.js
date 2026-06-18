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

// Music queue options. Audio itself is produced by our resilient FFmpeg (see
// youtubeOpusStream) and encoded once to 128 kbps Opus, so we keep the extra PCM
// DSP stages off to avoid coloring the signal. Property names must match
// discord-player's GuildNodeCreateOptions exactly (disableFilterer, not
// disableFilters).
//
// pauseOnEmpty:false → keep playing even when nobody is in the channel.
// discord-player defaults this to TRUE (auto-pause when the channel empties,
// auto-resume on rejoin); we turn it off so leaving does not pause the song.
const MUSIC_NODE_OPTIONS = {
  ...CLEAN_AUDIO_NODE_OPTIONS,
  disableVolume: true,
  disableFilterer: true,
  disableResampler: true,
  disableSeeker: true,
  pauseOnEmpty: false,
  connectionTimeout: 60_000,
};

// Streaming mode. Native SABR (Opus) is now the DEFAULT everywhere, because:
//   1. It's the only path YouTube serves to datacenter hosts, and
//   2. it yields a demuxable Opus stream, which is required for passthrough.
// Set USE_LEGACY_STREAM=1 to fall back to the old custom FFmpeg resolver (forces
// a transcode, lower quality) only if native streaming ever misbehaves.
const USE_NATIVE_STREAM = process.env.USE_LEGACY_STREAM !== '1';

// With passthrough the volume stage is disabled, so this is only used by the
// legacy/transcode path as a safety value.
const PLAY_VOLUME = 100;

// Merge the clean-audio flags into a set of node options without clobbering
// caller-provided values (metadata, volume, leave-on-* etc.).
function withCleanAudio(nodeOptions = {}) {
  return { ...CLEAN_AUDIO_NODE_OPTIONS, ...nodeOptions };
}

// Music-bot variant: clean DSP + full passthrough (volume/filters/resampler
// off). Use for every music queue so the source Opus is forwarded untouched.
function withMusicAudio(nodeOptions = {}) {
  return { ...MUSIC_NODE_OPTIONS, ...nodeOptions };
}

module.exports = {
  CLEAN_AUDIO_NODE_OPTIONS,
  MUSIC_NODE_OPTIONS,
  withCleanAudio,
  withMusicAudio,
  USE_NATIVE_STREAM,
  PLAY_VOLUME,
};
