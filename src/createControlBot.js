const { Client, GatewayIntentBits, Events } = require('discord.js');
const fleetRegistry = require('./shared/fleetRegistry');
const ar = require('./shared/musicMessagesAr');
const { mergeQueueMetadata } = require('./shared/mergeQueueMetadata');
const { resolvePlayQuery } = require('./shared/playQueryResolve');
const { withMusicAudio, PLAY_VOLUME } = require('./shared/audioNodeOptions');

const PLAY_NODE_OPTIONS = withMusicAudio({
  selfDeaf: true,
  volume: PLAY_VOLUME,
  leaveOnEnd: false,
  leaveOnEmpty: false,
});

/**
 * SH CONTROL: fleet coordinator. Users summon music via `p` / `play` / `ش` on music bots
 * or `/play` here — no embed/button panel.
 */
async function createControlBot(token) {
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
  });

  client.once('ready', () => {
    console.log(`[SH CONTROL] Logged in as ${client.user.tag}`);
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    if (interaction.commandName !== 'play') return;

    await interaction.deferReply();

    let voiceChannel = interaction.member?.voice?.channel;
    if (!voiceChannel && interaction.inCachedGuild()) {
      const m = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
      voiceChannel = m?.voice?.channel;
    }

    if (!voiceChannel) {
      return interaction.editReply({ content: ar.needVoice() });
    }

    const query = interaction.options.getString('query', true);
    const guildId = interaction.guildId;

    try {
      let worker = fleetRegistry.getAssignedBot(guildId, voiceChannel.id);

      if (!worker) {
        const idle = fleetRegistry.getIdleBot(guildId);
        if (!idle) {
          return interaction.editReply({
            content: ar.botsBusy(),
          });
        }
        const idleMember = await interaction.guild.members.fetch(idle.user.id).catch(() => null);
        if (idleMember) {
          const p = voiceChannel.permissionsFor(idleMember);
          if (!p?.has('Connect') || !p?.has('Speak')) {
            return interaction.editReply({
              content: ar.needPerms(),
            });
          }
        }
        worker = await fleetRegistry.dispatchIdleBot(guildId, voiceChannel.id);
        if (!worker) {
          return interaction.editReply({
            content: ar.botsBusy(),
          });
        }
      } else {
        const musicMember = await interaction.guild.members.fetch(worker.user.id).catch(() => null);
        if (musicMember) {
          const p = voiceChannel.permissionsFor(musicMember);
          if (!p?.has('Connect') || !p?.has('Speak')) {
            return interaction.editReply({
              content: ar.needPerms(),
            });
          }
        }
      }

      const entry = fleetRegistry.getMusicBotEntry(worker.user.id);
      if (!entry?.player) {
        return interaction.editReply({ content: ar.playerNotFound() });
      }

      const guildQueue = entry.player.queues.get(interaction.guildId);
      const addWhilePlaying = Boolean(
        guildQueue?.currentTrack &&
          (guildQueue.isPlaying() || guildQueue.node?.isPaused?.())
      );

      const metadata = {
        channel: interaction.channel,
        lastPlayQuery: query,
        ...(addWhilePlaying
          ? { suppressQueuedTrackAddReply: true, pendingUserTaggedPlay: true }
          : {}),
      };

      if (addWhilePlaying) {
        await interaction.editReply({
          content: ar.queuedWhilePlayingAck(query, interaction.user),
        });
      } else {
        await interaction.deleteReply().catch(() => {});
      }

      mergeQueueMetadata(entry.player, interaction.guild, metadata);

      if (interaction.channel?.sendTyping) await interaction.channel.sendTyping().catch(() => {});
      const playTarget = await resolvePlayQuery(entry.player, query);
      await entry.player.play(voiceChannel, playTarget, {
        requestedBy: interaction.user,
        nodeOptions: {
          ...PLAY_NODE_OPTIONS,
          metadata,
        },
      });

      return;
    } catch (err) {
      console.error('[SH CONTROL] /play error:', err);
      return interaction.editReply({ content: ar.playSlashError(err.message) });
    }
  });

  await client.login(token);
  return client;
}

module.exports = createControlBot;
