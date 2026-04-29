const { Client, GatewayIntentBits } = require('discord.js');
const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  entersState,
  VoiceConnectionStatus,
} = require('@discordjs/voice');
const ffmpegPath = require('ffmpeg-static');
const prism = require('prism-media');
const fs = require('node:fs');
const path = require('node:path');
const util = require('node:util');
const crypto = require('node:crypto');
require('./load-env');
const activeSessions = new Map();
const recentJoins = new Map();
const standbyReconnectTimers = new Map();
const guildPlaybackQueues = new Map();
const guildPlaybackActive = new Set();
const pendingLeaveEvents = new Map();

const logFilePath = path.join(__dirname, 'bot.log');
const defaultAudioFilePath = path.join(__dirname, 'join-test.mp3');
const soundsConfigPath = path.join(__dirname, 'sounds.json');
const soundUsersConfigPath = path.join(__dirname, 'sound-users.json');
const standbyChannelsConfigPath = path.join(__dirname, 'standby-channels.json');
const rejoinCooldownMs = 60000;
const supportedSoundEvents = ['join', 'leave'];
const standbyHealthcheckMs = 30000;
const leaveSoundDelayMs = 1500;

const discordToken = process.env.DISCORD_TOKEN || process.env.TOKEN;

function loadSoundsConfig() {
  let defaultJoinSoundFiles = [path.basename(defaultAudioFilePath)];
  let defaultLeaveSoundFiles = [];
  const userSoundMap = {};

  if (fs.existsSync(soundsConfigPath)) {
    try {
      const parsedConfig = JSON.parse(fs.readFileSync(soundsConfigPath, 'utf8'));
      const configuredDefaultJoinSounds = Array.isArray(parsedConfig.defaultJoinSounds)
        ? parsedConfig.defaultJoinSounds
            .filter((sound) => sound?.file && sound.active !== false)
            .slice(0, 5)
            .map((sound) => sound.file)
        : Array.isArray(parsedConfig.defaultSounds)
        ? parsedConfig.defaultSounds
            .filter((sound) => sound?.file && sound.active !== false)
            .slice(0, 5)
            .map((sound) => sound.file)
        : [];
      const configuredDefaultLeaveSounds = Array.isArray(parsedConfig.defaultLeaveSounds)
        ? parsedConfig.defaultLeaveSounds
            .filter((sound) => sound?.file && sound.active !== false)
            .slice(0, 5)
            .map((sound) => sound.file)
        : [];

      if (configuredDefaultJoinSounds.length > 0) {
        defaultJoinSoundFiles = configuredDefaultJoinSounds;
      } else if (parsedConfig.default) {
        defaultJoinSoundFiles = [parsedConfig.default];
      }

      if (configuredDefaultLeaveSounds.length > 0) {
        defaultLeaveSoundFiles = configuredDefaultLeaveSounds;
      }

      for (const [userId, soundFile] of Object.entries(parsedConfig.users || {})) {
        userSoundMap[userId] = {
          join: [soundFile],
          leave: [],
        };
      }
    } catch (error) {
      logError('SOUNDS CONFIG ERROR:', error);
    }
  }

  if (fs.existsSync(soundUsersConfigPath)) {
    try {
      const parsedConfig = JSON.parse(fs.readFileSync(soundUsersConfigPath, 'utf8'));

      for (const person of parsedConfig.people || []) {
        if (!person?.discordUserId) {
          continue;
        }

        const configuredJoinSounds = Array.isArray(person.joinSounds)
          ? person.joinSounds
          : Array.isArray(person.sounds)
          ? person.sounds
          : person.soundFile
            ? [{ file: person.soundFile, active: true }]
            : [];
        const configuredLeaveSounds = Array.isArray(person.leaveSounds)
          ? person.leaveSounds
          : person.leaveSoundFile
            ? [{ file: person.leaveSoundFile, active: true }]
            : [];

        const activeJoinFiles = configuredJoinSounds
          .filter((sound) => sound?.file && sound.active !== false)
          .slice(0, 5)
          .map((sound) => sound.file);
        const activeLeaveFiles = configuredLeaveSounds
          .filter((sound) => sound?.file && sound.active !== false)
          .slice(0, 5)
          .map((sound) => sound.file);

        if (activeJoinFiles.length > 0 || activeLeaveFiles.length > 0) {
          userSoundMap[person.discordUserId] = {
            join: activeJoinFiles,
            leave: activeLeaveFiles,
          };
        }
      }
    } catch (error) {
      logError('SOUND USERS CONFIG ERROR:', error);
    }
  }

  return {
    default: {
      join: defaultJoinSoundFiles,
      leave: defaultLeaveSoundFiles,
    },
    users: userSoundMap,
  };
}

