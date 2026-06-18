const {
  Client,
  GatewayIntentBits,
  MessageFlags,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ChannelType,
} = require('discord.js');
const { Player } = require('discord-player');
const { DirectStreamExtractor } = require('./shared/directStreamExtractor');
const { isOwner } = require('./shared/owners');
const quran = require('./shared/quranSource');
const { withCleanAudio } = require('./shared/audioNodeOptions');

// IMPORTANT: discord-player defaults leaveOnStop / leaveOnEnd / leaveOnEmpty
// to true. The radio bot is supposed to *stay* in voice on idle (so /radio
// switch keeps the connection alive after /radio stop), so all three are
// pinned off here. Without `leaveOnStop: false` the bot disconnected ~immediately
// after /radio switch following /radio stop.
//
// withCleanAudio disables the unused DSP stages (equalizer/biquad/compressor/
// reverb) so the Quran PCM goes straight to the Opus encoder untouched — one
// less thing that can color the stream into a buzz.
const NODE_OPTIONS = withCleanAudio({
  selfDeaf: true,
  volume: 100,
  leaveOnEnd: false,
  leaveOnEmpty: false,
  leaveOnStop: false,
});
const EPHEMERAL = { flags: MessageFlags.Ephemeral };
const DIRECT_ENGINE = `ext:${DirectStreamExtractor.identifier}`;
// Quran broadcasts are loudness-maximized (very near 0 dBFS), so leave headroom
// or the Opus encoder clips and the audio sounds buzzy. 65 felt clean across
// the mp3quran mirrors during testing; adjustable live with /radio volume.
const STREAM_VOLUME = 65;

// Panel button custom-IDs encode the *current* station ID so the click handler
// is stateless — no per-guild map to keep in sync with reality.
const PANEL_PREFIX = 'radio-panel';
const LIST_PREFIX = 'radio-list';
const SEARCH_MODAL_ID = 'radio-panel-search-modal';
const SEARCH_INPUT_ID = 'radio-panel-search-input';
const STATIONS_PER_PAGE = 20;

/**
 * Private, owner-only Quran radio bot. Everything lives under `/radio <sub>`
 * plus the one-shot `/surah` command.
 *
 * Not registered in the fleet — its own Discord application
 * (`RADIO_APPLICATION_ID` / `BOT_TOKEN_RADIO`).
 */
async function createRadioBot(token, botName = 'QURAN') {
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
  });

  // skipFFmpeg → DirectStreamExtractor hands discord-player finished PCM.
  // discord-player's default FFmpeg invocation is tuned for short YouTube
  // clips and was responsible for the "electric" buzz on live radio.
  const player = new Player(client, { skipFFmpeg: true });

  client.once('ready', async () => {
    console.log(`[${botName}] Logged in as ${client.user.tag}`);

    await player.extractors.register(DirectStreamExtractor, {});
    console.log(`[${botName}] Extractors loaded`);

    quran.warm();

    player.events.on('playerError', (q, e) => console.error(`[${botName}] Player Error:`, e.message));
    player.events.on('error', (q, e) => console.error(`[${botName}] Queue Error:`, e.message));
  });

  client.on('interactionCreate', async (interaction) => {
    try {
      if (interaction.isAutocomplete()) return await handleAutocomplete(interaction);

      if (interaction.isButton()) {
        if (!isOwner(interaction.user.id)) {
          return interaction.reply({ content: '🔒 Owner only.', ...EPHEMERAL });
        }
        if (interaction.customId.startsWith(PANEL_PREFIX)) {
          return await handlePanelButton(interaction, player, client);
        }
        if (interaction.customId.startsWith(LIST_PREFIX)) {
          return await handleListButton(interaction);
        }
        return;
      }

      if (interaction.isModalSubmit()) {
        if (interaction.customId !== SEARCH_MODAL_ID) return;
        if (!isOwner(interaction.user.id)) {
          return interaction.reply({ content: '🔒 Owner only.', ...EPHEMERAL });
        }
        return await handleSearchModal(interaction, player, client);
      }

      if (!interaction.isChatInputCommand()) return;

      if (!isOwner(interaction.user.id)) {
        return interaction.reply({ content: '🔒 This bot is private — owner only.', ...EPHEMERAL });
      }

      await handleCommand(interaction, player, client);
    } catch (err) {
      console.error(`[${botName}] interaction error:`, err);
      const msg = { content: `❌ ${err.message}`, ...EPHEMERAL };
      if (interaction.isRepliable()) {
        if (interaction.deferred || interaction.replied) interaction.editReply(msg).catch(() => {});
        else interaction.reply(msg).catch(() => {});
      }
    }
  });

  await client.login(token);
  return client;
}

