const { SlashCommandBuilder } = require('discord.js');
const { useQueue } = require('discord-player');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('resume')
    .setDescription('Resume the paused song'),

  async execute(interaction) {
    const queue = useQueue(interaction.guild.id);

    if (!queue) {
      return interaction.reply({ content: '❌ Nothing is in the queue.', ephemeral: true });
    }

    if (!interaction.member.voice.channel) {
      return interaction.reply({ content: '❌ You must be in a voice channel!', ephemeral: true });
    }

    if (!queue.node.isPaused()) {
      return interaction.reply({ content: '▶️ The music is already playing.', ephemeral: true });
    }

    queue.node.resume();
    return interaction.reply('▶️ Resumed the music.');
  },
};
