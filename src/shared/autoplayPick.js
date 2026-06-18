const { QueueRepeatMode } = require('discord-player');
const { AUTOPLAY_BUDGET_MAX } = require('./loopModes');
const ar = require('./musicMessagesAr');

/**
 * Per-queue Set<string> of URLs that have errored during createStream — these
 * are excluded from autoplay picks so a stream-extraction failure can't cause
 * the picker to suggest the same broken track on a loop. Cleared automatically
 * when the queue is destroyed (discord-player drops queue.metadata then).
 */
function getFailedUrlSet(queue) {
  if (!queue.metadata) queue.metadata = {};
  if (!(queue.metadata.failedAutoplayUrls instanceof Set)) {
    queue.metadata.failedAutoplayUrls = new Set();
  }
  return queue.metadata.failedAutoplayUrls;
}

/**
 * Pick the next autoplay track. Must be deterministic: use the first candidate
 * after getRelatedTracks() has already ranked/filtered — never random, or
 * unrelated compilations (e.g. Pinkfong) get picked often.
 *
 * Filters out both queue history AND tracks that errored on stream extraction,
 * so a broken video can't be picked twice in a row.
 */
function pickAutoplayNextTrack(queue, tracks) {
  if (!tracks?.length) return null;
  const failed = getFailedUrlSet(queue);
  const history = queue.history?.tracks ?? [];
  const isPlayable = (tr) =>
    !failed.has(tr.url) && !history.find((t) => t.url === tr.url);
  const candidates = tracks.filter(isPlayable);
  // If every candidate is filtered (every related track has been tried), give
  // up cleanly instead of looping on a known-broken track. discord-player will
  // emit queue-end; user can replay.
  return candidates[0] ?? null;
}

function registerWillAutoPlay(player) {
  player.events.on('willAutoPlay', (queue, tracks, resolver) => {
    if (queue.repeatMode !== QueueRepeatMode.AUTOPLAY) {
      resolver(pickAutoplayNextTrack(queue, tracks));
      return;
    }
    if (!queue.metadata) queue.metadata = {};
    let remaining = queue.metadata.autoplayBudgetRemaining;
    if (remaining == null) remaining = AUTOPLAY_BUDGET_MAX;
    if (remaining <= 0) {
      queue.setRepeatMode(QueueRepeatMode.OFF);
      delete queue.metadata.autoplayBudgetRemaining;
      const ch = queue.metadata.channel;
      if (ch) {
        ch.send(ar.autoplayCapReached()).catch(() => {});
      }
      resolver(null);
      return;
    }
    queue.metadata.autoplayBudgetRemaining = remaining - 1;
    resolver(pickAutoplayNextTrack(queue, tracks));
  });

  // Mark stream-extraction failures so subsequent picks skip them.
  // discord-player emits 'playerError' (track-level) with the failing track.
  player.events.on('playerError', (queue, _error, track) => {
    if (track?.url) getFailedUrlSet(queue).add(track.url);
  });
}

module.exports = { pickAutoplayNextTrack, registerWillAutoPlay };