// ── Autocomplete ─────────────────────────────────────────────────────────────
async function handleAutocomplete(interaction) {
  if (!isOwner(interaction.user.id)) return interaction.respond([]).catch(() => {});

  const focused = interaction.options.getFocused(true);
  const q = String(focused.value || '').toLowerCase();
  let choices = [];

  if (interaction.commandName === 'surah' && focused.name === 'name') {
    const suwar = await quran.getSuwar();
    choices = suwar
      .filter((s) => !q || String(s.number) === q || s.name.toLowerCase().includes(q))
      .slice(0, 25)
      .map((s) => ({ name: `${s.number} — ${s.name}`.slice(0, 100), value: String(s.number) }));
  } else if (interaction.commandName === 'surah' && focused.name === 'reciter') {
    const reciters = await quran.getReciters();
    choices = reciters
      .filter((r) => !q || r.name.toLowerCase().includes(q))
      .slice(0, 25)
      .map((r) => ({ name: r.name.slice(0, 100), value: String(r.id) }));
  }

  await interaction.respond(choices).catch(() => {});
}

// ── Helpers ──────────────────────────────────────────────────────────────────
async function getOwnerVoice(interaction) {
  const m = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
  return m?.voice?.channel || interaction.member?.voice?.channel || null;
}

function getBotVoiceChannel(guild) {
  return guild.members.me?.voice?.channel || null;
}

/**
 * Queue a track via DirectStreamExtractor and jump to it if something else is
 * already playing. Without the explicit jump, discord-player queues new tracks
 * *behind* the current one — fine for normal music, useless for a radio where
 * the user expects "switch station" to be instant.
 */
async function playStream(player, voiceChannel, url, metadata) {
  const guildId = voiceChannel.guild.id;

  const res = await player.play(voiceChannel, url, {
    searchEngine: DIRECT_ENGINE,
    nodeOptions: { ...NODE_OPTIONS, volume: STREAM_VOLUME, metadata },
  });

  const queue = player.nodes.get(guildId);
  if (queue) {
    queue.setMetadata({ ...(queue.metadata || {}), ...metadata });
    queue.node.setVolume(STREAM_VOLUME);
    if (res?.track && queue.currentTrack && queue.currentTrack.id !== res.track.id) {
      queue.node.jump(res.track);
    }
  }
  return res;
}

// ── Panel UI ─────────────────────────────────────────────────────────────────
function buildPanelEmbed(station, client) {
  // Description (inline bold labels) instead of two separate fields — gives
  // the compact "**Channel**: …\n**Channel ID**: 2" look the operator asked
  // for, identical to other public Quran bots.
  return new EmbedBuilder()
    .setTitle('QuranBot - Radio Control Panel')
    .setColor(0x2b5e3a)
    .setDescription(`**Channel**: ${station.name}\n**Channel ID**: ${station.id}`)
    .setThumbnail(client.user?.displayAvatarURL?.({ size: 256 }) ?? null)
    .setFooter({ text: '/radio stop' })
    .setTimestamp(new Date());
}

function buildPanelButtons(stationId) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`${PANEL_PREFIX}:prev:${stationId}`)
      .setLabel('Previous')
      .setEmoji('◀️')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`${PANEL_PREFIX}:next:${stationId}`)
      .setLabel('Next')
      .setEmoji('▶️')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`${PANEL_PREFIX}:search`)
      .setLabel('Search')
      .setEmoji('🔍')
      .setStyle(ButtonStyle.Success)
  );
}

/**
 * Sorted master list of stations (ascending by ID) for deterministic
 * Previous/Next stepping. We wrap around at the ends so the panel never gets
 * stuck on the first or last station.
 */
async function getStationsSorted() {
  const stations = await quran.getStations();
  return [...stations].sort((a, b) => a.id - b.id);
}