function loadStandbyChannelsConfig() {
  if (!fs.existsSync(standbyChannelsConfigPath)) {
    return { guilds: {} };
  }

  try {
    const parsedConfig = JSON.parse(fs.readFileSync(standbyChannelsConfigPath, 'utf8'));
    return {
      guilds: parsedConfig.guilds || {},
    };
  } catch (error) {
    logError('STANDBY CHANNELS CONFIG ERROR:', error);
    return { guilds: {} };
  }
}

function loadSoundUsersConfig() {
  if (!fs.existsSync(soundUsersConfigPath)) {
    return { people: [] };
  }

  try {
    const parsedConfig = JSON.parse(fs.readFileSync(soundUsersConfigPath, 'utf8'));
    return {
      people: Array.isArray(parsedConfig.people) ? parsedConfig.people : [],
    };
  } catch (error) {
    logError('SOUND USERS FILE READ ERROR:', error);
    return { people: [] };
  }
}

function saveSoundUsersConfig(config) {
  fs.writeFileSync(soundUsersConfigPath, JSON.stringify(config, null, 2));
}

function sanitizeName(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'user';
}

function generateManageKey(name) {
  return `${sanitizeName(name)}-${crypto.randomBytes(4).toString('hex')}`;
}

function ensureMemberSoundProfile(member) {
  const config = loadSoundUsersConfig();
  const existingPerson = config.people.find((person) => person.discordUserId === member.user.id);

  if (existingPerson) {
    return existingPerson;
  }

  const name = member.displayName || member.user.globalName || member.user.username || member.user.tag;
  const newPerson = {
    name,
    discordUserId: member.user.id,
    manageKey: generateManageKey(name),
    joinSounds: [],
    leaveSounds: [],
  };

  config.people.push(newPerson);
  saveSoundUsersConfig(config);
  log(`Created sound profile for ${member.user.tag} with auto-generated key.`);
  return newPerson;
}

function resolveAudioFilePath(userId, soundEvent = 'join') {
  const soundsConfig = loadSoundsConfig();
  const configuredFiles =
    soundsConfig.users[userId]?.[soundEvent] || soundsConfig.default[soundEvent] || [];
  const fallbackFiles = soundsConfig.default.join;
  const availableFiles = configuredFiles.length > 0 ? configuredFiles : fallbackFiles;
  const configuredFile =
    availableFiles[Math.floor(Math.random() * availableFiles.length)] || fallbackFiles[0];
  return path.resolve(__dirname, configuredFile);
}

async function playMemberSound(channel, member, soundEvent) {
  const cooldownKey = `${channel.guild.id}:${member.user.id}:${soundEvent}`;
  const lastJoinAt = recentJoins.get(cooldownKey);

  if (lastJoinAt && Date.now() - lastJoinAt < rejoinCooldownMs) {
    log(
      `Ignoring ${soundEvent} for ${member.user.tag}; cooldown active for ${Math.ceil((rejoinCooldownMs - (Date.now() - lastJoinAt)) / 1000)} more second(s).`,
    );
    return;
  }

  recentJoins.set(cooldownKey, Date.now());

  enqueueGuildPlayback(channel.guild.id, {
    channel,
    member,
    soundEvent,
  });
}

function enqueueGuildPlayback(guildId, item) {
  const queue = guildPlaybackQueues.get(guildId) || [];
  queue.push(item);
  guildPlaybackQueues.set(guildId, queue);

  if (!guildPlaybackActive.has(guildId)) {
    void processGuildPlaybackQueue(guildId);
  }
}

async function processGuildPlaybackQueue(guildId) {
  if (guildPlaybackActive.has(guildId)) {
    return;
  }

  guildPlaybackActive.add(guildId);

  try {
    const queue = guildPlaybackQueues.get(guildId) || [];

    while (queue.length > 0) {
      const item = queue.shift();

      try {
        await playQueuedSound(item.channel, item.member, item.soundEvent);
      } catch (error) {
        logError('QUEUED VOICE ERROR:', error);
        destroyVoiceSession(guildId, { scheduleReconnect: true, guild: item.channel.guild });
      }
    }
  } finally {
    guildPlaybackQueues.delete(guildId);
    guildPlaybackActive.delete(guildId);
  }
}

