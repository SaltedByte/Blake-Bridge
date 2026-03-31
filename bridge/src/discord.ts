import {
  Client,
  GatewayIntentBits,
  TextChannel,
} from 'discord.js';
import {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  VoiceConnectionStatus,
  VoiceConnection,
  AudioReceiveStream,
  EndBehaviorType,
  entersState,
  StreamType,
} from '@discordjs/voice';
import { OpusEncoder } from '@discordjs/opus';
import { PassThrough } from 'stream';
import { config } from './config.js';
import { createLogger } from './logger.js';

const log = createLogger('discord');

export class DiscordManager {
  private client: Client;
  private connection: VoiceConnection | null = null;
  private player = createAudioPlayer();
  private audioStream: PassThrough | null = null;
  private userStreams: Map<string, AudioReceiveStream> = new Map();
  private opusDecoder = new OpusEncoder(48000, 2); // 48kHz stereo — Discord's native format
  private onDiscordAudio: ((pcm: Buffer) => void) | null = null;
  private ready = false;

  constructor() {
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildVoiceStates,
      ],
    });
  }

  async start(): Promise<void> {
    await this.client.login(config.discordBotToken);

    await new Promise<void>((resolve) => {
      this.client.once('ready', () => {
        log.info(`Discord bot logged in as ${this.client.user?.tag}`);
        this.ready = true;
        resolve();
      });
    });
  }

  async joinVoice(onAudioFromDiscord: (pcm: Buffer) => void): Promise<void> {
    this.onDiscordAudio = onAudioFromDiscord;

    // Ensure guild is in cache (fetch returns a partial, guilds.cache has the full object with voice adapter)
    const guild = this.client.guilds.cache.get(config.discordGuildId)
      ?? await this.client.guilds.fetch(config.discordGuildId);

    log.info('Guild resolved', { guildId: guild.id, name: guild.name });

    this.connection = joinVoiceChannel({
      channelId: config.discordVoiceChannelId,
      guildId: config.discordGuildId,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: false,
    });

    this.connection.on('error', (error) => {
      log.error('Voice connection error', { error: error.message });
    });

    this.connection.on('stateChange', (oldState, newState) => {
      log.info('Voice connection state change', {
        from: oldState.status,
        to: newState.status,
      });

      if (newState.status === VoiceConnectionStatus.Disconnected) {
        entersState(this.connection!, VoiceConnectionStatus.Connecting, 5_000).catch(() => {
          this.connection?.destroy();
        });
      }
    });

    try {
      await entersState(this.connection, VoiceConnectionStatus.Ready, 30_000);
      log.info('Joined Discord voice channel');
    } catch {
      log.error('Failed to join voice channel within 30s');
      this.connection.destroy();
      this.connection = null;
      throw new Error('Voice connection timeout');
    }

    // Subscribe player to connection
    this.connection.subscribe(this.player);

    // Create a continuous audio stream for sending to Discord
    this.audioStream = new PassThrough();
    const resource = createAudioResource(this.audioStream, {
      inputType: StreamType.Raw, // signed 16-bit LE, 48kHz, stereo
    });
    this.player.play(resource);

    // Listen for speaking users and subscribe to their audio
    this.connection.receiver.speaking.on('start', (userId) => {
      if (this.userStreams.has(userId)) return;

      const stream = this.connection!.receiver.subscribe(userId, {
        end: { behavior: EndBehaviorType.Manual },
      });

      this.userStreams.set(userId, stream);
      log.info('Subscribed to user audio', { userId });

      stream.on('data', (chunk: Buffer) => {
        // Discord receiver emits raw Opus packets — decode to 48kHz stereo s16le PCM
        if (this.onDiscordAudio) {
          try {
            const pcm = this.opusDecoder.decode(chunk);
            this.onDiscordAudio(pcm);
          } catch (err) {
            // Occasional decode errors are normal (silence packets, etc.)
          }
        }
      });

      stream.on('end', () => {
        this.userStreams.delete(userId);
        log.info('User audio stream ended', { userId });
      });
    });

    await this.sendNotification(':telephone_receiver: **Phone connected** — caller has joined the voice channel.');
  }

  /**
   * Send PCM audio data to Discord voice channel.
   * Expects signed 16-bit LE, 48kHz, stereo.
   */
  sendAudio(pcmData: Buffer): void {
    if (this.audioStream && !this.audioStream.destroyed) {
      this.audioStream.write(pcmData);
    }
  }

  async leaveVoice(): Promise<void> {
    // Clean up user streams
    for (const [userId, stream] of this.userStreams) {
      stream.destroy();
    }
    this.userStreams.clear();

    // Stop player
    this.player.stop();

    // Close audio stream
    if (this.audioStream) {
      this.audioStream.end();
      this.audioStream = null;
    }

    // Destroy voice connection
    if (this.connection) {
      this.connection.destroy();
      this.connection = null;
    }

    this.onDiscordAudio = null;

    log.info('Left Discord voice channel');
    await this.sendNotification(':telephone: **Phone disconnected** — caller has left the voice channel.');
  }

  private async sendNotification(message: string): Promise<void> {
    try {
      const channel = await this.client.channels.fetch(config.discordTextChannelId);
      if (channel && channel instanceof TextChannel) {
        await channel.send(message);
      }
    } catch (err) {
      log.error('Failed to send notification', { error: (err as Error).message });
    }
  }

  async shutdown(): Promise<void> {
    await this.leaveVoice();
    this.client.destroy();
    log.info('Discord client shut down');
  }
}
