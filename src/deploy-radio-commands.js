require('dotenv').config();
const { REST } = require('@discordjs/rest');
const { Routes } = require('discord-api-types/v10');
const { commandJSON } = require('./radioCommands');

// The radio bot is its own Discord application, so its slash commands register
// against RADIO_APPLICATION_ID with BOT_TOKEN_RADIO — separate from the fleet.
const token = process.env.BOT_TOKEN_RADIO;
const appId = process.env.RADIO_APPLICATION_ID;

// GUILD_ID accepts a single ID or a comma-separated list of guild IDs.
const guildIds = String(process.env.GUILD_ID || '')
  .split(',')
  .map((g) => g.trim())
  .filter(Boolean);

if (!token || !appId || !guildIds.length) {
  console.error('Set BOT_TOKEN_RADIO, RADIO_APPLICATION_ID, and GUILD_ID in .env first.');
  process.exit(1);
}

const rest = new REST({ version: '10' }).setToken(token);

(async () => {
  for (const guildId of guildIds) {
    try {
      console.log(`Registering ${commandJSON.length} radio slash commands (app ${appId}, guild ${guildId})...`);
      await rest.put(Routes.applicationGuildCommands(appId, guildId), { body: commandJSON });
      console.log(`✅ Registered in ${guildId}`);
    } catch (error) {
      console.error(`❌ Failed for guild ${guildId}:`, error);
    }
  }
})();
