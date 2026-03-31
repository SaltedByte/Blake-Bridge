import dotenv from 'dotenv';
dotenv.config();

function required(key: string): string {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}

export const config = {
  // VoIP.ms (not used by bridge directly, but available)
  voipmsServer: process.env.VOIPMS_SERVER ?? '',

  // Bridge security
  bridgePin: required('BRIDGE_PIN'),
  callerWhitelist: required('CALLER_WHITELIST').split(',').map(n => n.trim()),

  // Discord
  discordBotToken: required('DISCORD_BOT_TOKEN'),
  discordGuildId: required('DISCORD_GUILD_ID'),
  discordVoiceChannelId: required('DISCORD_VOICE_CHANNEL_ID'),
  discordTextChannelId: required('DISCORD_TEXT_CHANNEL_ID'),

  // AudioSocket
  audiosocketPort: parseInt(process.env.AUDIOSOCKET_LISTEN_PORT ?? '9092', 10),
  audiosocketUuid: required('AUDIOSOCKET_UUID'),
} as const;
