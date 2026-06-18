require('dotenv').config();
const { REST } = require('@discordjs/rest');
const { Routes } = require('discord-api-types/v10');
const fs = require('fs');
const path = require('path');

const commands = [];
const commandsPath = path.join(__dirname, 'commands');

for (const folder of fs.readdirSync(commandsPath)) {
  const folderPath = path.join(commandsPath, folder);
  for (const file of fs.readdirSync(folderPath).filter(f => f.endsWith('.js'))) {
    const command = require(path.join(folderPath, file));
    if (command.data) commands.push(command.data.toJSON());
  }
}

// Fleet: register slash commands on SH CONTROL — set BOT_TOKEN_CONTROL + CONTROL_APPLICATION_ID (or CLIENT_ID if same app).
const slashToken = process.env.BOT_TOKEN_CONTROL || process.env.BOT_TOKEN;
const slashApplicationId = process.env.CONTROL_APPLICATION_ID || process.env.CLIENT_ID;

// GUILD_ID accepts a single ID or a comma-separated list. Per-guild registration
// is instant (unlike global commands which take ~1h to propagate), so deploying
// to every guild here is still fast.
const guildIds = String(process.env.GUILD_ID || '')
  .split(',')
  .map((g) => g.trim())
  .filter(Boolean);

if (!guildIds.length) {
  console.error('GUILD_ID is empty. Set it to one guild ID or a comma-separated list.');
  process.exit(1);
}

const rest = new REST({ version: '10' }).setToken(slashToken);

(async () => {
  for (const guildId of guildIds) {
    try {
      console.log(`Registering ${commands.length} slash commands (app ${slashApplicationId}, guild ${guildId})...`);
      await rest.put(
        Routes.applicationGuildCommands(slashApplicationId, guildId),
        { body: commands }
      );
      console.log(`✅ Registered in ${guildId}`);
    } catch (error) {
      console.error(`❌ Failed for guild ${guildId}:`, error);
    }
  }
})();
