const { SlashCommandBuilder } = require('discord.js');
const { useMainPlayer } = require('discord-player');
const ar = require('../../shared/musicMessagesAr');
const { resolvePlayQuery } = require('../../shared/playQueryResolve');
const { withMusicAudio, PLAY_VOLUME } = require('../../shared/audioNodeOptions');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('play')
    .setDescription('Play a song or playlist from YouTube, Spotify, SoundCloud')
    .addStringOption(option =>
      option.setName('query')
        .setDescription('Song name or URL')
        .setRequired(true)
    ),

  async execute(interaction) {
    await interaction.deferReply();

    const voiceChannel = interaction.member.voice.channel;
    if (!voiceChannel) {
      return interaction.editReply(ar.needVoice());
    }

    const botPermissions = voiceChannel.permissionsFor(interaction.guild.members.me);
    if (!botPermissions.has('Connect') || !botPermissions.has('Speak')) {
      return interaction.editReply(ar.needPerms());
    }

    const player = useMainPlayer();
    const query = interaction.options.getString('query');

    try {
      if (interaction.channel?.sendTyping) await interaction.channel.sendTyping().catch(() => {});
      const playTarget = await resolvePlayQuery(player, query);
      await player.play(voiceChannel, playTarget, {
        requestedBy: interaction.user,
        nodeOptions: withMusicAudio({
          metadata: {
            channel: interaction.channel,
            client: interaction.guild.members.me,
          },
          selfDeaf: true,
          volume: PLAY_VOLUME,
          leaveOnEnd: false,
          leaveOnEmpty: false,
        }),
      });

      return interaction.deleteReply().catch(() => {});
    } catch (error) {
      console.error('[Play Error]', error);
      return interaction.editReply(ar.playFailed());
    }
  },
};
