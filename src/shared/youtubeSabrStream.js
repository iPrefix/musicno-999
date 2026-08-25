/**
 * YouTube SABR + PoToken streaming for datacenter hosts.
 * Mirrors discord-player-youtubei's ServerAbrStream path (the one that works when
 * direct googlevideo URLs are blocked). Used when adaptive streaming returns empty.
 */
require('discord-player-youtubei');
const { PassThrough } = require('node:stream');
const { JSDOM } = require('jsdom');
const { createCanvas, ImageData } = require('@napi-rs/canvas');
const { BG, buildURL, GOOG_API_KEY, USER_AGENT } = require('bgutils-js');
const { SabrStream } = require('googlevideo/sabr-stream');
const { buildSabrFormat, EnabledTrackTypes } = require('googlevideo/utils');
const { YTNodes, Constants } = require('youtubei.js');
const { extractYoutubeVideoId, streamNodeThroughFfmpeg } = require('./youtubeCreateStreamUrl');
const { botGuardMutex, sabrStartMutex } = require('./asyncMutex');

const YOUTUBE_REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo';
const SABR_OPTIONS = {
  audioQuality: 'AUDIO_QUALITY_MEDIUM',
  enabledTrackTypes: EnabledTrackTypes.AUDIO_ONLY,
  // Fail fast — Cybrancee kills the session anyway; long retries = long silence.
  maxRetries: 2,
  stallDetectionMs: 12_000,
};

let domWindow;
let initializationPromise = null;
let botguardClient;
let webPoMinter;
let activeScriptId = null;
let canvasPatched = false;

function patchCanvasSupport(window) {
  if (canvasPatched) return;
  const HTMLCanvasElement = window.HTMLCanvasElement;
  if (!HTMLCanvasElement) return;
  Object.defineProperty(HTMLCanvasElement.prototype, '_napiCanvasState', {
    configurable: true,
    enumerable: false,
    writable: true,
    value: null,
  });
  HTMLCanvasElement.prototype.getContext = function getContext(type, options) {
    if (type !== '2d') return null;
    const width = Number.isFinite(this.width) && this.width > 0 ? this.width : 300;
    const height = Number.isFinite(this.height) && this.height > 0 ? this.height : 150;
    const state = this._napiCanvasState || {};
    if (!state.canvas) state.canvas = createCanvas(width, height);
    else if (state.canvas.width !== width || state.canvas.height !== height) {
      state.canvas.width = width;
      state.canvas.height = height;
    }
    state.context = state.canvas.getContext('2d', options);
    this._napiCanvasState = state;
    return state.context;
  };
  HTMLCanvasElement.prototype.toDataURL = function toDataURL(...args) {
    if (!this._napiCanvasState?.canvas) {
      this._napiCanvasState = {
        canvas: createCanvas(
          Number.isFinite(this.width) && this.width > 0 ? this.width : 300,
          Number.isFinite(this.height) && this.height > 0 ? this.height : 150,
        ),
        context: null,
      };
    }
    return this._napiCanvasState.canvas.toDataURL(...args);
  };
  if (!window.ImageData) window.ImageData = ImageData;
  if (!Reflect.has(globalThis, 'ImageData')) {
    Object.defineProperty(globalThis, 'ImageData', {
      configurable: true,
      enumerable: false,
      writable: true,
      value: ImageData,
    });
  }
  canvasPatched = true;
}

function ensureDomEnvironment(userAgent) {
  if (domWindow) return domWindow;
  domWindow = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', {
    url: 'https://www.youtube.com/',
    referrer: 'https://www.youtube.com/',
    userAgent,
  }).window;
  for (const [key, value] of Object.entries({
    window: domWindow,
    document: domWindow.document,
    location: domWindow.location,
    origin: domWindow.origin,
    navigator: domWindow.navigator,
    HTMLElement: domWindow.HTMLElement,
    atob: domWindow.atob,
    btoa: domWindow.btoa,
    crypto: domWindow.crypto,
    performance: domWindow.performance,
  })) {
    if (!Reflect.has(globalThis, key)) {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        enumerable: false,
        writable: true,
        value,
      });
    }
  }
  if (!Reflect.has(globalThis, 'self')) {
    Object.defineProperty(globalThis, 'self', {
      configurable: true,
      enumerable: false,
      writable: true,
      value: globalThis,
    });
  }
  patchCanvasSupport(domWindow);
  return domWindow;
}

