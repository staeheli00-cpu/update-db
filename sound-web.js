const express = require('express');
const multer = require('multer');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const ffmpegPath = require('ffmpeg-static');
require('./load-env');

const app = express();
const port = Number(process.env.PORT || process.env.WEB_PORT || 3000);
const host = process.env.WEB_HOST || '0.0.0.0';
const rootDir = __dirname;
const uploadsDir = path.join(rootDir, 'uploads');
const userSoundsConfigPath = path.join(rootDir, 'sound-users.json');
const soundsConfigPath = path.join(rootDir, 'sounds.json');
const adminKey = process.env.ADMIN_KEY || 'change-me-admin-key';
const supportedSoundTypes = ['join', 'leave'];
const defaultSoundType = 'join';

fs.mkdirSync(uploadsDir, { recursive: true });

const upload = multer({
  dest: uploadsDir,
  limits: {
    fileSize: 25 * 1024 * 1024,
  },
});

app.use(express.json());
app.use('/files', express.static(rootDir));

function loadSoundUsers() {
  if (!fs.existsSync(userSoundsConfigPath)) {
    return { people: [] };
  }

  const config = JSON.parse(fs.readFileSync(userSoundsConfigPath, 'utf8'));

  for (const person of config.people || []) {
    normalizePersonSoundCollections(person);
  }

  return config;
}

function saveSoundUsers(config) {
  fs.writeFileSync(userSoundsConfigPath, JSON.stringify(config, null, 2));
}

function loadSoundsConfig() {
  if (!fs.existsSync(soundsConfigPath)) {
    return {
      default: 'default.mp3',
      users: {},
      defaultSounds: [{ file: 'default.mp3', active: true }],
      defaultJoinSounds: [{ file: 'default.mp3', active: true }],
      defaultLeaveSounds: [],
      settings: {
        expandedSoundLibraryEnabled: false,
      },
    };
  }

  const config = JSON.parse(fs.readFileSync(soundsConfigPath, 'utf8'));
  const defaultJoinSounds = Array.isArray(config.defaultJoinSounds)
    ? config.defaultJoinSounds
    : Array.isArray(config.defaultSounds)
    ? config.defaultSounds
    : config.default
      ? [{ file: config.default, active: true }]
      : [];
  const defaultLeaveSounds = Array.isArray(config.defaultLeaveSounds)
    ? config.defaultLeaveSounds
    : [];

  return {
    default: config.default || defaultJoinSounds[0]?.file || 'default.mp3',
    users: config.users || {},
    defaultSounds: ensureSoundList(defaultJoinSounds),
    defaultJoinSounds: ensureSoundList(defaultJoinSounds),
    defaultLeaveSounds: ensureSoundList(defaultLeaveSounds),
    settings: {
      expandedSoundLibraryEnabled: config.settings?.expandedSoundLibraryEnabled === true,
    },
  };
}

function saveSoundsConfig(config) {
  const normalizedDefaultJoinSounds = ensureSoundList(
    config.defaultJoinSounds || config.defaultSounds || [],
  );
  const normalizedDefaultLeaveSounds = ensureSoundList(config.defaultLeaveSounds || []);
  fs.writeFileSync(
    soundsConfigPath,
    JSON.stringify(
      {
        default:
          normalizedDefaultJoinSounds.find((sound) => sound.active !== false)?.file ||
          normalizedDefaultJoinSounds[0]?.file ||
          'default.mp3',
        defaultSounds: normalizedDefaultJoinSounds,
        defaultJoinSounds: normalizedDefaultJoinSounds,
        defaultLeaveSounds: normalizedDefaultLeaveSounds,
        users: config.users || {},
        settings: {
          expandedSoundLibraryEnabled: config.settings?.expandedSoundLibraryEnabled === true,
        },
      },
      null,
      2,
    ),
  );
}

function isExpandedSoundLibraryEnabled(config) {
  return config.settings?.expandedSoundLibraryEnabled === true;
}

function sanitizeName(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'user';
}

function ensureSoundsArray(person) {
  return ensurePersonSoundsArray(person, defaultSoundType);
}

function normalizeSoundType(soundType) {
  return supportedSoundTypes.includes(soundType) ? soundType : defaultSoundType;
}

function normalizePersonSoundCollections(person) {
  if (!Array.isArray(person.joinSounds)) {
    person.joinSounds = Array.isArray(person.sounds)
      ? person.sounds
      : person.soundFile
        ? [{ file: person.soundFile, active: true }]
        : [];
  }

  if (!Array.isArray(person.leaveSounds)) {
    person.leaveSounds = person.leaveSoundFile ? [{ file: person.leaveSoundFile, active: true }] : [];
  }

  person.joinSounds = ensureSoundList(person.joinSounds);
  person.leaveSounds = ensureSoundList(person.leaveSounds);
  person.sounds = person.joinSounds;
  delete person.soundFile;
  delete person.leaveSoundFile;
}

function ensurePersonSoundsArray(person, soundType) {
  normalizePersonSoundCollections(person);
  return soundType === 'leave' ? person.leaveSounds : person.joinSounds;
}

function listDefaultSoundsByType(config, soundType) {
  return soundType === 'leave'
    ? ensureSoundList(config.defaultLeaveSounds)
    : ensureSoundList(config.defaultJoinSounds || config.defaultSounds);
}

function setDefaultSoundsByType(config, soundType, sounds) {
  if (soundType === 'leave') {
    config.defaultLeaveSounds = sounds;
    return;
  }

  config.defaultJoinSounds = sounds;
  config.defaultSounds = sounds;
}

function ensureSoundList(sounds) {
  return (Array.isArray(sounds) ? sounds : [])
    .filter((sound) => sound?.file)
    .map((sound) => ({
      file: sound.file,
      active: sound.active !== false,
      originalName: sound.originalName,
    }));
}

