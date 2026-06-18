const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const { useQueue } = require('discord-player');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('nowplaying')
    .setDescription('Show the currently playing song'),

  async execute(interaction) {
    const queue = useQueue(interaction.guild.id);

    if (!queue || !queue.isPlaying()) {
      return interaction.reply({ content: '❌ Nothing is playing right now.', ephemeral: true });
    }

    const track = queue.currentTrack;
    const progress = queue.node.createProgressBar();

    const embed = new EmbedBuilder()
      .setColor(0x5865F2)
      .setTitle('🎵 Now Playing')
      .setDescription(`**[${track.title}](${track.url})**`)
      .addFields(
        { name: '👤 Author', value: track.author || 'Unknown', inline: true },
        { name: '⏱ Duration', value: track.duration || 'Unknown', inline: true },
        { name: '🙋 Requested by', value: `${track.requestedBy}`, inline: true },
        { name: '📊 Progress', value: progress || 'N/A', inline: false },
      )
      .setThumbnail(track.thumbnail)
      .setTimestamp();

    return interaction.reply({ embeds: [embed] });
  },
};