async function playQueuedSound(channel, member, soundEvent) {
  const audioFilePath = resolveAudioFilePath(member.user.id, soundEvent);
  log(`Playing ${soundEvent} sound in ${channel.name} for ${member.user.tag}`);

  if (!fs.existsSync(audioFilePath)) {
    throw new Error(`Audio file not found: ${audioFilePath}`);
  }

  const { player } = await ensureVoiceSession(channel);

  const resource = createAudioResource(
    new prism.FFmpeg({
      command: ffmpegPath,
      args: [
        '-analyzeduration',
        '0',
        '-loglevel',
        '0',
        '-vn',
        '-i',
        audioFilePath,
        '-f',
        's16le',
        '-ar',
        '48000',
        '-ac',
        '2',
      ],
    }),
    {
      inputType: StreamType.Raw,
    },
  );

  player.play(resource);
  log(`Playback started (${soundEvent}): ${path.basename(audioFilePath)}`);
  await entersState(player, AudioPlayerStatus.Playing, 10000);
  await entersState(player, AudioPlayerStatus.Idle, 60000);
  log(`Playback finished (${soundEvent}).`);
}

function writeLog(level, args) {
  const message = util.format(...args);
  const line = `[${new Date().toISOString()}] [${level}] ${message}`;
  fs.appendFileSync(logFilePath, `${line}\n`);
}

function log(...args) {
  writeLog('INFO', args);
}

function logError(...args) {
  writeLog('ERROR', args);
}

function clearGuildPlaybackQueue(guildId) {
  guildPlaybackQueues.delete(guildId);
  guildPlaybackActive.delete(guildId);
}

function destroyVoiceSession(guildId, { scheduleReconnect = false, guild = null } = {}) {
  const session = activeSessions.get(guildId);

  if (session) {
    try {
      session.player.stop(true);
    } catch {}

    try {
      session.connection.removeAllListeners('error');
      session.connection.removeAllListeners('stateChange');
      session.connection.destroy();
    } catch {}

    activeSessions.delete(guildId);
  }

  clearGuildPlaybackQueue(guildId);

  if (scheduleReconnect && guild) {
    scheduleStandbyReconnect(guild);
  }
}

async function resolvePreferredVoiceChannel(guild) {
  const standbyChannelsConfig = loadStandbyChannelsConfig();
  const configuredChannelId = standbyChannelsConfig.guilds[guild.id];

  if (configuredChannelId) {
    const configuredChannel = await client.channels.fetch(configuredChannelId).catch(() => null);
    if (configuredChannel?.isVoiceBased() && configuredChannel.guild?.id === guild.id) {
      return configuredChannel;
    }
  }

  const channels = await guild.channels.fetch();
  return channels.find(
    (channel) => channel?.isVoiceBased() && channel.name.toLowerCase() === 'general',
  ) ?? null;
}

async function ensureVoiceSession(channel) {
  const sessionKey = channel.guild.id;
  let session = activeSessions.get(sessionKey);

  if (session && session.channelId === channel.id) {
    try {
      if (session.connection.state.status !== VoiceConnectionStatus.Ready) {
        await entersState(session.connection, VoiceConnectionStatus.Ready, 15000);
      }

      return session;
    } catch (error) {
      logError(`VOICE SESSION READY ERROR for ${channel.guild.name}:`, error);
      destroyVoiceSession(sessionKey);
      session = null;
    }
  }

  if (session) {
    destroyVoiceSession(sessionKey);
  }

  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId: channel.guild.id,
    adapterCreator: channel.guild.voiceAdapterCreator,
    selfDeaf: false,
  });

  connection.on('error', (error) => {
    logError('VOICE CONNECTION ERROR:', error);
  });

  connection.on('stateChange', (_oldState, newState) => {
    if (newState.status === VoiceConnectionStatus.Destroyed) {
      destroyVoiceSession(sessionKey, { scheduleReconnect: true, guild: channel.guild });
      return;
    }

    if (newState.status === VoiceConnectionStatus.Disconnected) {
      destroyVoiceSession(sessionKey, { scheduleReconnect: true, guild: channel.guild });
    }
  });

  try {
    await entersState(connection, VoiceConnectionStatus.Ready, 15000);
  } catch (error) {
    destroyVoiceSession(sessionKey);
    throw error;
  }

  log(`Bot connected to voice channel ${channel.name}.`);

  const player = createAudioPlayer({
    behaviors: {
      noSubscriber: NoSubscriberBehavior.Pause,
    },
  });

  player.on('error', (error) => {
    logError('AUDIO PLAYER ERROR:', error);
  });

  connection.subscribe(player);

  session = {
    channelId: channel.id,
    connection,
    player,
  };
  activeSessions.set(sessionKey, session);
  return session;
}