function resetBotGuardState() {
  try {
    botguardClient?.shutdown?.();
  } catch {
    /* ignore */
  }
  if (activeScriptId && domWindow?.document) {
    domWindow.document.getElementById(activeScriptId)?.remove();
  }
  botguardClient = undefined;
  webPoMinter = undefined;
  activeScriptId = null;
  initializationPromise = null;
}

async function initializeBotGuard(innertube, { forceRefresh } = {}) {
  if (forceRefresh) resetBotGuardState();
  if (webPoMinter) return webPoMinter;
  if (initializationPromise) return initializationPromise;

  const userAgent = innertube.session.context.client.userAgent || USER_AGENT;
  ensureDomEnvironment(userAgent);

  initializationPromise = (async () => {
    const challenge = (await innertube.getAttestationChallenge('ENGAGEMENT_TYPE_UNBOUND'))?.bg_challenge;
    if (!challenge) throw new Error('Failed to retrieve BotGuard challenge.');

    const interpreterUrl =
      challenge.interpreter_url?.private_do_not_access_or_else_trusted_resource_url_wrapped_value;
    if (!interpreterUrl) throw new Error('BotGuard challenge did not provide an interpreter URL.');

    if (!domWindow.document.getElementById(interpreterUrl)) {
      const interpreterJavascript = await (
        await fetch(`https:${interpreterUrl}`, { headers: { 'user-agent': userAgent } })
      ).text();
      if (!interpreterJavascript) throw new Error('Failed to download BotGuard interpreter script.');
      const script = domWindow.document.createElement('script');
      script.type = 'text/javascript';
      script.id = interpreterUrl;
      script.textContent = interpreterJavascript;
      domWindow.document.head.appendChild(script);
      activeScriptId = script.id;
      new domWindow.Function(interpreterJavascript).call(domWindow);
    }

    botguardClient = await BG.BotGuardClient.create({
      program: challenge.program,
      globalName: challenge.global_name,
      globalObj: globalThis,
    });

    const webPoSignalOutput = [];
    const botguardSnapshot = await botguardClient.snapshot({ webPoSignalOutput });
    const integrityToken = (
      await (
        await fetch(buildURL('GenerateIT', true), {
          method: 'POST',
          headers: {
            'content-type': 'application/json+protobuf',
            'x-goog-api-key': GOOG_API_KEY,
            'x-user-agent': 'grpc-web-javascript/0.1',
            'user-agent': userAgent,
          },
          body: JSON.stringify([YOUTUBE_REQUEST_KEY, botguardSnapshot]),
        })
      ).json()
    )?.[0];

    if (typeof integrityToken !== 'string') {
      throw new Error('BotGuard integrity token generation failed.');
    }

    webPoMinter = await BG.WebPoMinter.create({ integrityToken }, webPoSignalOutput);
    return webPoMinter;
  })()
    .catch((error) => {
      resetBotGuardState();
      throw error;
    })
    .finally(() => {
      initializationPromise = null;
    });

  return initializationPromise;
}

async function getWebPoMinter(innertube, options = {}) {
  return botGuardMutex.runExclusive(async () => {
    const minter = await initializeBotGuard(innertube, options);
    return {
      generatePlaceholder(binding) {
        if (!binding) throw new Error('Content binding is required to mint a WebPo Token');
        return BG.PoToken.generateColdStartToken(binding);
      },
      async mint(binding) {
        if (!binding) throw new Error('Content binding is required to mint a WebPo Token');
        return minter.mintAsWebsafeString(binding);
      },
    };
  });
}

function toNodeReadable(webStream) {
  const nodeStream = new PassThrough();
  const reader = webStream.getReader();
  (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          if (!nodeStream.write(Buffer.from(value))) {
            await new Promise((res) => nodeStream.once('drain', res));
          }
        }
      }
      if (!nodeStream.destroyed) nodeStream.end();
    } catch (err) {
      if (!nodeStream.destroyed) nodeStream.destroy(err);
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        /* ignore */
      }
    }
  })().catch((err) => {
    if (!nodeStream.destroyed) nodeStream.destroy(err);
  });
  return nodeStream;
}

