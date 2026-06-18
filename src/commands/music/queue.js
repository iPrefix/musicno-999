const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const { useQueue } = require('discord-player');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('queue')
    .setDescription('Show the current song queue')
    .addIntegerOption(option =>
      option.setName('page')
        .setDescription('Page number')
        .setMinValue(1)
    ),

  async execute(interaction) {
    const queue = useQueue(interaction.guild.id);

    if (!queue || !queue.isPlaying()) {
      return interaction.reply({ content: '❌ Nothing is playing right now.', ephemeral: true });
    }

    const tracks = queue.tracks.toArray();
    const current = queue.currentTrack;
    const pageSize = 10;
    const page = (interaction.options.getInteger('page') || 1) - 1;
    const totalPages = Math.max(1, Math.ceil(tracks.length / pageSize));

    if (page >= totalPages && tracks.length > 0) {
      return interaction.reply({ content: `❌ Page doesn't exist. There are only **${totalPages}** pages.`, ephemeral: true });
    }

    const start = page * pageSize;
    const queueList = tracks
      .slice(start, start + pageSize)
      .map((track, i) => `**${start + i + 1}.** [${track.title}](${track.url}) — *${track.duration}*`)
      .join('\n');

    const embed = new EmbedBuilder()
      .setColor(0x5865F2)
      .setTitle(`🎵 Music Queue — Page ${page + 1}/${totalPages}`)
      .setDescription(
        `**Now Playing:**\n▶️ [${current.title}](${current.url}) — *${current.duration}*\n\n` +
        (queueList ? `**Up Next:**\n${queueList}` : '*No more tracks in queue.*')
      )
      .setFooter({ text: `${tracks.length} track(s) in queue` })
      .setTimestamp();

    return interaction.reply({ embeds: [embed] });
  },
};