function countActiveSounds(sounds) {
  return ensureSoundList(sounds).filter((sound) => sound.active !== false).length;
}

function generateManageKey(name) {
  return `${sanitizeName(name)}-${crypto.randomBytes(4).toString('hex')}`;
}

function findPerson(config, { discordUserId, name }) {
  if (discordUserId) {
    return config.people.find((person) => person.discordUserId === discordUserId);
  }

  return config.people.find(
    (person) => person.name.trim().toLowerCase() === String(name || '').trim().toLowerCase(),
  );
}

function requireAuthorizedPerson(config, { discordUserId, manageKey }) {
  const person = findPerson(config, { discordUserId });

  if (!person) {
    return { error: 'User not found.' };
  }

  if (!person.manageKey || person.manageKey !== manageKey) {
    return { error: 'Invalid access code.' };
  }

  return { person };
}

function requireAdmin(adminKeyCandidate) {
  if (!adminKeyCandidate || adminKeyCandidate !== adminKey) {
    return { error: 'Invalid admin key.' };
  }

  return { ok: true };
}

function convertToMp3(inputPath, outputPath) {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn(ffmpegPath, [
      '-y',
      '-i',
      inputPath,
      '-vn',
      '-acodec',
      'libmp3lame',
      '-ar',
      '48000',
      '-ac',
      '2',
      outputPath,
    ]);

    let stderr = '';
    ffmpeg.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    ffmpeg.on('close', (code) => {
      if (code === 0) {
        resolve();
        return;
      }

      reject(new Error(stderr || `ffmpeg exited with code ${code}`));
    });
  });
}

app.get('/api/profile', (req, res) => {
  const { discordUserId, manageKey } = req.query;
  const config = loadSoundUsers();
  const soundsConfig = loadSoundsConfig();
  const result = requireAuthorizedPerson(config, { discordUserId, manageKey });

  if (result.error) {
    res.status(403).json({ error: result.error });
    return;
  }

  normalizePersonSoundCollections(result.person);
  res.json({
    person: {
      name: result.person.name,
      discordUserId: result.person.discordUserId,
      joinSounds: result.person.joinSounds,
      leaveSounds: result.person.leaveSounds,
    },
    settings: {
      expandedSoundLibraryEnabled: isExpandedSoundLibraryEnabled(soundsConfig),
    },
  });
});

app.get('/api/admin/users', (req, res) => {
  const adminResult = requireAdmin(req.query.adminKey);

  if (adminResult.error) {
    res.status(403).json({ error: adminResult.error });
    return;
  }

  const config = loadSoundUsers();
  res.json({
    people: config.people.map((person) => ({
      name: person.name,
      discordUserId: person.discordUserId,
      manageKey: person.manageKey,
      joinSounds: ensurePersonSoundsArray({ ...person }, 'join'),
      leaveSounds: ensurePersonSoundsArray({ ...person }, 'leave'),
    })),
  });
});

app.get('/api/admin/default-sounds', (req, res) => {
  const adminResult = requireAdmin(req.query.adminKey);

  if (adminResult.error) {
    res.status(403).json({ error: adminResult.error });
    return;
  }

  const soundsConfig = loadSoundsConfig();
  res.json({
    defaultJoinSounds: listDefaultSoundsByType(soundsConfig, 'join'),
    defaultLeaveSounds: listDefaultSoundsByType(soundsConfig, 'leave'),
    settings: {
      expandedSoundLibraryEnabled: isExpandedSoundLibraryEnabled(soundsConfig),
    },
  });
});

app.get('/api/admin/settings', (req, res) => {
  const adminResult = requireAdmin(req.query.adminKey);

  if (adminResult.error) {
    res.status(403).json({ error: adminResult.error });
    return;
  }

  const soundsConfig = loadSoundsConfig();
  res.json({
    settings: {
      expandedSoundLibraryEnabled: isExpandedSoundLibraryEnabled(soundsConfig),
    },
  });
});

app.post('/api/admin/create-user', (req, res) => {
  const { adminKey: adminKeyCandidate, name, discordUserId } = req.body;
  const adminResult = requireAdmin(adminKeyCandidate);

  if (adminResult.error) {
    res.status(403).json({ error: adminResult.error });
    return;
  }

  if (!name || !discordUserId) {
    res.status(400).json({ error: 'Name and Discord user ID are required.' });
    return;
  }

  const config = loadSoundUsers();
  const existingPerson = findPerson(config, { discordUserId });

  if (existingPerson) {
    res.status(400).json({ error: 'A user with that Discord ID already exists.' });
    return;
  }

  const person = {
    name,
    discordUserId,
    manageKey: generateManageKey(name),
    joinSounds: [],
    leaveSounds: [],
  };

  config.people.push(person);
  saveSoundUsers(config);
  res.json({ ok: true, person });
});

app.post('/api/admin/settings', (req, res) => {
  const { adminKey: adminKeyCandidate, expandedSoundLibraryEnabled } = req.body;
  const adminResult = requireAdmin(adminKeyCandidate);

  if (adminResult.error) {
    res.status(403).json({ error: adminResult.error });
    return;
  }

  if (typeof expandedSoundLibraryEnabled !== 'boolean') {
    res.status(400).json({ error: 'expandedSoundLibraryEnabled must be true or false.' });
    return;
  }

  const soundsConfig = loadSoundsConfig();
  soundsConfig.settings = {
    ...soundsConfig.settings,
    expandedSoundLibraryEnabled,
  };
  saveSoundsConfig(soundsConfig);
  res.json({ ok: true, settings: soundsConfig.settings });
});

