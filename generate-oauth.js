const { generateOauthTokens } = require('discord-player-youtubei');

(async () => {
  console.log('Generating YouTube OAuth tokens...\n');
  const tokens = await generateOauthTokens();
  console.log('\n✅ Copy this into your .env file:\n');
  console.log(`YT_OAUTH=${JSON.stringify(tokens)}`);
})();
