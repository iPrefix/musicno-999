const { SlashCommandBuilder } = require('discord.js');
const { useQueue } = require('discord-player');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('pause')
    .setDescription('Pause the current song'),

  async execute(interaction) {
    const queue = useQueue(interaction.guild.id);

    if (!queue || !queue.isPlaying()) {
      return interaction.reply({ content: '❌ Nothing is playing right now.', ephemeral: true });
    }

    if (!interaction.member.voice.channel) {
      return interaction.reply({ content: '❌ You must be in a voice channel!', ephemeral: true });
    }

    if (queue.node.isPaused()) {
      return interaction.reply({ content: '⏸ The music is already paused.', ephemeral: true });
    }

    queue.node.pause();
    return interaction.reply('⏸ Paused the music.');
  },
};