app.post('/api/admin/default-sounds/upload', upload.single('soundFile'), async (req, res) => {
  const tempFilePath = req.file?.path;

  try {
    const { adminKey: adminKeyCandidate, soundType } = req.body;
    const adminResult = requireAdmin(adminKeyCandidate);
    const normalizedSoundType = normalizeSoundType(soundType);

    if (adminResult.error) {
      res.status(403).json({ error: adminResult.error });
      return;
    }

    if (!req.file) {
      res.status(400).json({ error: 'A sound file is required.' });
      return;
    }

    const soundsConfig = loadSoundsConfig();
    const defaultSounds = listDefaultSoundsByType(soundsConfig, normalizedSoundType);
    const expandedLibraryEnabled = isExpandedSoundLibraryEnabled(soundsConfig);

    if (!expandedLibraryEnabled && defaultSounds.length >= 5) {
      res.status(400).json({ error: 'The default sound pool can only store 5 sounds until expanded library mode is made live.' });
      return;
    }

    const baseName = `default-${normalizedSoundType}-${Date.now()}.mp3`;
    const outputPath = path.join(rootDir, baseName);

    await convertToMp3(tempFilePath, outputPath);

    defaultSounds.push({
      file: baseName,
      active: false,
      originalName: req.file.originalname,
    });

    setDefaultSoundsByType(soundsConfig, normalizedSoundType, defaultSounds);
    saveSoundsConfig(soundsConfig);
    res.json({ ok: true, file: baseName });
  } catch (error) {
    res.status(500).json({ error: error.message });
  } finally {
    if (tempFilePath && fs.existsSync(tempFilePath)) {
      fs.unlinkSync(tempFilePath);
    }
  }
});

app.post('/api/admin/default-sounds/toggle', (req, res) => {
  const { adminKey: adminKeyCandidate, file, active, soundType } = req.body;
  const adminResult = requireAdmin(adminKeyCandidate);
  const normalizedSoundType = normalizeSoundType(soundType);

  if (adminResult.error) {
    res.status(403).json({ error: adminResult.error });
    return;
  }

  if (!file || typeof active !== 'boolean') {
    res.status(400).json({ error: 'file and active are required.' });
    return;
  }

  const soundsConfig = loadSoundsConfig();
  const defaultSounds = listDefaultSoundsByType(soundsConfig, normalizedSoundType);
  const sound = defaultSounds.find((entry) => entry.file === file);

  if (!sound) {
    res.status(404).json({ error: 'Default sound not found.' });
    return;
  }

  if (active && sound.active === false && countActiveSounds(defaultSounds) >= 5) {
    res.status(400).json({ error: 'Only 5 default sounds can be active at once.' });
    return;
  }

  sound.active = active;
  setDefaultSoundsByType(soundsConfig, normalizedSoundType, defaultSounds);
  saveSoundsConfig(soundsConfig);
  res.json({ ok: true });
});

app.post('/api/admin/default-sounds/delete', (req, res) => {
  const { adminKey: adminKeyCandidate, file, soundType } = req.body;
  const adminResult = requireAdmin(adminKeyCandidate);
  const normalizedSoundType = normalizeSoundType(soundType);

  if (adminResult.error) {
    res.status(403).json({ error: adminResult.error });
    return;
  }

  if (!file) {
    res.status(400).json({ error: 'file is required.' });
    return;
  }

  const soundsConfig = loadSoundsConfig();
  const defaultSounds = listDefaultSoundsByType(soundsConfig, normalizedSoundType);
  const soundIndex = defaultSounds.findIndex((entry) => entry.file === file);

  if (soundIndex === -1) {
    res.status(404).json({ error: 'Default sound not found.' });
    return;
  }

  const [removedSound] = defaultSounds.splice(soundIndex, 1);
  setDefaultSoundsByType(soundsConfig, normalizedSoundType, defaultSounds);
  saveSoundsConfig(soundsConfig);

  const filePath = path.join(rootDir, removedSound.file);
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }

  res.json({ ok: true });
});

app.post('/api/upload', upload.single('soundFile'), async (req, res) => {
  const tempFilePath = req.file?.path;

  try {
    const { discordUserId, manageKey, soundType } = req.body;
    const normalizedSoundType = normalizeSoundType(soundType);

    if (!discordUserId || !manageKey || !req.file) {
      res.status(400).json({ error: 'Discord user ID, access code, and sound file are required.' });
      return;
    }

    const config = loadSoundUsers();
    const soundsConfig = loadSoundsConfig();
    const person = findPerson(config, { discordUserId });

    if (!person) {
      res.status(404).json({ error: 'User not found. Ask the admin to create your profile first.' });
      return;
    }

    if (person.manageKey !== manageKey) {
      res.status(403).json({ error: 'Access code does not match this Discord user ID.' });
      return;
    }

    const sounds = ensurePersonSoundsArray(person, normalizedSoundType);
    const expandedLibraryEnabled = isExpandedSoundLibraryEnabled(soundsConfig);

    if (!expandedLibraryEnabled && sounds.length >= 5) {
      res.status(400).json({ error: 'This user can only store 5 sounds until expanded library mode is made live.' });
      return;
    }

    const baseName = `${sanitizeName(person.name)}-${normalizedSoundType}-${Date.now()}.mp3`;
    const outputPath = path.join(rootDir, baseName);

    await convertToMp3(tempFilePath, outputPath);

    sounds.push({
      file: baseName,
      active: false,
      originalName: req.file.originalname,
    });

    saveSoundUsers(config);
    res.json({ ok: true, file: baseName });
  } catch (error) {
    res.status(500).json({ error: error.message });
  } finally {
    if (tempFilePath && fs.existsSync(tempFilePath)) {
      fs.unlinkSync(tempFilePath);
    }
  }
});

