/**
 * discord-player `nodes.create()` returns an existing guild queue without merging new options.
 * Fleet `joinChannel()` creates a queue with `{ channel: null }`, then `play()` passes real metadata
 * which is ignored — `playerStart` bails with no text channel. Merge before `player.play()`.
 */
function mergeQueueMetadata(player, guildResolvable, meta) {
  if (!meta || typeof meta !== 'object') return;
  const q = player.nodes.get(guildResolvable);
  if (!q) return;
  const prev =
    q.metadata && typeof q.metadata === 'object' && !Array.isArray(q.metadata)
      ? { ...q.metadata }
      : {};
  q.setMetadata({ ...prev, ...meta });
}

module.exports = { mergeQueueMetadata };
