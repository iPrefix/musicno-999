const {
  entersState,
  VoiceConnectionStatus,
  getVoiceConnection,
} = require('@discordjs/voice');

/**
 * Wait until a bot's voice connection is Ready before starting playback.
 * discord-player's queue.connect() joins the channel but does NOT wait for
 * the UDP handshake — playing too early causes AbortError timeouts.
 */
async function waitForVoiceReady(guildId, botUserId, timeoutMs = 45_000) {
  const conn = getVoiceConnection(guildId, botUserId);
  if (!conn) return false;
  if (conn.state.status === VoiceConnectionStatus.Ready) return true;
  try {
    await entersState(conn, VoiceConnectionStatus.Ready, timeoutMs);
    return true;
  } catch (err) {
    console.warn(
      `[voice] Not ready within ${timeoutMs / 1000}s (status=${conn.state.status}):`,
      err.message,
    );
    return false;
  }
}

module.exports = { waitForVoiceReady };