// ── List UI (paginated `/radio list`) ────────────────────────────────────────
function buildListEmbed(stations, page) {
  const totalPages = Math.max(1, Math.ceil(stations.length / STATIONS_PER_PAGE));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const start = safePage * STATIONS_PER_PAGE;
  const slice = stations.slice(start, start + STATIONS_PER_PAGE);
  // Format: "**1** — إذاعة إبراهيم الأخضر" — the bold ID matches the panel
  // header style and tells the user what to type into Search.
  const lines = slice.map((s) => `**${s.id}** — ${s.name}`);
  return new EmbedBuilder()
    .setTitle('Quran Radio Stations')
    .setColor(0x2b5e3a)
    .setDescription(lines.join('\n') || '(no stations)')
    .setFooter({ text: `Page ${safePage + 1} / ${totalPages} • ${stations.length} stations` });
}

function buildListButtons(page, totalPages) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`${LIST_PREFIX}:page:${Math.max(0, page - 1)}`)
      .setLabel('Previous')
      .setEmoji('◀️')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page <= 0),
    new ButtonBuilder()
      .setCustomId(`${LIST_PREFIX}:page:${Math.min(totalPages - 1, page + 1)}`)
      .setLabel('Next')
      .setEmoji('▶️')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(page >= totalPages - 1)
  );
}

async function handleListButton(interaction) {
  const parts = interaction.customId.split(':'); // ["radio-list", "page", "<n>"]
  const action = parts[1];
  if (action !== 'page') return;
  const requestedPage = Number(parts[2]) || 0;

  await interaction.deferUpdate();
  const stations = await getStationsSorted();
  if (!stations.length) {
    return interaction.editReply({ content: 'No stations available.', embeds: [], components: [] });
  }
  const totalPages = Math.max(1, Math.ceil(stations.length / STATIONS_PER_PAGE));
  const safePage = Math.max(0, Math.min(requestedPage, totalPages - 1));
  await interaction.editReply({
    embeds: [buildListEmbed(stations, safePage)],
    components: [buildListButtons(safePage, totalPages)],
  });
}

function stepStation(sorted, currentId, direction) {
  const idx = sorted.findIndex((s) => s.id === currentId);
  const len = sorted.length;
  if (idx === -1) return sorted[0];
  const next = (idx + direction + len) % len;
  return sorted[next];
}

async function pickDefaultStation() {
  const sorted = await getStationsSorted();
  return sorted[0] || null;
}