app.post('/api/toggle', (req, res) => {
  const { discordUserId, manageKey, file, active, soundType } = req.body;
  const normalizedSoundType = normalizeSoundType(soundType);

  if (!discordUserId || !manageKey || !file || typeof active !== 'boolean') {
    res.status(400).json({ error: 'discordUserId, manageKey, file, and active are required.' });
    return;
  }

  const config = loadSoundUsers();
  const result = requireAuthorizedPerson(config, { discordUserId, manageKey });

  if (result.error) {
    res.status(403).json({ error: result.error });
    return;
  }

  const person = result.person;
  const sounds = ensurePersonSoundsArray(person, normalizedSoundType);
  const sound = sounds.find((entry) => entry.file === file);

  if (!sound) {
    res.status(404).json({ error: 'Sound not found.' });
    return;
  }

  if (active && sound.active === false && countActiveSounds(sounds) >= 5) {
    res.status(400).json({ error: 'Only 5 sounds can be active at once.' });
    return;
  }

  sound.active = active;
  saveSoundUsers(config);
  res.json({ ok: true });
});

app.post('/api/delete-sound', (req, res) => {
  const { discordUserId, manageKey, file, soundType } = req.body;
  const normalizedSoundType = normalizeSoundType(soundType);

  if (!discordUserId || !manageKey || !file) {
    res.status(400).json({ error: 'discordUserId, manageKey, and file are required.' });
    return;
  }

  const config = loadSoundUsers();
  const result = requireAuthorizedPerson(config, { discordUserId, manageKey });

  if (result.error) {
    res.status(403).json({ error: result.error });
    return;
  }

  const person = result.person;
  const sounds = ensurePersonSoundsArray(person, normalizedSoundType);
  const soundIndex = sounds.findIndex((entry) => entry.file === file);

  if (soundIndex === -1) {
    res.status(404).json({ error: 'Sound not found.' });
    return;
  }

  const [removedSound] = sounds.splice(soundIndex, 1);
  saveSoundUsers(config);

  const filePath = path.join(rootDir, removedSound.file);
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }

  res.json({ ok: true });
});

app.post('/api/admin/user-sounds/toggle', (req, res) => {
  const { adminKey: adminKeyCandidate, discordUserId, file, active, soundType } = req.body;
  const adminResult = requireAdmin(adminKeyCandidate);
  const normalizedSoundType = normalizeSoundType(soundType);

  if (adminResult.error) {
    res.status(403).json({ error: adminResult.error });
    return;
  }

  if (!discordUserId || !file || typeof active !== 'boolean') {
    res.status(400).json({ error: 'discordUserId, file, and active are required.' });
    return;
  }

  const config = loadSoundUsers();
  const person = findPerson(config, { discordUserId });

  if (!person) {
    res.status(404).json({ error: 'User not found.' });
    return;
  }

  const sounds = ensurePersonSoundsArray(person, normalizedSoundType);
  const sound = sounds.find((entry) => entry.file === file);

  if (!sound) {
    res.status(404).json({ error: 'Sound not found.' });
    return;
  }

  if (active && sound.active === false && countActiveSounds(sounds) >= 5) {
    res.status(400).json({ error: 'Only 5 sounds can be active at once.' });
    return;
  }

  sound.active = active;
  saveSoundUsers(config);
  res.json({ ok: true });
});

app.post('/api/admin/user-sounds/delete', (req, res) => {
  const { adminKey: adminKeyCandidate, discordUserId, file, soundType } = req.body;
  const adminResult = requireAdmin(adminKeyCandidate);
  const normalizedSoundType = normalizeSoundType(soundType);

  if (adminResult.error) {
    res.status(403).json({ error: adminResult.error });
    return;
  }

  if (!discordUserId || !file) {
    res.status(400).json({ error: 'discordUserId and file are required.' });
    return;
  }

  const config = loadSoundUsers();
  const person = findPerson(config, { discordUserId });

  if (!person) {
    res.status(404).json({ error: 'User not found.' });
    return;
  }

  const sounds = ensurePersonSoundsArray(person, normalizedSoundType);
  const soundIndex = sounds.findIndex((entry) => entry.file === file);

  if (soundIndex === -1) {
    res.status(404).json({ error: 'Sound not found.' });
    return;
  }

  const [removedSound] = sounds.splice(soundIndex, 1);
  saveSoundUsers(config);

  const filePath = path.join(rootDir, removedSound.file);
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }

  res.json({ ok: true });
});