async function ensureYoutubePlayer(innertube, videoId) {
  if (!innertube.session.player) {
    await innertube.getBasicInfo(videoId).catch(() => {});
  }
  if (!innertube.session.player) {
    throw new Error('YouTube player JS unavailable (retrieve_player failed on this host)');
  }
}

async function decipherStreamingUrl(innertube, rawUrl) {
  if (rawUrl == null || rawUrl === '') return null;
  if (!innertube.session.player) {
    throw new Error('No YouTube player available for URL decipher');
  }
  try {
    return await innertube.session.player.decipher(rawUrl);
  } catch (err) {
    if (typeof rawUrl === 'string' && rawUrl.startsWith('http')) {
      return rawUrl;
    }
    throw err;
  }
}

async function startSabrFromConfig(innertube, videoId, botName, config) {
  const {
    serverAbrStreamingUrl,
    videoPlaybackUstreamerConfig,
    sabrFormats,
    poToken,
    rawOnly,
    sessionMode,
    resumeState,
    seekToMs,
    durationMs,
  } = config;
  const serverAbrStream = new SabrStream({
    fetch: innertube.session.http.fetch_function,
    formats: sabrFormats,
    serverAbrStreamingUrl,
    videoPlaybackUstreamerConfig,
    poToken,
    durationMs: durationMs > 0 ? durationMs : undefined,
    clientInfo: {
      clientName: parseInt(Constants.CLIENT_NAME_IDS[innertube.session.context.client.clientName]),
      clientVersion: innertube.session.context.client.clientVersion,
    },
  });
  if (durationMs > 0) {
    try {
      serverAbrStream.setDurationMs(durationMs);
    } catch {
      /* ignore */
    }
  }

  // Force ABR timeline to continue from seekToMs. A fresh session's
  // getTotalDownloadedDuration() is relative to this session (starts at 0),
  // so we offset it: absoluteTime = seekMs + sessionRelativeMs.
  const seekMs = Math.max(0, Number(seekToMs) || 0);
  if (seekMs > 0 && typeof serverAbrStream.fetchAndProcessSegments === 'function') {
    const origFetch = serverAbrStream.fetchAndProcessSegments.bind(serverAbrStream);
    serverAbrStream.fetchAndProcessSegments = async (abrState, audioFormat, videoFormat) => {
      const relativeMs = parseInt(abrState.playerTimeMs, 10) || 0;
      abrState.playerTimeMs = String(seekMs + relativeMs);
      return origFetch(abrState, audioFormat, videoFormat);
    };
    console.log(`[${botName}] SABR seeking to ${seekMs}ms for ${videoId}`);
  }

  // googlevideo's SabrStream.start() does:
  //   this.setupStreamingProcess(...).then();
  // with NO .catch(). Mid-song failures (PoToken / "No media parts") then become
  // unhandled rejections and crash the whole Node process on Cybrancee.
  // Wrap the background loop so errors only end this track's stream.
  const setupFn = serverAbrStream.setupStreamingProcess.bind(serverAbrStream);
  serverAbrStream.setupStreamingProcess = (...args) =>
    setupFn(...args).catch((err) => {
      const msg = err?.message || String(err);
      console.warn(`[${botName}] SABR stream ended early: ${msg}`);
    });

  let protectionFailureCount = 0;
  let lastStatus = null;
  serverAbrStream.on('streamProtectionStatusUpdate', async (statusUpdate) => {
    try {
      if (statusUpdate.status !== lastStatus) lastStatus = statusUpdate.status;
      if (statusUpdate.status === 2) {
        protectionFailureCount = Math.min(protectionFailureCount + 1, 10);
        try {
          const rotationMinter = await getWebPoMinter(innertube, {
            forceRefresh: protectionFailureCount >= 3,
          });
          serverAbrStream.setPoToken(rotationMinter.generatePlaceholder(videoId));
          serverAbrStream.setPoToken(await rotationMinter.mint(videoId));
        } catch (err) {
          if (protectionFailureCount === 1 || protectionFailureCount % 5 === 0) {
            console.warn(`[${botName}] SABR PoToken rotation failed:`, err.message);
          }
        }
      } else if (statusUpdate.status === 3) {
        console.warn(`[${botName}] SABR stream protection rejected token — resetting BotGuard`);
        resetBotGuardState();
      } else {
        protectionFailureCount = 0;
      }
    } catch (err) {
      console.warn(`[${botName}] SABR protection handler error:`, err?.message || err);
    }
  });

  const startOpts = { ...SABR_OPTIONS };
  // Only use full state restore when explicitly provided AND no seekToMs
  // (seek path must start fresh formats + inject playerTimeMs).
  if (!seekMs && resumeState && typeof resumeState === 'object') {
    startOpts.state = resumeState;
    console.log(
      `[${botName}] SABR resuming state at playerTimeMs=${resumeState.playerTimeMs || 0} for ${videoId}`,
    );
  }

  const { audioStream } = await serverAbrStream.start(startOpts);
  console.log(`[${botName}] SABR stream started for ${videoId}`);
  const nodeStream = toNodeReadable(audioStream);
  const getState = () => {
    try {
      return serverAbrStream.getState();
    } catch {
      return null;
    }
  };
  const abort = () => {
    try {
      serverAbrStream.abort?.();
    } catch {
      /* ignore */
    }
  };
  nodeStream.on('close', abort);

  if (sessionMode) {
    return {
      nodeStream,
      getState,
      abort,
      durationMs: durationMs || 0,
      videoId,
    };
  }
  if (rawOnly) {
    return nodeStream;
  }
  return streamNodeThroughFfmpeg(nodeStream, { prebufferSeconds: 4 });
}

