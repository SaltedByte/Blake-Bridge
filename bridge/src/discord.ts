import {
  AudioReceiveStream,
  EndBehaviorType,
  StreamType,
  VoiceConnection,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} from '@discordjs/voice';
import { Client, GatewayIntentBits, TextChannel } from 'discord.js';
import { PassThrough } from 'node:stream';
import { config } from './config.js';
import { createLogger } from './logger.js';
import opus from '@discordjs/opus';

const log = createLogger('discord');
const { OpusEncoder } = opus;

export class DiscordBridge {
  private readonly client: Client;
  private readonly player = createAudioPlayer();
  private readonly receiveDecoder = new OpusEncoder(48000, 2);
  private connection: VoiceConnection | null = null;
  private audioStream: PassThrough | null = null;
  private userStreams = new Map<string, AudioReceiveStream>();
  private onAudioFromDiscord: ((pcm: Buffer) => void) | null = null;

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
        log.info('Discord bot ready', { tag: this.client.user?.tag });
        resolve();
      });
    });
  }

  async joinVoice(onAudioFromDiscord: (pcm: Buffer) => void): Promise<void> {
    this.onAudioFromDiscord = onAudioFromDiscord;

    const guild = this.client.guilds.cache.get(config.discordGuildId)
      ?? await this.client.guilds.fetch(config.discordGuildId);

    this.connection = joinVoiceChannel({
      guildId: config.discordGuildId,
      channelId: config.discordVoiceChannelId,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: false,
    });

    this.connection.on('error', (error) => {
      log.error('Voice connection error', { error: error.message });
    });

    this.connection.on('stateChange', (oldState, newState) => {
      log.info('Voice state changed', { from: oldState.status, to: newState.status });
      if (newState.status === VoiceConnectionStatus.Disconnected) {
        entersState(this.connection!, VoiceConnectionStatus.Connecting, 5_000).catch(() => {
          this.connection?.destroy();
        });
      }
    });

    await entersState(this.connection, VoiceConnectionStatus.Ready, 30_000);
    log.info('Joined Discord voice channel');

    this.connection.subscribe(this.player);

    this.audioStream = new PassThrough();
    const resource = createAudioResource(this.audioStream, {
      inputType: StreamType.Raw,
    });
    this.player.play(resource);

    this.connection.receiver.speaking.on('start', (userId) => {
      if (this.userStreams.has(userId)) {
        return;
      }

      const stream = this.connection!.receiver.subscribe(userId, {
        end: { behavior: EndBehaviorType.Manual },
      });

      this.userStreams.set(userId, stream);
      log.info('Subscribed to Discord user', { userId });

      stream.on('data', (chunk: Buffer) => {
        if (!this.onAudioFromDiscord) {
          return;
        }

        try {
          const pcm = this.receiveDecoder.decode(chunk);
          this.onAudioFromDiscord(pcm);
        } catch {
          // Decode failures are expected around silence and packet loss.
        }
      });

      stream.on('end', () => {
        this.userStreams.delete(userId);
      });
    });

    await this.sendNotification(':telephone_receiver: **Phone connected** - caller joined the voice bridge.');
  }

  sendAudio(frame: Buffer): void {
    if (this.audioStream && !this.audioStream.destroyed) {
      this.audioStream.write(frame);
    }
  }

  async leaveVoice(): Promise<void> {
    for (const stream of this.userStreams.values()) {
      stream.destroy();
    }
    this.userStreams.clear();

    this.player.stop();

    if (this.audioStream) {
      this.audioStream.end();
      this.audioStream = null;
    }

    if (this.connection) {
      this.connection.destroy();
      this.connection = null;
    }

    this.onAudioFromDiscord = null;
    log.info('Left Discord voice channel');
    await this.sendNotification(':telephone: **Phone disconnected** - caller left the voice bridge.');
  }

  async shutdown(): Promise<void> {
    await this.leaveVoice();
    this.client.destroy();
  }

  private async sendNotification(message: string): Promise<void> {
    try {
      const channel = await this.client.channels.fetch(config.discordTextChannelId);
      if (channel instanceof TextChannel) {
        await channel.send(message);
      }
    } catch (error) {
      log.error('Failed to send Discord notification', { error: (error as Error).message });
    }
  }
}