// ── Command Handler ──────────────────────────────────────────────────────────
async function handleCommand(interaction, player, client) {
  const name = interaction.commandName;
  const guildId = interaction.guild.id;
  const getQueue = () => player.nodes.get(guildId);

  if (name === 'radio') {
    const sub = interaction.options.getSubcommand();

    if (sub === 'start') {
      const chosen = interaction.options.getChannel('channel');
      const vc = chosen || (await getOwnerVoice(interaction));
      if (!vc) {
        return interaction.reply({
          content: 'Join a voice channel first, or pass `channel:` to pick one.',
          ...EPHEMERAL,
        });
      }
      if (vc.type !== ChannelType.GuildVoice && vc.type !== ChannelType.GuildStageVoice) {
        return interaction.reply({ content: 'Pick a *voice* channel.', ...EPHEMERAL });
      }

      let queue = getQueue();
      if (!queue) {
        queue = player.nodes.create(interaction.guild, {
          ...NODE_OPTIONS,
          metadata: { channel: interaction.channel },
        });
      } else {
        queue.setMetadata({ ...(queue.metadata || {}), channel: interaction.channel });
      }
      if (!queue.connection) await queue.connect(vc);
      else if (queue.channel?.id !== vc.id) await queue.connect(vc);

      return interaction.reply({ content: `✅ Joined **${vc.name}**.`, ...EPHEMERAL });
    }

    if (sub === 'dc') {
      const queue = getQueue();
      if (queue) queue.delete();
      const me = interaction.guild.members.me;
      if (me?.voice?.channel) await me.voice.disconnect().catch(() => {});
      return interaction.reply({ content: '👋 Disconnected.', ...EPHEMERAL });
    }

    if (sub === 'stop') {
      const queue = getQueue();
      if (!queue) return interaction.reply({ content: 'Nothing is playing.', ...EPHEMERAL });
      queue.node.stop();
      queue.tracks.clear();
      return interaction.reply({ content: '⏹️ Stopped.', ...EPHEMERAL });
    }

    if (sub === 'list') {
      await interaction.deferReply({ ...EPHEMERAL });
      const stations = await getStationsSorted();
      if (!stations.length) return interaction.editReply('No stations available.');
      const page = 0;
      const totalPages = Math.max(1, Math.ceil(stations.length / STATIONS_PER_PAGE));
      return interaction.editReply({
        embeds: [buildListEmbed(stations, page)],
        components: [buildListButtons(page, totalPages)],
      });
    }

    if (sub === 'switch') {
      const target = interaction.options.getChannel('channel', true);
      if (target.type !== ChannelType.GuildVoice && target.type !== ChannelType.GuildStageVoice) {
        return interaction.reply({ content: 'Pick a *voice* channel.', ...EPHEMERAL });
      }

      // Move via the native voice state — this teleports the bot without
      // dropping the voice connection. `queue.connect()` after /radio stop was
      // creating a brand-new connection that discord-player then tore down
      // because there was nothing in the queue.
      const me = interaction.guild.members.me;
      try {
        if (me?.voice?.channel) {
          await me.voice.setChannel(target);
        } else {
          let queue = getQueue();
          if (!queue) {
            queue = player.nodes.create(interaction.guild, {
              ...NODE_OPTIONS,
              metadata: { channel: interaction.channel },
            });
          }
          await queue.connect(target);
        }
      } catch (err) {
        return interaction.reply({
          content: `❌ Couldn't move to **${target.name}**: ${err.message}`,
          ...EPHEMERAL,
        });
      }

      // Keep discord-player's idea of the connection's channel in sync so a
      // later /radio stop / /radio panel doesn't think the bot is elsewhere.
      const queue = getQueue();
      if (queue) queue.setMetadata({ ...(queue.metadata || {}), channel: interaction.channel });

      return interaction.reply({ content: `🔀 Switched to **${target.name}**.`, ...EPHEMERAL });
    }

    if (sub === 'volume') {
      const queue = getQueue();
      if (!queue) return interaction.reply({ content: 'Nothing is playing.', ...EPHEMERAL });
      const level = interaction.options.getInteger('level', true);
      queue.node.setVolume(level);
      return interaction.reply({ content: `🔊 Volume set to **${level}**.`, ...EPHEMERAL });
    }

    if (sub === 'panel') {
      // The panel needs the bot to already be in a voice channel — otherwise
      // there's nowhere to start playing. We don't auto-join here because the
      // user might want to invoke /radio panel for a *different* channel than
      // the one they're currently in.
      const botVc = getBotVoiceChannel(interaction.guild);
      const userVc = await getOwnerVoice(interaction);
      const targetVc = botVc || userVc;
      if (!targetVc) {
        return interaction.reply({
          content: 'Run `/radio start` (or join a voice channel) before opening the panel.',
          ...EPHEMERAL,
        });
      }

      await interaction.deferReply({ ...EPHEMERAL });

      // If something's already playing, surface that station; otherwise start
      // the default. Either way the panel always reflects current state.
      const queue = getQueue();
      const currentId = queue?.metadata?.stationId;
      const station = (currentId != null && (await quran.getStationById(currentId)))
        || (await pickDefaultStation());
      if (!station) {
        return interaction.editReply('No stations available right now — API is down.');
      }

      // Only (re)stream if we aren't already playing this exact station — keeps
      // the audio uninterrupted when the user just wants to re-open the panel.
      const alreadyOnAir = currentId === station.id && queue?.node?.isPlaying?.();
      if (!alreadyOnAir) {
        const meta = {
          channel: interaction.channel,
          label: `📻 Quran Radio — ${station.name}`,
          stationId: station.id,
        };
        await playStream(player, targetVc, station.url, meta);
      }

      return interaction.editReply({
        embeds: [buildPanelEmbed(station, client)],
        components: [buildPanelButtons(station.id)],
      });
    }
  }

  if (name === 'surah') {
    const vc = await getOwnerVoice(interaction);
    if (!vc) return interaction.reply({ content: 'Join a voice channel first.', ...EPHEMERAL });
    await interaction.deferReply({ ...EPHEMERAL });

    const nameOpt = interaction.options.getString('name', true);
    const reciterOpt = interaction.options.getString('reciter');

    const surah = await quran.resolveSurahFreeText(nameOpt);
    if (!surah) return interaction.editReply('Surah not found — give a number (1-114) or a name.');

    let reciter = null;
    if (reciterOpt && /^-?\d+$/.test(reciterOpt)) {
      reciter = await quran.getReciterById(Number(reciterOpt));
    }
    if (!reciter) {
      reciter = await quran.resolveReciterFreeText(reciterOpt);
    }
    if (!reciter) {
      return interaction.editReply('No reciters available right now (API down). Try `/radio panel` instead.');
    }

    const url = quran.surahUrlFrom(reciter, surah.number);
    if (!url) {
      return interaction.editReply(
        `**${reciter.name}** has no audio for surah ${surah.number}. Try another reciter.`
      );
    }
    const label = `📖 Surah ${surah.number} — ${surah.name} · ${reciter.name}`;
    await playStream(player, vc, url, { channel: interaction.channel, label });
    return interaction.editReply(label);
  }
}