app.get('/', (_req, res) => {
  res.type('html').send(`<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <title>Join And Leave Sounds</title>
    <style>
      :root {
        --bg: #050505;
        --panel: #111111;
        --ink: #f5f5f5;
        --accent: #000000;
        --accent-soft: #2a2a2a;
        --line: #2f2f2f;
      }
      body {
        margin: 0;
        font-family: Georgia, "Times New Roman", serif;
        background: radial-gradient(circle at top, #151515 0%, var(--bg) 60%);
        color: var(--ink);
      }
      main {
        max-width: 920px;
        margin: 0 auto;
        padding: 32px 20px 60px;
      }
      h1, h2 { margin: 0 0 12px; }
      .panel {
        background: var(--panel);
        border: 1px solid var(--line);
        border-radius: 18px;
        padding: 20px;
        box-shadow: 0 16px 40px rgba(0, 0, 0, 0.45);
        margin-bottom: 20px;
      }
      form {
        display: grid;
        gap: 12px;
      }
      input, button {
        font: inherit;
        padding: 12px 14px;
        border-radius: 12px;
        border: 1px solid var(--line);
        min-height: 48px;
        box-sizing: border-box;
        width: 100%;
      }
      button {
        cursor: pointer;
        background: var(--accent);
        color: white;
        border: none;
      }
      .sound {
        border-top: 1px solid var(--line);
        padding-top: 12px;
        margin-top: 12px;
      }
      .row {
        display: flex;
        flex-wrap: wrap;
        gap: 12px;
        align-items: center;
        justify-content: space-between;
      }
      .sound-name {
        overflow-wrap: anywhere;
        word-break: break-word;
      }
      .button-row {
        display: flex;
        flex-wrap: wrap;
        gap: 10px;
      }
      .button-row button {
        flex: 1 1 180px;
      }
      .danger {
        background: #4a1111;
      }
      .muted { color: #a6a6a6; font-size: 14px; }
      .badge {
        display: inline-block;
        padding: 4px 10px;
        border-radius: 999px;
        background: #202020;
        color: #f2f2f2;
        font-size: 12px;
        letter-spacing: 0.04em;
        text-transform: uppercase;
      }
      .badge.off {
        background: #181818;
        color: #9a9a9a;
      }
      audio { width: 100%; margin-top: 8px; }
      .hidden { display: none; }
      @media (max-width: 640px) {
        main {
          padding: 20px 14px 40px;
        }
        .panel {
          padding: 16px;
          border-radius: 16px;
        }
        .row {
          align-items: stretch;
        }
        .row > * {
          width: 100%;
        }
        .badge {
          width: fit-content;
        }
      }
    </style>
  </head>
  <body>
    <main>
      <section class="panel">
        <h1>Join And Leave Sounds</h1>
        <p class="muted">Open your profile with your Discord user ID and access code. By default you can keep 5 join sounds and 5 leave sounds. If the admin makes expanded library mode live, you can keep more than 5 saved sounds of each type while only 5 stay active at once.</p>
        <p class="muted">On phone: paste your Discord user ID and access code, tap <strong>Open My Sounds</strong>, then upload from your camera roll or files.</p>
        <form id="login-form">
          <input id="login-user-id" placeholder="Discord User ID" required />
          <input id="login-key" placeholder="Access code" required />
          <button type="submit">Open My Sounds</button>
        </form>
        <p id="login-status" class="muted"></p>
      </section>
      <section class="panel hidden" id="upload-panel">
        <h2>Upload Sound</h2>
        <p class="muted">Choose whether this upload should play on join or on leave. New uploads start inactive so you can preview them first, then activate the ones you want in the random rotation.</p>
        <form id="upload-form">
          <select id="sound-type" name="soundType">
            <option value="join">Join sound</option>
            <option value="leave">Leave sound</option>
          </select>
          <input name="soundFile" type="file" accept="audio/*,video/*" required />
          <button type="submit">Upload Sound</button>
        </form>
        <p id="status" class="muted"></p>
      </section>
      <section class="panel">
        <h2>My Sounds</h2>
        <div id="people"></div>
      </section>
    </main>
    <script>
      const statusEl = document.getElementById('status');
      const loginStatusEl = document.getElementById('login-status');
      const peopleEl = document.getElementById('people');
      const uploadPanelEl = document.getElementById('upload-panel');
      const formEl = document.getElementById('upload-form');
      const loginFormEl = document.getElementById('login-form');
      const loginUserIdEl = document.getElementById('login-user-id');
      const loginKeyEl = document.getElementById('login-key');
      const soundTypeEl = document.getElementById('sound-type');
      let currentProfile = null;
      let expandedLibraryEnabled = false;

      function renderSoundSection(panel, person, title, sounds, soundType) {
        const section = document.createElement('div');
        section.className = 'sound';
        section.innerHTML = '<h3>' + title + '</h3>';

        if (!sounds || sounds.length === 0) {
          const emptyState = document.createElement('p');
          emptyState.className = 'muted';
          emptyState.textContent = 'No ' + soundType + ' sounds uploaded yet.';
          section.appendChild(emptyState);
          panel.appendChild(section);
          return;
        }

        for (const sound of sounds) {
          const wrapper = document.createElement('div');
          wrapper.className = 'sound';
          const toggleLabel = sound.active === false ? 'Activate' : 'Deactivate';
          const badgeClass = sound.active === false ? 'badge off' : 'badge';
          const badgeLabel = sound.active === false ? 'Inactive' : 'Active';
          wrapper.innerHTML =
            '<div class="row"><span class="sound-name">' + sound.file + '</span><span class="' + badgeClass + '">' + badgeLabel + '</span></div>' +
            '<div class="button-row"><button type="button" data-action="toggle">' + toggleLabel + '</button><button type="button" class="danger" data-action="delete">Delete</button></div>' +
            '<audio controls src="/files/' + encodeURIComponent(sound.file) + '"></audio>';

          wrapper.querySelector('[data-action="toggle"]').addEventListener('click', async () => {
            await fetch('/api/toggle', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                discordUserId: person.discordUserId,
                manageKey: currentProfile.manageKey,
                file: sound.file,
                soundType,
                active: sound.active === false,
              }),
            });
            await loadPeople();
          });

          wrapper.querySelector('[data-action="delete"]').addEventListener('click', async () => {
            const confirmed = window.confirm('Delete this ' + soundType + ' sound permanently?');
            if (!confirmed) {
              return;
            }

            const response = await fetch('/api/delete-sound', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                discordUserId: person.discordUserId,
                manageKey: currentProfile.manageKey,
                file: sound.file,
                soundType,
              }),
            });

            const data = await response.json();
            statusEl.textContent = data.error || (title + ' updated.');
            await loadPeople();
          });

          section.appendChild(wrapper);
        }

        panel.appendChild(section);
      }

      async function loadPeople() {
        if (!currentProfile) {
          uploadPanelEl.classList.add('hidden');
          peopleEl.innerHTML = '<p class="muted">Open your profile to manage your sounds.</p>';
          return;
        }

        const params = new URLSearchParams(currentProfile);
        const response = await fetch('/api/profile?' + params.toString());
        const data = await response.json();

        if (!response.ok) {
          uploadPanelEl.classList.add('hidden');
          peopleEl.innerHTML = '<p class="muted">' + data.error + '</p>';
          return;
        }

        uploadPanelEl.classList.remove('hidden');
        const person = data.person;
        expandedLibraryEnabled = data.settings?.expandedSoundLibraryEnabled === true;
        peopleEl.innerHTML = '';
        const panel = document.createElement('div');
        panel.className = 'sound';
        panel.innerHTML =
          '<div class="row"><strong>' + person.name + '</strong><span class="muted">' + person.discordUserId + '</span></div>' +
          '<p class="muted">' + (expandedLibraryEnabled
            ? 'Expanded library mode is live. You can save more than 5 sounds of each type, but only 5 join sounds and 5 leave sounds can be active at once.'
            : 'Expanded library mode is not live yet. You can store up to 5 join sounds and 5 leave sounds right now.') + '</p>';

        renderSoundSection(panel, person, 'Join Sounds', person.joinSounds || [], 'join');
        renderSoundSection(panel, person, 'Leave Sounds', person.leaveSounds || [], 'leave');

        peopleEl.appendChild(panel);
      }

      formEl.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (!currentProfile) {
          statusEl.textContent = 'Open your profile first.';
          return;
        }

        const formData = new FormData(formEl);
        formData.append('discordUserId', currentProfile.discordUserId);
        formData.append('manageKey', currentProfile.manageKey);
        formData.set('soundType', soundTypeEl.value);
        statusEl.textContent = 'Uploading and converting...';

        const response = await fetch('/api/upload', {
          method: 'POST',
          body: formData,
        });

        const data = await response.json();
        statusEl.textContent = data.error || 'Upload complete. Preview it below, then activate it when you are ready.';

        if (response.ok) {
          formEl.reset();
          await loadPeople();
        }
      });

      loginFormEl.addEventListener('submit', async (event) => {
        event.preventDefault();
        currentProfile = {
          discordUserId: loginUserIdEl.value.trim(),
          manageKey: loginKeyEl.value.trim(),
        };
        loginStatusEl.textContent = 'Loading your sounds...';
        await loadPeople();
        loginStatusEl.textContent = 'Profile loaded.';
      });

      loadPeople();
    </script>
  </body>
</html>`);
});

