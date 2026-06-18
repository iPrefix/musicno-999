const { SlashCommandBuilder } = require('discord.js');
const { useQueue } = require('discord-player');
const { hasSkipDestination } = require('../../shared/skipGuard');
const ar = require('../../shared/musicMessagesAr');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('skip')
    .setDescription('Skip the current song'),

  async execute(interaction) {
    const queue = useQueue(interaction.guild.id);

    if (!queue || !queue.isPlaying()) {
      return interaction.reply({ content: ar.nothingPlaying(), ephemeral: true });
    }

    let voiceChannel = interaction.member?.voice?.channel;
    if (!voiceChannel && interaction.inCachedGuild()) {
      const m = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
      voiceChannel = m?.voice?.channel;
    }

    if (!voiceChannel) {
      return interaction.reply({ content: ar.needVoice(), ephemeral: true });
    }

    if (!hasSkipDestination(queue)) {
      return interaction.reply({ content: ar.skipNothingQueued(), ephemeral: true });
    }

    const titleTrack = queue.currentTrack;
    queue.node.skip();

    return interaction.reply(ar.skipDone(titleTrack, interaction.user));
  },
};
