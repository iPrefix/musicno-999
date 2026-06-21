const { PermissionFlagsBits, ChannelType } = require('discord.js');
const helpText = require('./helpText');
const { normalizeLoopMode, applyRepeatModeFromKey } = require('./loopModes');
const { hasSkipDestination } = require('./skipGuard');
const { isOwner, addOwner, removeOwner } = require('../shared/owners');
const ar = require('./musicMessagesAr');
const { mergeQueueMetadata } = require('./mergeQueueMetadata');
const { resolvePlayQuery } = require('./playQueryResolve');
const { withMusicAudio, PLAY_VOLUME } = require('./audioNodeOptions');
const { waitForVoiceReady } = require('./voiceReady');

function canSendInChannel(message) {
  if (!message.guild?.members?.me || !message.channel) return true;
  const perms = message.channel.permissionsFor(message.guild.members.me);
  return Boolean(perms?.has(PermissionFlagsBits.ViewChannel) && perms?.has(PermissionFlagsBits.SendMessages));
}

/** Avoid silent failures when the bot cannot post in the channel (e.g. #control). */
async function replyText(message, text) {
  if (!canSendInChannel(message)) {
    console.warn(
      `[musicHandler] Cannot send in #${message.channel?.name || '?'} (${message.channel?.id}); grant Send Messages to music bots or use a channel they can write in.`
    );
    try {
      await message.react('❌');
    } catch (_) {
      /* ignore */
    }
    return null;
  }
  try {
    return await message.channel.send(text);
  } catch (err) {
    console.error('[musicHandler] send failed:', err.message);
    try {
      await message.react('❌');
    } catch (_) {
      /* ignore */
    }
    return null;
  }
}

// registry: guildId → botClient currently assigned there
// passed in from createBot so each bot knows the full fleet
let fleetRegistry = null;
function setFleetRegistry(r) { fleetRegistry = r; }

const PLAY_COMMANDS = new Set(['p', 'play', 'ش', 'شغل']);
const CONTROL_COMMANDS = new Set([
  's', 'skip', 'س', 'stop', 'وقف', 'pause', 'توقف', 'r', 'resume', 'استمر',
  'q', 'queue', 'قائمة', 'np', 'nowplaying', 'الان', 'v', 'volume', 'صوت',
  'l', 'loop', 'كرر', 'off', 'track', 'autoplay', 'leave', 'dc',
]);
const SEEK_COMMANDS = new Set(['قدم', 'forward', 'fwd']);
const HELP_COMMANDS = new Set(['+help', '+مساعدة', '+ow']);
const LOOP_STANDALONE = new Set(['off', 'track', 'queue', 'autoplay']);

function isBotCommand(command) {
  return (
    PLAY_COMMANDS.has(command) ||
    CONTROL_COMMANDS.has(command) ||
    SEEK_COMMANDS.has(command) ||
    HELP_COMMANDS.has(command) ||
    LOOP_STANDALONE.has(command)
  );
}

/** Commands only work in the voice channel's own text chat (not #general etc.). */
function isVoiceChannelTextChat(message, userVoiceChannel) {
  if (!userVoiceChannel || !message.channel) return false;
  if (message.channel.id !== userVoiceChannel.id) return false;
  if (typeof message.channel.isVoiceBased === 'function') {
    return message.channel.isVoiceBased();
  }
  return (
    message.channel.type === ChannelType.GuildVoice ||
    message.channel.type === ChannelType.GuildStageVoice
  );
}

/**
 * One logical command line (fleet-aware). `contentLine` is the substring to parse, e.g. one line of a multi-line message.
 */