app.get('/admin', (_req, res) => {
  res.type('html').send(`<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <title>Join And Leave Sounds Admin</title>
    <style>
      :root {
        --bg: #f0f3e8;
        --panel: #fbfff5;
        --ink: #1f2b1d;
        --accent: #315c2b;
        --line: #bfd0b6;
      }
      body {
        margin: 0;
        font-family: Georgia, "Times New Roman", serif;
        background: linear-gradient(180deg, #f9fff2 0%, var(--bg) 100%);
        color: var(--ink);
      }
      main {
        max-width: 980px;
        margin: 0 auto;
        padding: 32px 20px 60px;
      }
      .panel {
        background: var(--panel);
        border: 1px solid var(--line);
        border-radius: 18px;
        padding: 20px;
        margin-bottom: 20px;
      }
      form {
        display: grid;
        gap: 12px;
      }
      input, button {
        font: inherit;
        padding: 12px 14px;
        border-radius: 12px;
        border: 1px solid var(--line);
      }
      button {
        cursor: pointer;
        background: var(--accent);
        color: white;
        border: none;
      }
      .user {
        border-top: 1px solid var(--line);
        margin-top: 14px;
        padding-top: 14px;
      }
      .sound {
        border-top: 1px solid var(--line);
        margin-top: 12px;
        padding-top: 12px;
      }
      .sound-name {
        overflow-wrap: anywhere;
        word-break: break-word;
      }
      .row {
        display: flex;
        flex-wrap: wrap;
        gap: 12px;
        align-items: center;
        justify-content: space-between;
      }
      .button-row {
        display: flex;
        flex-wrap: wrap;
        gap: 10px;
      }
      .button-row button {
        flex: 1 1 180px;
      }
      .badge {
        display: inline-block;
        padding: 4px 10px;
        border-radius: 999px;
        background: #dce8d6;
        color: #284122;
        font-size: 12px;
        letter-spacing: 0.04em;
        text-transform: uppercase;
      }
      .badge.off {
        background: #e6ebe2;
        color: #677263;
      }
      .danger {
        background: #6b1f1f;
      }
      audio { width: 100%; margin-top: 8px; }
      .muted { color: #5e6a59; font-size: 14px; }
    </style>
  </head>
  <body>
    <main>
      <section class="panel">
        <h1>Join And Leave Sounds Admin</h1>
        <p class="muted">Use this page to create users, share keys, manage join and leave fallback sounds, and control whether expanded library mode is live.</p>
        <form id="admin-login-form">
          <input id="admin-key" placeholder="Admin key" required />
          <button type="submit">Open Admin</button>
        </form>
        <p id="admin-status" class="muted"></p>
      </section>
      <section class="panel">
        <h2>Expanded Library Mode</h2>
        <p class="muted">When this is live, people can save more than 5 sounds, but only 5 can be active at once.</p>
        <div id="library-mode-state" class="muted">Enter the admin key to see this setting.</div>
        <button id="library-mode-button" type="button">Make Expanded Library Mode Live</button>
      </section>
      <section class="panel">
        <h2>Default Sounds</h2>
        <p class="muted">These are the fallback sounds for anyone without a custom one. Join and leave sounds are managed separately.</p>
        <form id="default-upload-form">
          <select id="default-sound-type" name="soundType">
            <option value="join">Default join sound</option>
            <option value="leave">Default leave sound</option>
          </select>
          <input id="default-sound-file" name="soundFile" type="file" accept="audio/*,video/*" required />
          <button type="submit">Upload Default Sound</button>
        </form>
        <p id="default-status" class="muted"></p>
        <div id="default-sounds"></div>
      </section>
      <section class="panel">
        <h2>Create User</h2>
        <form id="create-user-form">
          <input id="new-name" placeholder="Display name" required />
          <input id="new-id" placeholder="Discord user ID" required />
          <button type="submit">Create User + Key</button>
        </form>
      </section>
      <section class="panel">
        <h2>People, Keys, And Sounds</h2>
        <div id="users"></div>
      </section>
    </main>
    <script>
      const adminKeyEl = document.getElementById('admin-key');
      const adminStatusEl = document.getElementById('admin-status');
      const usersEl = document.getElementById('users');
      const defaultSoundsEl = document.getElementById('default-sounds');
      const defaultStatusEl = document.getElementById('default-status');
      const libraryModeStateEl = document.getElementById('library-mode-state');
      const libraryModeButtonEl = document.getElementById('library-mode-button');
      const adminLoginFormEl = document.getElementById('admin-login-form');
      const defaultUploadFormEl = document.getElementById('default-upload-form');
      const createUserFormEl = document.getElementById('create-user-form');
      const newNameEl = document.getElementById('new-name');
      const newIdEl = document.getElementById('new-id');
      const defaultSoundTypeEl = document.getElementById('default-sound-type');

      let currentAdminKey = '';
      let expandedLibraryEnabled = false;

      function renderLibraryModeState() {
        libraryModeStateEl.textContent = currentAdminKey
          ? (expandedLibraryEnabled
            ? 'Expanded library mode is live.'
            : 'Expanded library mode is off.')
          : 'Enter the admin key to see this setting.';
        libraryModeButtonEl.textContent = expandedLibraryEnabled
          ? 'Turn Expanded Library Mode Off'
          : 'Make Expanded Library Mode Live';
      }

      function renderSoundList(container, sounds, soundType, statusEl, onToggle, onDelete) {
        const heading = document.createElement('div');
        heading.className = 'sound';
        heading.innerHTML = '<h3>' + (soundType === 'leave' ? 'Leave Sounds' : 'Join Sounds') + '</h3>';
        container.appendChild(heading);

        if (!sounds || sounds.length === 0) {
          const empty = document.createElement('p');
          empty.className = 'muted';
          empty.textContent = 'No ' + soundType + ' sounds uploaded yet.';
          container.appendChild(empty);
          return;
        }

        for (const sound of sounds) {
          const wrapper = document.createElement('div');
          wrapper.className = 'sound';
          const toggleLabel = sound.active === false ? 'Activate' : 'Deactivate';
          const badgeClass = sound.active === false ? 'badge off' : 'badge';
          const badgeLabel = sound.active === false ? 'Inactive' : 'Active';
          wrapper.innerHTML =
            '<div class="row"><span class="sound-name">' + sound.file + '</span><span class="' + badgeClass + '">' + badgeLabel + '</span></div>' +
            '<div class="button-row"><button type="button" data-action="toggle">' + toggleLabel + '</button><button type="button" class="danger" data-action="delete">Delete</button></div>' +
            '<audio controls src="/files/' + encodeURIComponent(sound.file) + '"></audio>';

          wrapper.querySelector('[data-action="toggle"]').addEventListener('click', () => onToggle(sound));
          wrapper.querySelector('[data-action="delete"]').addEventListener('click', () => onDelete(sound));
          container.appendChild(wrapper);
        }
      }

      async function loadSettings() {
        if (!currentAdminKey) {
          expandedLibraryEnabled = false;
          renderLibraryModeState();
          return;
        }

        const response = await fetch('/api/admin/settings?adminKey=' + encodeURIComponent(currentAdminKey));
        const data = await response.json();

        if (!response.ok) {
          adminStatusEl.textContent = data.error;
          expandedLibraryEnabled = false;
          renderLibraryModeState();
          return;
        }

        expandedLibraryEnabled = data.settings?.expandedSoundLibraryEnabled === true;
        renderLibraryModeState();
      }

      async function loadDefaultSounds() {
        if (!currentAdminKey) {
          defaultSoundsEl.innerHTML = '<p class="muted">Enter the admin key to manage default sounds.</p>';
          return;
        }

        const response = await fetch('/api/admin/default-sounds?adminKey=' + encodeURIComponent(currentAdminKey));
        const data = await response.json();

        if (!response.ok) {
          defaultSoundsEl.innerHTML = '<p class="muted">' + data.error + '</p>';
          return;
        }

        expandedLibraryEnabled = data.settings?.expandedSoundLibraryEnabled === true;
        renderLibraryModeState();

        defaultSoundsEl.innerHTML = '';

        renderSoundList(defaultSoundsEl, data.defaultJoinSounds || [], 'join', defaultStatusEl, async (sound) => {
            const toggleResponse = await fetch('/api/admin/default-sounds/toggle', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                adminKey: currentAdminKey,
                file: sound.file,
                soundType: 'join',
                active: sound.active === false,
              }),
            });

            const toggleData = await toggleResponse.json();
            defaultStatusEl.textContent = toggleData.error || 'Default sounds updated.';
            await loadDefaultSounds();
          }, async (sound) => {
            const confirmed = window.confirm('Delete this default sound permanently?');
            if (!confirmed) {
              return;
            }

            const deleteResponse = await fetch('/api/admin/default-sounds/delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                adminKey: currentAdminKey,
                file: sound.file,
                soundType: 'join',
              }),
            });

            const deleteData = await deleteResponse.json();
            defaultStatusEl.textContent = deleteData.error || 'Default sound deleted.';
            await loadDefaultSounds();
          });
        renderSoundList(defaultSoundsEl, data.defaultLeaveSounds || [], 'leave', defaultStatusEl, async (sound) => {
            const toggleResponse = await fetch('/api/admin/default-sounds/toggle', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                adminKey: currentAdminKey,
                file: sound.file,
                soundType: 'leave',
                active: sound.active === false,
              }),
            });

            const toggleData = await toggleResponse.json();
            defaultStatusEl.textContent = toggleData.error || 'Default sounds updated.';
            await loadDefaultSounds();
          }, async (sound) => {
            const confirmed = window.confirm('Delete this default sound permanently?');
            if (!confirmed) {
              return;
            }

            const deleteResponse = await fetch('/api/admin/default-sounds/delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                adminKey: currentAdminKey,
                file: sound.file,
                soundType: 'leave',
              }),
            });

            const deleteData = await deleteResponse.json();
            defaultStatusEl.textContent = deleteData.error || 'Default sound deleted.';
            await loadDefaultSounds();
          });
      }

      async function loadUsers() {
        if (!currentAdminKey) {
          usersEl.innerHTML = '<p class="muted">Enter the admin key to see users and keys.</p>';
          return;
        }

        const response = await fetch('/api/admin/users?adminKey=' + encodeURIComponent(currentAdminKey));
        const data = await response.json();

        if (!response.ok) {
          usersEl.innerHTML = '<p class="muted">' + data.error + '</p>';
          return;
        }

        usersEl.innerHTML = '';
        for (const person of data.people) {
          const div = document.createElement('div');
          div.className = 'user';
          div.innerHTML =
            '<div class="row"><strong>' + person.name + '</strong><span class="muted">Discord ID: ' + person.discordUserId + '</span></div>' +
            '<div class="muted">Manage key: ' + person.manageKey + '</div>';

          renderSoundList(div, person.joinSounds || [], 'join', adminStatusEl, async (sound) => {
              const toggleResponse = await fetch('/api/admin/user-sounds/toggle', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  adminKey: currentAdminKey,
                  discordUserId: person.discordUserId,
                  file: sound.file,
                  soundType: 'join',
                  active: sound.active === false,
                }),
              });

              const toggleData = await toggleResponse.json();
              adminStatusEl.textContent = toggleData.error || ('Updated sounds for ' + person.name + '.');
              await loadUsers();
            }, async (sound) => {
              const confirmed = window.confirm('Delete this sound permanently for ' + person.name + '?');
              if (!confirmed) {
                return;
              }

              const deleteResponse = await fetch('/api/admin/user-sounds/delete', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  adminKey: currentAdminKey,
                  discordUserId: person.discordUserId,
                  file: sound.file,
                  soundType: 'join',
                }),
              });

              const deleteData = await deleteResponse.json();
              adminStatusEl.textContent = deleteData.error || ('Deleted a sound for ' + person.name + '.');
              await loadUsers();
            });
          renderSoundList(div, person.leaveSounds || [], 'leave', adminStatusEl, async (sound) => {
              const toggleResponse = await fetch('/api/admin/user-sounds/toggle', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  adminKey: currentAdminKey,
                  discordUserId: person.discordUserId,
                  file: sound.file,
                  soundType: 'leave',
                  active: sound.active === false,
                }),
              });

              const toggleData = await toggleResponse.json();
              adminStatusEl.textContent = toggleData.error || ('Updated sounds for ' + person.name + '.');
              await loadUsers();
            }, async (sound) => {
              const confirmed = window.confirm('Delete this sound permanently for ' + person.name + '?');
              if (!confirmed) {
                return;
              }

              const deleteResponse = await fetch('/api/admin/user-sounds/delete', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  adminKey: currentAdminKey,
                  discordUserId: person.discordUserId,
                  file: sound.file,
                  soundType: 'leave',
                }),
              });

              const deleteData = await deleteResponse.json();
              adminStatusEl.textContent = deleteData.error || ('Deleted a sound for ' + person.name + '.');
              await loadUsers();
            });

          usersEl.appendChild(div);
        }
      }

      adminLoginFormEl.addEventListener('submit', async (event) => {
        event.preventDefault();
        currentAdminKey = adminKeyEl.value.trim();
        adminStatusEl.textContent = 'Loading admin tools...';
        await loadSettings();
        await loadDefaultSounds();
        await loadUsers();
        adminStatusEl.textContent = 'Admin view loaded.';
      });

      libraryModeButtonEl.addEventListener('click', async () => {
        if (!currentAdminKey) {
          adminStatusEl.textContent = 'Open the admin page first.';
          return;
        }

        const response = await fetch('/api/admin/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            adminKey: currentAdminKey,
            expandedSoundLibraryEnabled: !expandedLibraryEnabled,
          }),
        });

        const data = await response.json();
        adminStatusEl.textContent = data.error || 'Expanded library mode updated.';

        if (response.ok) {
          expandedLibraryEnabled = data.settings?.expandedSoundLibraryEnabled === true;
          renderLibraryModeState();
        }
      });

      defaultUploadFormEl.addEventListener('submit', async (event) => {
        event.preventDefault();

        if (!currentAdminKey) {
          defaultStatusEl.textContent = 'Open the admin page first.';
          return;
        }

        const formData = new FormData(defaultUploadFormEl);
        formData.append('adminKey', currentAdminKey);
        formData.set('soundType', defaultSoundTypeEl.value);
        defaultStatusEl.textContent = 'Uploading and converting...';

        const response = await fetch('/api/admin/default-sounds/upload', {
          method: 'POST',
          body: formData,
        });

        const data = await response.json();
        defaultStatusEl.textContent = data.error || 'Default sound uploaded. Preview it below, then activate it when ready.';

        if (response.ok) {
          defaultUploadFormEl.reset();
          await loadDefaultSounds();
        }
      });

      createUserFormEl.addEventListener('submit', async (event) => {
        event.preventDefault();

        const response = await fetch('/api/admin/create-user', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            adminKey: currentAdminKey,
            name: newNameEl.value.trim(),
            discordUserId: newIdEl.value.trim(),
          }),
        });

        const data = await response.json();
        adminStatusEl.textContent = data.error || ('Created ' + data.person.name + ' with key ' + data.person.manageKey);

        if (response.ok) {
          newNameEl.value = '';
          newIdEl.value = '';
          await loadUsers();
        }
      });

      renderLibraryModeState();
      loadDefaultSounds();
      loadUsers();
    </script>
  </body>
</html>`);
});

app.listen(port, host, () => {
  console.log(`Sound manager running on http://${host}:${port}`);
});
