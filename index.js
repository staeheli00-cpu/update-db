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
require('./load-env');
const activeSessions = new Map();
const recentJoins = new Map();
const standbyReconnectTimers = new Map();

const logFilePath = path.join(__dirname, 'bot.log');
const defaultAudioFilePath = path.join(__dirname, 'join-test.mp3');
const soundsConfigPath = path.join(__dirname, 'sounds.json');
const soundUsersConfigPath = path.join(__dirname, 'sound-users.json');
const standbyChannelsConfigPath = path.join(__dirname, 'standby-channels.json');
const rejoinCooldownMs = 60000;

const discordToken = process.env.DISCORD_TOKEN || process.env.TOKEN;

function loadSoundsConfig() {
  let defaultSoundFiles = [path.basename(defaultAudioFilePath)];
  const userSoundMap = {};

  if (fs.existsSync(soundsConfigPath)) {
    try {
      const parsedConfig = JSON.parse(fs.readFileSync(soundsConfigPath, 'utf8'));
      const configuredDefaultSounds = Array.isArray(parsedConfig.defaultSounds)
        ? parsedConfig.defaultSounds
            .filter((sound) => sound?.file && sound.active !== false)
            .slice(0, 5)
            .map((sound) => sound.file)
        : [];

      if (configuredDefaultSounds.length > 0) {
        defaultSoundFiles = configuredDefaultSounds;
      } else if (parsedConfig.default) {
        defaultSoundFiles = [parsedConfig.default];
      }

      for (const [userId, soundFile] of Object.entries(parsedConfig.users || {})) {
        userSoundMap[userId] = [soundFile];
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

        const configuredSounds = Array.isArray(person.sounds)
          ? person.sounds
          : person.soundFile
            ? [{ file: person.soundFile, active: true }]
            : [];

        const activeFiles = configuredSounds
          .filter((sound) => sound?.file && sound.active !== false)
          .slice(0, 5)
          .map((sound) => sound.file);

        if (activeFiles.length > 0) {
          userSoundMap[person.discordUserId] = activeFiles;
        }
      }
    } catch (error) {
      logError('SOUND USERS CONFIG ERROR:', error);
    }
  }

  return {
    default: defaultSoundFiles,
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

function resolveAudioFilePath(userId) {
  const soundsConfig = loadSoundsConfig();
  const configuredFiles = soundsConfig.users[userId] || soundsConfig.default;
  const configuredFile =
    configuredFiles[Math.floor(Math.random() * configuredFiles.length)] || soundsConfig.default[0];
  return path.resolve(__dirname, configuredFile);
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
    return session;
  }

  if (session) {
    session.connection.destroy();
    activeSessions.delete(sessionKey);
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
      activeSessions.delete(sessionKey);
      scheduleStandbyReconnect(channel.guild);
      return;
    }

    if (newState.status === VoiceConnectionStatus.Disconnected) {
      scheduleStandbyReconnect(channel.guild);
    }
  });

  await entersState(connection, VoiceConnectionStatus.Ready, 15000);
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

      await ensureVoiceSession(standbyChannel);
      log(`Reconnected standby voice session for ${guild.name} in ${standbyChannel.name}.`);
    } catch (error) {
      logError(`STANDBY RECONNECT ERROR for ${guild.name}:`, error);
      scheduleStandbyReconnect(guild);
    }
  }, 5000);

  standbyReconnectTimers.set(guild.id, timer);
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
});

client.on('voiceStateUpdate', async (oldState, newState) => {
  if (oldState.channelId || !newState.channelId) {
    return;
  }

  if (newState.member?.user?.bot) {
    return;
  }

  try {
    const channel = newState.channel;
    const standbyChannel = await resolvePreferredVoiceChannel(channel.guild);

    if (!standbyChannel) {
      log(`Ignoring join in ${channel.name}; no standby channel is configured for ${channel.guild.name}.`);
      return;
    }

    if (channel.id !== standbyChannel.id) {
      log(
        `Ignoring join in ${channel.name}; bot is permanently parked in ${standbyChannel.name} for ${channel.guild.name}.`,
      );
      return;
    }

    const cooldownKey = `${channel.guild.id}:${newState.member.user.id}`;
    const lastJoinAt = recentJoins.get(cooldownKey);

    if (lastJoinAt && Date.now() - lastJoinAt < rejoinCooldownMs) {
      log(
        `Ignoring join for ${newState.member.user.tag}; cooldown active for ${Math.ceil((rejoinCooldownMs - (Date.now() - lastJoinAt)) / 1000)} more second(s).`,
      );
      return;
    }

    recentJoins.set(cooldownKey, Date.now());

    const audioFilePath = resolveAudioFilePath(newState.member.user.id);
    log(`Playing sound in ${channel.name} for ${newState.member.user.tag}`);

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
    log(`Playback started: ${path.basename(audioFilePath)}`);
    player.once(AudioPlayerStatus.Idle, () => {
      log('Playback finished.');
    });
  } catch (error) {
    logError('VOICE ERROR:', error);
  }
});

if (!discordToken) {
  throw new Error('Missing DISCORD_TOKEN or TOKEN in .env');
}

client.login(discordToken);
