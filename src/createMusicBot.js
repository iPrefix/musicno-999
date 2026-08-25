const { Client, GatewayIntentBits } = require('discord.js');
const { Player } = require('discord-player');
const { YoutubeExtractor } = require('discord-player-youtubei');
const { SoundCloudExtractor } = require('@discord-player/extractor');
const musicHandler = require('./shared/musicHandler');
const fleetRegistry = require('./shared/fleetRegistry');
const ar = require('./shared/musicMessagesAr');
const { patchYoutubeAutoplay } = require('./shared/patchYoutubeAutoplay');
const { resolveYoutubeStream } = require('./shared/youtubeResolveStream');
const { registerWillAutoPlay } = require('./shared/autoplayPick');
const { withMusicAudio, isNativeYoutubeStream, PLAY_VOLUME } = require('./shared/audioNodeOptions');
const { loadYoutubeCookie } = require('./shared/youtubeCookie');
const { getYoutubeProxyAgent, hasYoutubeProxy } = require('./shared/youtubeProxy');
const { forceHighQualityOpus } = require('./shared/opusQuality');
const { waitForVoiceReady } = require('./shared/voiceReady');

const IDLE_LEAVE_MS = 3 * 60 * 1000;

async function createMusicBot(token, botName) {
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
  });

  // NOTE: we intentionally do NOT set skipFFmpeg. In-process Opus passthrough
  // (demuxing the source straight to Discord) was tried and does not reliably
  // transmit in this bot, which runs several bots in ONE Node process — it
  // stalled or played silent. Every source therefore goes through FFmpeg (a
  // separate process), which always plays. Clean audio comes from our own
  // resilient FFmpeg (reconnection + peak limiter, see youtubeOpusStream) plus a
  // single forced 128 kbps Opus encode, not from skipping FFmpeg.
  const player = new Player(client, {
    connectionTimeout: 60_000,
    ...(process.env.PLAYER_DEBUG === '1' ? { debug: true } : {}),
  });

  await new Promise((resolve, reject) => {
    client.once('ready', async () => {
      let idleTimer = null;
      const clearIdleTimer = () => {
        if (idleTimer != null) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };

      const armIdleLeaveTimer = (queue) => {
        clearIdleTimer();
        const guildId = queue.guild.id;
        idleTimer = setTimeout(async () => {
          idleTimer = null;
          const guild = client.guilds.cache.get(guildId);
          if (!guild?.members.me?.voice?.channel) return;

          const q = player.nodes.get(guild);
          if (q?.isPlaying()) return;

          if (q && !q.deleted) {
            q.delete();
          }
          if (guild.members.me?.voice?.channel) {
            await guild.members.me.voice.disconnect().catch(() => {});
          }
        }, IDLE_LEAVE_MS);
      };

      console.log(`[${botName}] Logged in as ${client.user.tag}`);

      // Register extractors. YOUTUBE_COOKIE (if set in .env) is forwarded to
      // InnerTube so the host gets a browser-like, logged-in response.
      //
      // Streaming: always wrap the library streamer. On datacenter hosts the
      // built-in "adaptive" step can return an empty stream without trying SABR
      // (library quirk) — we detect that and fall back to our resilient FFmpeg /
      // innertube.download path. Locally we prefer resilient FFmpeg first.
      const useNativeStream = isNativeYoutubeStream();

      const youtubeOptions = {
        createStream: async (track, extractor) =>
          resolveYoutubeStream({
            innertube: extractor.innertube,
            track,
            botName,
          }),
      };
      const cookie = loadYoutubeCookie();
      if (cookie) {
        youtubeOptions.cookie = cookie;
        console.log(`[${botName}] YouTube cookie loaded (auth mode, ${cookie.length} chars)`);
      }
      const proxyAgent = getYoutubeProxyAgent();
      if (proxyAgent) {
        youtubeOptions.proxy = proxyAgent;
      } else if (useNativeStream) {
        console.warn(
          `[${botName}] ⚠️ No YOUTUBE_PROXY set — Cybrancee IP is capped by YouTube (~60s). ` +
            `Set YOUTUBE_PROXY=http://user:pass@host:port for full songs.`,
        );
      }
      await player.extractors.register(YoutubeExtractor, youtubeOptions);

      console.log(
        useNativeStream
          ? hasYoutubeProxy()
            ? `[${botName}] YouTube: host mode (proxy + SABR)`
            : `[${botName}] YouTube: host mode (SABR resilient — needs YOUTUBE_PROXY for full songs)`
          : `[${botName}] YouTube: local chain (FFmpeg → Adaptive → download → SABR)`,
      );
      await player.extractors.register(SoundCloudExtractor, {});
      console.log(`[${botName}] Extractors loaded`);
      patchYoutubeAutoplay();
      registerWillAutoPlay(player);

      // Register in fleet with a joinChannel function that uses discord-player
      // (discord-player uses discord-voip internally, isolated per Player instance)
      // This avoids the @discordjs/voice process-level singleton conflict
      const joinChannel = async (guildId, channelId) => {
        const guild = client.guilds.cache.get(guildId);
        if (!guild) throw new Error(`[${botName}] Guild ${guildId} not found`);
        const channel = guild.channels.cache.get(channelId);
        if (!channel) throw new Error(`[${botName}] Channel ${channelId} not found`);

        // Use discord-player nodes API so the connection is managed by discord-player
        // and leaveOnEnd/leaveOnEmpty settings apply correctly
        let queue = player.nodes.get(guild);
        if (!queue) {
          queue = player.nodes.create(guild, withMusicAudio({
            leaveOnEnd: false,
            leaveOnEmpty: false,
            selfDeaf: true,
            volume: PLAY_VOLUME,
            metadata: { channel: null },
          }));
        }
        if (!queue.connection) {
          await queue.connect(channel);
        }
        await waitForVoiceReady(guild.id, client.user.id);
      };

      fleetRegistry.registerMusicBot(client, joinChannel, player);

      // Clear dispatch reservation when joining OR leaving voice (stuck reserve after `dc` blocked cold `p`)
      client.on('voiceStateUpdate', (oldState, newState) => {
        if (newState.member?.id !== client.user.id) return;
        if (newState.channelId || oldState.channelId) {
          fleetRegistry.release(client.user.id);
        }
      });

      // Player events
      player.events.on('playerStart', (queue, track) => {
        clearIdleTimer();
        forceHighQualityOpus(queue, botName);
        console.log(
          `[${botName}] playerStart: "${ar.trackDisplayName(track, queue.metadata?.lastPlayQuery)}" ${track?.url || ''}`,
        );
        if (!queue.metadata?.channel) return;
        const who = ar.replyRequesterForTrack(queue, track, { clearPending: true });
        queue.metadata.channel
          .send(ar.nowPlaying(track, who, queue))
          .catch((err) => console.error(`[${botName}] playerStart send:`, err.message));
      });

      player.events.on('playerResume', () => {
        clearIdleTimer();
      });

      player.events.on('playerPause', (queue) => {
        armIdleLeaveTimer(queue);
      });

      player.events.on('audioTrackAdd', (queue, track) => {
        if (!queue.metadata?.channel) return;
        if (queue.isPlaying()) {
          if (queue.metadata.suppressQueuedTrackAddReply) {
            queue.metadata.suppressQueuedTrackAddReply = false;
            return;
          }
          const who = ar.replyRequesterForTrack(queue, track);
          queue.metadata.channel.send(ar.addedToQueue(track, who));
        }
      });

      player.events.on('playerError', (queue, error, track) => {
        const msg = error?.message || String(error);
        console.error(`[${botName}] Player Error:`, msg, track?.url || '');
        // Never post cookie / .env / raw stream diagnostics in Discord chat.
        if (/login required|LOGIN_REQUIRED|YOUTUBE_COOKIE|\.env|stream paths failed|ustreamer|SABR|PoToken/i.test(msg)) {
          return;
        }
        queue.metadata?.channel?.send(ar.playFailed()).catch(() => {});
      });

      player.events.on('error', (queue, error) => {
        console.error(`[${botName}] Queue Error:`, error);
      });

      player.events.on('emptyQueue', (queue) => {
        armIdleLeaveTimer(queue);
      });

      resolve();
    });

    client.on('messageCreate', async (message) => {
      try {
        await musicHandler.execute(message, client, player);
      } catch (err) {
        console.error(`[${botName}] musicHandler:`, err);
      }
    });

    client.login(token).catch(reject);
  });

  return client;
}

module.exports = createMusicBot;
