// Fleet registry: keeps track of all music bot clients
// so they can coordinate who responds to commands

class FleetRegistry {
  constructor() {
    // Map of clientId → { client, joinFn, player }
    this.musicBots = new Map();
    // Set of clientIds that are reserved (dispatched but gateway not confirmed yet)
    this.reserved = new Set();
  }

  registerMusicBot(client, joinFn, player) {
    this.musicBots.set(client.user.id, { client, joinFn, player });
  }

  getMusicBotEntry(clientId) {
    return this.musicBots.get(clientId);
  }

  // Reserve a bot immediately when dispatched (before Discord gateway confirms)
  reserve(clientId) {
    this.reserved.add(clientId);
    // Safety: release reservation after 10s if gateway never fires
    setTimeout(() => this.reserved.delete(clientId), 10000);
  }

  // Release reservation (called when bot's voice state is confirmed by gateway)
  release(clientId) {
    this.reserved.delete(clientId);
  }

  // Get the bot currently in a specific voice channel in a guild
  getAssignedBot(guildId, voiceChannelId) {
    if (!voiceChannelId) return null;
    for (const [, { client }] of this.musicBots) {
      const guild = client.guilds.cache.get(guildId);
      if (!guild) continue;
      const botVoice = guild.members.me?.voice?.channel;
      if (botVoice && botVoice.id === voiceChannelId) return client;
    }
    return null;
  }

  // Get first idle music bot (not in any voice channel AND not reserved)
  getIdleBot(guildId) {
    for (const [id, { client }] of this.musicBots) {
      if (this.reserved.has(id)) continue;
      const guild = client.guilds.cache.get(guildId);
      if (!guild) continue;
      const botVoice = guild.members.me?.voice?.channel;
      if (!botVoice) return client;
    }
    return null;
  }

  // Dispatch the first idle bot to join a voice channel.
  // Uses the music bot's OWN join function (discord-player based, not @discordjs/voice)
  // so connections are isolated per-player and never conflict.
  async dispatchIdleBot(guildId, channelId) {
    for (const [id, { client, joinFn }] of this.musicBots) {
      if (this.reserved.has(id)) continue;
      const guild = client.guilds.cache.get(guildId);
      if (!guild) continue;
      const botVoice = guild.members.me?.voice?.channel;
      if (!botVoice) {
        this.reserve(id);
        try {
          await joinFn(guildId, channelId);
          return client;
        } catch (err) {
          this.release(id);
          throw err;
        }
      }
    }
    return null;
  }

  // Get first music bot registered (for +help when no one is playing)
  getFirstMusicBot() {
    const first = this.musicBots.values().next();
    return first.done ? null : first.value.client;
  }

  getAll() {
    return [...this.musicBots.values()].map(e => e.client);
  }
}

module.exports = new FleetRegistry();