// ── Panel Button Handler ─────────────────────────────────────────────────────
async function handlePanelButton(interaction, player, client) {
  const parts = interaction.customId.split(':'); // ["radio-panel", action, currentId?]
  const action = parts[1];
  const currentId = parts[2] != null ? Number(parts[2]) : null;

  if (action === 'search') {
    const modal = new ModalBuilder()
      .setCustomId(SEARCH_MODAL_ID)
      .setTitle('Search a radio station')
      .addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder()
            .setCustomId(SEARCH_INPUT_ID)
            .setLabel('Station name or ID')
            .setStyle(TextInputStyle.Short)
            .setMinLength(1)
            .setMaxLength(80)
            .setRequired(true)
        )
      );
    return interaction.showModal(modal);
  }

  if (action !== 'prev' && action !== 'next') return;

  const botVc = getBotVoiceChannel(interaction.guild);
  const userVc = await getOwnerVoice(interaction);
  const targetVc = botVc || userVc;
  if (!targetVc) {
    return interaction.reply({
      content: 'Bot is not connected — run `/radio start` first.',
      ...EPHEMERAL,
    });
  }

  await interaction.deferUpdate();

  const sorted = await getStationsSorted();
  if (!sorted.length) {
    return interaction.followUp({ content: 'No stations available.', ...EPHEMERAL });
  }
  const next = stepStation(sorted, currentId ?? sorted[0].id, action === 'next' ? 1 : -1);

  const meta = {
    channel: interaction.channel,
    label: `📻 Quran Radio — ${next.name}`,
    stationId: next.id,
  };
  await playStream(player, targetVc, next.url, meta);

  await interaction.editReply({
    embeds: [buildPanelEmbed(next, client)],
    components: [buildPanelButtons(next.id)],
  });
}

// ── Search Modal Handler ─────────────────────────────────────────────────────
async function handleSearchModal(interaction, player, client) {
  const raw = interaction.fields.getTextInputValue(SEARCH_INPUT_ID).trim();
  if (!raw) return interaction.reply({ content: 'Empty search.', ...EPHEMERAL });

  const botVc = getBotVoiceChannel(interaction.guild);
  const userVc = await getOwnerVoice(interaction);
  const targetVc = botVc || userVc;
  if (!targetVc) {
    return interaction.reply({
      content: 'Bot is not connected — run `/radio start` first.',
      ...EPHEMERAL,
    });
  }

  await interaction.deferUpdate();

  // Search matches Arabic name AND English alias, so "alafasy" and "العفاسي"
  // both resolve to the same station. ID is tried first for unambiguous picks
  // (e.g. operator pastes 79 from a previous panel).
  const stations = await quran.getStations();
  let match = null;
  if (/^-?\d+$/.test(raw)) match = stations.find((s) => s.id === Number(raw));
  if (!match) {
    const q = raw.toLowerCase();
    const haystack = (s) => `${s.name}\n${s.nameEn || ''}`.toLowerCase();
    match = stations.find((s) => s.name.toLowerCase() === q || (s.nameEn || '').toLowerCase() === q)
      || stations.find((s) => haystack(s).split('\n').some((n) => n.startsWith(q)))
      || stations.find((s) => haystack(s).includes(q));
  }
  if (!match) {
    return interaction.followUp({ content: `No station matches **${raw}**.`, ...EPHEMERAL });
  }

  const meta = {
    channel: interaction.channel,
    label: `📻 Quran Radio — ${match.name}`,
    stationId: match.id,
  };
  await playStream(player, targetVc, match.url, meta);

  await interaction.editReply({
    embeds: [buildPanelEmbed(match, client)],
    components: [buildPanelButtons(match.id)],
  });
}

module.exports = createRadioBot;
