import dotenv from 'dotenv';

dotenv.config();

function required(key: string): string {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}

function splitHostPort(value: string, fallbackPort: number): { host: string; port: number } {
  const [host, port] = value.split(':');
  return {
    host,
    port: port ? parseInt(port, 10) : fallbackPort,
  };
}

const bind = splitHostPort(process.env.MEDIA_BIND_ADDR ?? '0.0.0.0:40000', 40000);
const advertise = splitHostPort(process.env.MEDIA_ADVERTISE_HOST ?? 'bridge:40000', 40000);

export const config = {
  discordBotToken: required('DISCORD_BOT_TOKEN'),
  discordGuildId: required('DISCORD_GUILD_ID'),
  discordVoiceChannelId: required('DISCORD_VOICE_CHANNEL_ID'),
  discordTextChannelId: required('DISCORD_TEXT_CHANNEL_ID'),
  ariBaseUrl: required('ARI_BASE_URL'),
  ariUsername: required('ARI_USERNAME'),
  ariPassword: required('ARI_PASSWORD'),
  ariApp: process.env.ARI_APP ?? 'blake-bridge',
  mediaBindHost: bind.host,
  mediaBindPort: bind.port,
  mediaAdvertiseHost: advertise.host,
  mediaAdvertisePort: advertise.port,
} as const;