/**
 * @returns {Promise<import('node:stream').Readable>}
 */
async function createYoutubeSabrStream(innertube, trackUrl, botName) {
  // One SABR start at a time across the fleet — concurrent BotGuard/APF kills streams.
  return sabrStartMutex.runExclusive(() =>
    createYoutubeSabrStreamUnlocked(innertube, trackUrl, botName, { rawOnly: false }),
  );
}

/**
 * Raw SABR bytes (no FFmpeg) — for full download-to-disk before play.
 * @returns {Promise<import('node:stream').Readable>}
 */
async function createYoutubeSabrRawStream(innertube, trackUrl, botName) {
  return sabrStartMutex.runExclusive(() =>
    createYoutubeSabrStreamUnlocked(innertube, trackUrl, botName, { rawOnly: true }),
  );
}

/**
 * SABR session handle (raw webm + getState) for resilient multi-session playback.
 * @returns {Promise<{ nodeStream: import('node:stream').Readable, getState: Function, abort: Function, durationMs: number, videoId: string }>}
 */
async function createYoutubeSabrSession(innertube, trackUrl, botName, opts = {}) {
  return sabrStartMutex.runExclusive(async () => {
    if (opts.forceBotGuardRefresh) {
      resetBotGuardState();
    }
    return createYoutubeSabrStreamUnlocked(innertube, trackUrl, botName, {
      sessionMode: true,
      seekToMs: opts.seekToMs || 0,
      preferClient: opts.preferClient || null,
      forceBotGuardRefresh: Boolean(opts.forceBotGuardRefresh),
      resumeState: null,
    });
  });
}

/**
 * @returns {Promise<import('node:stream').Readable>}
 */
