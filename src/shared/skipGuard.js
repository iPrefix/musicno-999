const { QueueRepeatMode } = require('discord-player');

/**
 * True if skipping the current track will start another track (queued, repeat, or autoplay).
 */
function hasSkipDestination(queue) {
  if (!queue) return false;
  if (queue.tracks.size > 0) return true;
  switch (queue.repeatMode) {
    case QueueRepeatMode.TRACK:
    case QueueRepeatMode.QUEUE:
    case QueueRepeatMode.AUTOPLAY:
      return true;
    default:
      return false;
  }
}

module.exports = { hasSkipDestination };
