// Slash command definitions for the private Quran radio bot.
// Shared between createRadioBot.js (handler) and deploy-radio-commands.js (registration).
const { SlashCommandBuilder, ChannelType } = require('discord.js');

// All radio controls live under `/radio <subcommand>` so the command list stays
// clean. `/surah` is intentionally top-level — it's a different mode (one-shot
// surah playback) and the user wanted it kept that way.
const radio = new SlashCommandBuilder()
  .setName('radio')
  .setDescription('Quran radio controls')
  .addSubcommand((s) =>
    s
      .setName('start')
      .setDescription('Bring the bot into a voice channel')
      .addChannelOption((o) =>
        o
          .setName('channel')
          .setDescription('Voice channel to join (default: your current one)')
          .addChannelTypes(ChannelType.GuildVoice, ChannelType.GuildStageVoice)
      )
  )
  .addSubcommand((s) =>
    s.setName('panel').setDescription('Open the radio control panel (Previous / Next / Search)')
  )
  .addSubcommand((s) =>
    s.setName('list').setDescription('List every available radio station (paginated)')
  )
  .addSubcommand((s) => s.setName('stop').setDescription('Stop playback'))
  .addSubcommand((s) =>
    s
      .setName('switch')
      .setDescription('Move the bot to a different voice channel')
      .addChannelOption((o) =>
        o
          .setName('channel')
          .setDescription('Voice channel to move to')
          .setRequired(true)
          .addChannelTypes(ChannelType.GuildVoice, ChannelType.GuildStageVoice)
      )
  )
  .addSubcommand((s) =>
    s
      .setName('volume')
      .setDescription('Set playback volume (0-100)')
      .addIntegerOption((o) =>
        o.setName('level').setDescription('0-100').setMinValue(0).setMaxValue(100).setRequired(true)
      )
  )
  .addSubcommand((s) => s.setName('dc').setDescription('Disconnect the bot from voice'));

const surah = new SlashCommandBuilder()
  .setName('surah')
  .setDescription('Play a specific surah')
  .addStringOption((o) =>
    o
      .setName('name')
      .setDescription('Surah name or number (1-114)')
      .setAutocomplete(true)
      .setRequired(true)
  )
  .addStringOption((o) =>
    o.setName('reciter').setDescription('Reciter (default: Mishary Alafasy)').setAutocomplete(true)
  );

const commands = [radio, surah];

module.exports = { commands, commandJSON: commands.map((c) => c.toJSON()) };