async function executeOneLine(message, client, player, contentLine) {
    const normalizedLine = contentLine.normalize('NFC').trim();
    const parts = normalizedLine.split(/\s+/).filter(Boolean);
    if (parts.length === 0) return;

    // Refresh author voice — commands only work from that channel's text chat.
    let userVoice = message.member?.voice?.channel ?? null;
    if (message.guild) {
      const m = await message.guild.members.fetch(message.author.id).catch(() => null);
      if (m?.voice?.channel) userVoice = m.voice.channel;
    }
    const inVoiceChat = isVoiceChannelTextChat(message, userVoice);

    let command = parts[0].toLowerCase();
    let args = parts.slice(1);

    // Suffix play: "song name p" — only in the voice channel text chat.
    if (inVoiceChat && parts.length >= 2) {
      const lastRaw = parts[parts.length - 1].replace(/[\u200B-\u200D\uFEFF]/g, '');
      const last = lastRaw.replace(/[.!?,;:]+$/g, '').toLowerCase();
      if (PLAY_COMMANDS.has(last)) {
        command = last;
        args = parts.slice(0, -1);
      }
    }

    if (!isBotCommand(command)) return;
    if (!inVoiceChat) return;

    const myVoice = message.guild.members.me?.voice?.channel;
    const isMyChannel = Boolean(myVoice && userVoice && myVoice.id === userVoice.id);

    const coordinator = fleetRegistry?.getFirstMusicBot();
    const coordInGuild = Boolean(
      coordinator && message.guild && coordinator.guilds.cache.has(message.guild.id)
    );
    const assignedBot = fleetRegistry?.getAssignedBot(message.guild.id, userVoice?.id);

    let shouldHandlePlay = false;
    if (['p', 'play', 'ش', 'شغل'].includes(command)) {
      if (!fleetRegistry) {
        shouldHandlePlay = true;
      } else if (assignedBot) {
        shouldHandlePlay = assignedBot.user.id === client.user.id;
      } else if (coordInGuild && coordinator.user.id === client.user.id) {
        shouldHandlePlay = true;
      } else if (!coordInGuild) {
        const idle = fleetRegistry.getIdleBot(message.guild.id);
        shouldHandlePlay = Boolean(idle && idle.user.id === client.user.id);
      }
      if (!shouldHandlePlay) return;
    }

    // ── seek / forward (not supported) ───────────────────────────────────
    if (SEEK_COMMANDS.has(command)) {
      return replyText(message, ar.seekUnsupported());
    }

    // Commands that require this bot to already be in the user's channel
    if (CONTROL_COMMANDS.has(command) && !isMyChannel) return;

    // +help and +ow: only one bot should respond — the one in the user's channel, or bot #1 if none
    if (['+help','+مساعدة','+ow'].includes(command)) {
      const assignedBot = fleetRegistry?.getAssignedBot(message.guild.id, userVoice?.id);
      if (assignedBot && assignedBot.user?.id !== client.user.id) return;
      if (!assignedBot) {
        // Let only the first music bot respond
        const firstBot = fleetRegistry?.getFirstMusicBot();
        if (firstBot && firstBot.user?.id !== client.user.id) return;
      }
    }

    // ── +help ─────────────────────────────────────────────────────────────
    if (command === '+help' || command === '+مساعدة') {
      return message.channel.send(helpText);
    }

    // ── +ow ───────────────────────────────────────────────────────────────
    if (command === '+ow') {
      if (!isOwner(message.author.id)) return message.channel.send(ar.owNotOwner());
      const sub = args[0]?.toLowerCase();
      const target = message.mentions.users.first() || (args[1] ? { id: args[1] } : null);
      if (!target) return message.channel.send(ar.owNeedTarget());
      if (sub === 'add') {
        addOwner(target.id);
        return message.channel.send(ar.owAdded(target.id));
      }
      if (sub === 'remove') {
        if (process.env.OWNER_ID?.split(',').map(i => i.trim()).includes(target.id)) {
          return message.channel.send(ar.owCannotRemoveMain());
        }
        removeOwner(target.id);
        return message.channel.send(ar.owRemoved(target.id));
      }
      return message.channel.send(ar.owUsage());
    }

    // ── leave ─────────────────────────────────────────────────────────────
    if (command === 'leave' || command === 'dc') {
      if (!isOwner(message.author.id)) return;
      if (!myVoice) return message.channel.send(ar.botNotInVoice());
      const queue = player.queues.get(message.guild.id);
      if (queue) queue.delete();
      fleetRegistry?.release(client.user.id);
      message.guild.members.me.voice.disconnect();
      return message.channel.send(ar.disconnected());
    }

    // ── play ──────────────────────────────────────────────────────────────
    if (['p', 'play', 'ش', 'شغل'].includes(command)) {
      const rawQuery = args.join(' ');
      const query = rawQuery.split(/\r?\n/)[0].trim();
      if (!query) return replyText(message, ar.playNeedQuery());

      const playPayload = {
        requestedBy: message.author,
        nodeOptions: withMusicAudio({
          metadata: { channel: message.channel },
          selfDeaf: true,
          volume: PLAY_VOLUME,
          leaveOnEnd: false,
          leaveOnEmpty: false,
        }),
      };

      const useDispatch =
        fleetRegistry &&
        !assignedBot &&
        coordInGuild &&
        coordinator.user.id === client.user.id;

      try {
        let activePlayer = player;
        let replyChannel = message.channel;

        if (useDispatch) {
          const worker = await fleetRegistry.dispatchIdleBot(message.guild.id, userVoice.id);
          if (!worker) {
            return replyText(message, ar.botsBusy());
          }
          const entry = fleetRegistry.getMusicBotEntry(worker.user.id);
          if (!entry?.player) {
            return replyText(message, ar.playerNotFound());
          }
          const workerMember = await message.guild.members.fetch(worker.user.id).catch(() => null);
          if (workerMember) {
            const p = userVoice.permissionsFor(workerMember);
            if (!p?.has('Connect') || !p?.has('Speak')) {
              return replyText(message, ar.needPerms());
            }
          }
          activePlayer = entry.player;
          // now-playing / queued replies are sent through metadata.channel, and a
          // discord.js channel object posts via the client it belongs to. message.channel
          // belongs to the coordinator that received the command, so resolve the channel
          // through the WORKER's client — otherwise the bot that joins and plays (e.g. SH-2)
          // plays the audio while the coordinator (SH-1) sends the "now playing" text.
          replyChannel =
            entry.client.channels.cache.get(message.channel.id) ||
            (await entry.client.channels.fetch(message.channel.id).catch(() => null)) ||
            message.channel;
        } else {
          const botPermissions = userVoice.permissionsFor(message.guild.members.me);
          if (!botPermissions.has('Connect') || !botPermissions.has('Speak')) {
            return replyText(message, ar.needPerms());
          }
        }

        const guildQueue = activePlayer.queues.get(message.guild.id);
        const addWhilePlaying = Boolean(
          guildQueue?.currentTrack &&
            (guildQueue.isPlaying() || guildQueue.node?.isPaused?.())
        );

        playPayload.nodeOptions.metadata = {
          channel: replyChannel,
          lastPlayQuery: query,
          ...(addWhilePlaying
            ? { suppressQueuedTrackAddReply: true, pendingUserTaggedPlay: true }
            : {}),
        };

        if (addWhilePlaying) {
          if (useDispatch) {
            // send through the worker so the ack matches the bot that's playing
            await replyChannel.send(ar.queuedWhilePlayingAck(query, message.author)).catch(() => {});
          } else {
            await replyText(message, ar.queuedWhilePlayingAck(query, message.author));
          }
        }

        mergeQueueMetadata(activePlayer, message.guild, playPayload.nodeOptions.metadata);

        if (replyChannel?.sendTyping) await replyChannel.sendTyping().catch(() => {});
        const playTarget = await resolvePlayQuery(activePlayer, query);
        // Fleet dispatch joins the worker before play; wait for UDP Ready so we
        // don't hit AbortError. Direct play relies on player.play()'s connect.
        if (useDispatch) {
          await waitForVoiceReady(message.guild.id, activePlayer.client.user.id);
        }
        await activePlayer.play(userVoice, playTarget, playPayload);
      } catch (error) {
        console.error('[Play Error]', error);
        return replyText(message, ar.playFailed());
      }
      return;
    }

    // ── skip ──────────────────────────────────────────────────────────────
    if (['s', 'skip', 'س'].includes(command)) {
      const queue = player.queues.get(message.guild.id);
      if (!queue || !queue.isPlaying()) return message.channel.send(ar.nothingPlaying());
      if (!hasSkipDestination(queue)) {
        return message.channel.send(ar.skipNothingQueued());
      }
      const skipped = queue.currentTrack;
      queue.node.skip();
      return message.channel.send(ar.skipDone(skipped, message.author));
    }

    // ── stop ──────────────────────────────────────────────────────────────
    if (['stop', 'وقف'].includes(command)) {
      const queue = player.queues.get(message.guild.id);
      if (!queue || !queue.isPlaying()) return message.channel.send(ar.nothingPlaying());
      queue.node.stop();
      queue.clear();
      return message.channel.send(ar.stopped());
    }

    // ── pause ─────────────────────────────────────────────────────────────
    if (['pause', 'توقف'].includes(command)) {
      const queue = player.queues.get(message.guild.id);
      if (!queue || !queue.isPlaying()) return message.channel.send(ar.nothingPlaying());
      if (queue.node.isPaused()) return message.channel.send(ar.alreadyPaused());
      queue.node.pause();
      return message.channel.send(ar.paused(message.author));
    }

    // ── resume ────────────────────────────────────────────────────────────
    if (['r', 'resume', 'استمر'].includes(command)) {
      const queue = player.queues.get(message.guild.id);
      if (!queue) return message.channel.send(ar.nothingInQueue());
      if (!queue.node.isPaused()) return message.channel.send(ar.alreadyPlaying());
      queue.node.resume();
      return message.channel.send(ar.resumed(message.author));
    }

    // ── queue ─────────────────────────────────────────────────────────────
    if (['q', 'queue', 'قائمة'].includes(command)) {
      const queue = player.queues.get(message.guild.id);
      if (!queue || !queue.isPlaying()) return message.channel.send(ar.nothingPlaying());
      const tracks = queue.tracks.toArray();
      const current = queue.currentTrack;
      const list = tracks.slice(0, 10).map((t, i) => `${i + 1}. ${t.title} - ${t.duration}`).join('\n');
      return message.channel.send(ar.queueListMessage(current.title, list));
    }

    // ── nowplaying ────────────────────────────────────────────────────────
    if (['np', 'nowplaying', 'الان'].includes(command)) {
      const queue = player.queues.get(message.guild.id);
      if (!queue || !queue.isPlaying()) return message.channel.send(ar.nothingPlaying());
      const track = queue.currentTrack;
      return message.channel.send(ar.npLine(track.title, track.duration));
    }

    // ── volume ────────────────────────────────────────────────────────────
    if (['v', 'volume', 'صوت'].includes(command)) {
      const queue = player.queues.get(message.guild.id);
      if (!queue || !queue.isPlaying()) return message.channel.send(ar.nothingPlaying());
      const current = queue.node.volume;
      if (!args[0]) return message.channel.send(ar.volumeCurrent(current));
      const vol = parseInt(args[0]);
      if (isNaN(vol) || vol < 0 || vol > 100) return message.channel.send(ar.volumeInvalid());
      queue.node.setVolume(vol);
      return message.channel.send(ar.volumeSet(current, vol));
    }

    // ── loop mode as its own command (autoplay, off, track, queue) ───────
    if (LOOP_STANDALONE.has(command)) {
      const queue = player.queues.get(message.guild.id);
      if (!queue || !queue.isPlaying()) return message.channel.send(ar.nothingPlaying());
      applyRepeatModeFromKey(queue, command);
      return message.channel.send(ar.standaloneRepeatReply(command, message.author));
    }

    // ── loop ──────────────────────────────────────────────────────────────
    if (['l', 'loop', 'كرر'].includes(command)) {
      const queue = player.queues.get(message.guild.id);
      if (!queue || !queue.isPlaying()) return message.channel.send(ar.nothingPlaying());
      const rawMode = args.join(' ').trim();
      const modeKey = normalizeLoopMode(rawMode);
      if (!modeKey) {
        return message.channel.send(ar.loopInvalidUsage());
      }
      applyRepeatModeFromKey(queue, modeKey);
      return message.channel.send(ar.loopPrefixChangeReply(modeKey, message.author));
    }
}

module.exports = {
  setFleetRegistry,

  name: 'messageCreate',

  async execute(message, client, player) {
    if (message.author.bot) return;
    if (!message.guild) return;
    const lines = message.content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) return;
    if (lines.length > 1) {
      for (const line of lines) {
        await executeOneLine(message, client, player, line);
      }
      return;
    }
    await executeOneLine(message, client, player, lines[0]);
  },
};