async function createYoutubeSabrStreamUnlocked(innertube, trackUrl, botName, opts = {}) {
  const rawOnly = Boolean(opts.rawOnly);
  const sessionMode = Boolean(opts.sessionMode);
  const resumeState = opts.resumeState || null;
  const seekToMs = Math.max(0, Number(opts.seekToMs) || 0);
  const preferClient = opts.preferClient || null;
  const videoId = extractYoutubeVideoId(trackUrl);
  if (!videoId) throw new Error('Invalid YouTube URL for SABR: ' + trackUrl);

  await ensureYoutubePlayer(innertube, videoId);

  let accountInfo = null;
  try {
    accountInfo = await innertube.account.getInfo();
  } catch {
    /* logged-out / cookieless is OK */
  }

  const dataSyncId =
    accountInfo?.contents?.contents?.[0]?.endpoint?.payload?.supportedTokens?.[2]?.datasyncIdToken
      ?.datasyncIdToken ?? innertube.session.context.client.visitorData;

  const minter = await getWebPoMinter(innertube, {
    forceRefresh: Boolean(opts.forceBotGuardRefresh) || seekToMs > 30_000,
  });
  const contentPoToken = await minter.mint(videoId);
  const poToken = await minter.mint(dataSyncId);

  // Rotate clients across resilient sessions — mid-track seeks often need a fresh ABR URL shape.
  const infoClients = ['WEB', 'MWEB', 'ANDROID_VR', 'ANDROID', 'TV'];
  const orderedClients = preferClient
    ? [preferClient, ...infoClients.filter((c) => c !== preferClient)]
    : infoClients;
  let metadata = null;
  for (const client of orderedClients) {
    const info = await innertube.getBasicInfo(videoId, { client }).catch(() => null);
    const uCfg =
      info?.player_config?.media_common_config?.media_ustreamer_request_config
        ?.video_playback_ustreamer_config;
    if (info?.streaming_data?.server_abr_streaming_url && uCfg && info.streaming_data.adaptive_formats?.length) {
      metadata = info;
      break;
    }
    if (!metadata && info?.streaming_data) metadata = info;
  }
  if (!metadata) {
    metadata = await innertube.getBasicInfo(videoId);
  }

  const durationSec =
    Number(metadata?.basic_info?.duration) ||
    Number(metadata?.basic_info?.duration_seconds) ||
    0;
  const durationMs = durationSec > 0 ? Math.round(durationSec * 1000) : 0;

  const rawSabrUrl = metadata.streaming_data?.server_abr_streaming_url;
  const uStreamConfig =
    metadata.player_config?.media_common_config?.media_ustreamer_request_config
      ?.video_playback_ustreamer_config;
  const sabrFromInfo = metadata.streaming_data?.adaptive_formats?.map(buildSabrFormat) || [];

  const cfgBase = { rawOnly, sessionMode, resumeState, seekToMs, durationMs, poToken };

  if (rawSabrUrl && uStreamConfig && sabrFromInfo.length) {
    const serverAbrStreamingUrl = await decipherStreamingUrl(innertube, rawSabrUrl);
    if (serverAbrStreamingUrl) {
      return startSabrFromConfig(innertube, videoId, botName, {
        serverAbrStreamingUrl,
        videoPlaybackUstreamerConfig: uStreamConfig,
        sabrFormats: sabrFromInfo,
        ...cfgBase,
      });
    }
  }

  const playerResponse = await new YTNodes.NavigationEndpoint({
    watchEndpoint: { videoId },
  }).call(innertube.actions, {
    playbackContext: {
      contentPlaybackContext: {
        vis: 0,
        splay: false,
        lactMilliseconds: '-1',
        signatureTimestamp: innertube.session.player?.signature_timestamp,
      },
    },
    contentCheckOk: true,
    racyCheckOk: true,
    serviceIntegrityDimensions: { poToken: contentPoToken },
    parse: true,
  });

  const serverAbrStreamingUrl = await decipherStreamingUrl(
    innertube,
    playerResponse.streaming_data?.server_abr_streaming_url,
  );
  const videoPlaybackUstreamerConfig =
    playerResponse.player_config?.media_common_config?.media_ustreamer_request_config
      ?.video_playback_ustreamer_config;

  if (!videoPlaybackUstreamerConfig) throw new Error('SABR ustreamerConfig not found');
  if (!serverAbrStreamingUrl) throw new Error('SABR serverAbrStreamingUrl not found');

  const sabrFormats =
    playerResponse.streaming_data?.adaptive_formats?.map(buildSabrFormat) || [];

  return startSabrFromConfig(innertube, videoId, botName, {
    serverAbrStreamingUrl,
    videoPlaybackUstreamerConfig,
    sabrFormats,
    ...cfgBase,
  });
}

module.exports = {
  createYoutubeSabrStream,
  createYoutubeSabrRawStream,
  createYoutubeSabrSession,
  resetBotGuardState,
  getWebPoMinter,
  ensureYoutubePlayer,
};