function scheduleStandbyReconnect(guild) {
  if (standbyReconnectTimers.has(guild.id)) {
    return;
  }

  const timer = setTimeout(async () => {
    standbyReconnectTimers.delete(guild.id);

    try {
      const standbyChannel = await resolvePreferredVoiceChannel(guild);

      if (!standbyChannel) {
        log(`Reconnect skipped; no standby channel found for ${guild.name}.`);
        return;
      }

      destroyVoiceSession(guild.id);
      await ensureVoiceSession(standbyChannel);
      log(`Reconnected standby voice session for ${guild.name} in ${standbyChannel.name}.`);
    } catch (error) {
      logError(`STANDBY RECONNECT ERROR for ${guild.name}:`, error);
      scheduleStandbyReconnect(guild);
    }
  }, 5000);

  standbyReconnectTimers.set(guild.id, timer);
}

function getPendingLeaveKey(guildId, userId) {
  return `${guildId}:${userId}`;
}

function cancelPendingLeaveSound(guildId, userId) {
  const key = getPendingLeaveKey(guildId, userId);
  const timeout = pendingLeaveEvents.get(key);

  if (timeout) {
    clearTimeout(timeout);
    pendingLeaveEvents.delete(key);
    return true;
  }

  return false;
}

function scheduleLeaveSound(channel, member) {
  const key = getPendingLeaveKey(channel.guild.id, member.user.id);
  cancelPendingLeaveSound(channel.guild.id, member.user.id);

  const timeout = setTimeout(() => {
    pendingLeaveEvents.delete(key);
    void playMemberSound(channel, member, 'leave');
  }, leaveSoundDelayMs);

  pendingLeaveEvents.set(key, timeout);
}

async function maintainStandbyVoiceSessions() {
  for (const guild of client.guilds.cache.values()) {
    try {
      const standbyChannel = await resolvePreferredVoiceChannel(guild);

      if (!standbyChannel) {
        continue;
      }

      const session = activeSessions.get(guild.id);
      const inExpectedChannel = session?.channelId === standbyChannel.id;
      const connectionReady = session?.connection?.state?.status === VoiceConnectionStatus.Ready;

      if (!inExpectedChannel || !connectionReady) {
        await ensureVoiceSession(standbyChannel);
        log(`Standby check confirmed ${guild.name} in ${standbyChannel.name}.`);
      }
    } catch (error) {
      logError(`STANDBY HEALTHCHECK ERROR for ${guild.name}:`, error);
    }
  }
}

process.on('uncaughtException', (error) => {
  logError('UNCAUGHT EXCEPTION:', error);
});

process.on('unhandledRejection', (error) => {
  logError('UNHANDLED REJECTION:', error);
});

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
  ],
});

client.once('clientReady', () => {
  log(`Logged in as ${client.user.tag}`);
  log(`Ready in ${client.guilds.cache.size} server(s).`);

  for (const guild of client.guilds.cache.values()) {
    resolvePreferredVoiceChannel(guild)
      .then(async (channel) => {
        if (!channel) {
          log(`No preferred voice channel found for ${guild.name}.`);
          return;
        }

        await ensureVoiceSession(channel);
        log(`Standing by in ${channel.name} for ${guild.name}.`);
      })
      .catch((error) => {
        logError(`STARTUP VOICE JOIN ERROR for ${guild.name}:`, error);
      });
  }

  setInterval(() => {
    void maintainStandbyVoiceSessions();
  }, standbyHealthcheckMs);
});

client.on('voiceStateUpdate', async (oldState, newState) => {
  const isJoin = !oldState.channelId && newState.channelId;
  const isLeave = oldState.channelId && !newState.channelId;

  if (!isJoin && !isLeave) {
    return;
  }

  const member = newState.member || oldState.member;

  if (member?.user?.bot) {
    return;
  }

  try {
    const channel = isJoin ? newState.channel : oldState.channel;
    ensureMemberSoundProfile(member);
    const standbyChannel = await resolvePreferredVoiceChannel(channel.guild);

    if (!standbyChannel) {
      log(`Ignoring ${isJoin ? 'join' : 'leave'} in ${channel.name}; no standby channel is configured for ${channel.guild.name}.`);
      return;
    }

    if (channel.id !== standbyChannel.id) {
      log(
        `Ignoring ${isJoin ? 'join' : 'leave'} in ${channel.name}; bot is permanently parked in ${standbyChannel.name} for ${channel.guild.name}.`,
      );
      return;
    }

    if (isJoin) {
      if (cancelPendingLeaveSound(channel.guild.id, member.user.id)) {
        log(`Canceled pending leave sound for ${member.user.tag} because they rejoined quickly.`);
      }

      await playMemberSound(channel, member, 'join');
      return;
    }

    scheduleLeaveSound(channel, member);
  } catch (error) {
    logError('VOICE ERROR:', error);
  }
});

if (!discordToken) {
  throw new Error('Missing DISCORD_TOKEN or TOKEN in .env');
}

client.login(discordToken);
