# Discord Bot Deployment

This project is set up to run as one long-lived service with:

- the Discord bot process
- the sound manager web app

## Local run

```bash
npm install
npm start
```

The app loads secrets from `.env` locally. At minimum, set:

```env
DISCORD_TOKEN=your-bot-token
ADMIN_KEY=your-admin-key
PORT=3000
```

## Git-based 24/7 hosting

Push this repo to GitHub, then deploy it to any host that can deploy from a Git repository or Dockerfile.

- Build/start command option:
  - install: `npm ci`
  - start: `npm start`
- Docker option:
  - deploy from the included `Dockerfile`

Important:

- Put `DISCORD_TOKEN` and `ADMIN_KEY` in the host's environment variables, not in git.
- Keep one always-on instance only, or Discord voice connections can fight each other.
