const { SlashCommandBuilder } = require('discord.js');
const { useQueue } = require('discord-player');
const { applyRepeatModeFromKey } = require('../../shared/loopModes');
const ar = require('../../shared/musicMessagesAr');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('loop')
    .setDescription('Set loop mode')
    .addStringOption(option =>
      option
        .setName('mode')
        .setDescription('Loop mode')
        .setRequired(true)
        .addChoices(
          { name: 'off — repeat off', value: 'off' },
          { name: 'track — repeat current track', value: 'track' },
          { name: 'queue — repeat whole queue', value: 'queue' },
          { name: 'autoplay — similar songs when queue ends', value: 'autoplay' },
        )
    ),

  async execute(interaction) {
    const queue = useQueue(interaction.guild.id);

    if (!queue || !queue.isPlaying()) {
      return interaction.reply({ content: ar.nothingPlaying(), ephemeral: true });
    }

    if (!interaction.member.voice.channel) {
      return interaction.reply({ content: ar.needVoice(), ephemeral: true });
    }

    const mode = interaction.options.getString('mode');
    applyRepeatModeFromKey(queue, mode);

    return interaction.reply(ar.loopPrefixChangeReply(mode, interaction.user));
  },
};
