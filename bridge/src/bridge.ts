import { AudioSocketSession } from './audiosocket.js';
import { DiscordManager } from './discord.js';
import { audiosocketPcmToDiscord, discordPcmToAudiosocket, FrameBuffer, DISCORD_FRAME_SIZE, AUDIOSOCKET_FRAME_SIZE } from './audio.js';
import { createLogger } from './logger.js';

const log = createLogger('bridge');

export class Bridge {
  private discord: DiscordManager;
  private activeSession: AudioSocketSession | null = null;

  constructor(discord: DiscordManager) {
    this.discord = discord;
  }

  get isActive(): boolean {
    return this.activeSession !== null;
  }

  async handleNewSession(session: AudioSocketSession): Promise<void> {
    if (this.activeSession) {
      log.warn('New AudioSocket connection while bridge is active — tearing down old session');
      await this.teardown();
    }

    this.activeSession = session;
    log.info('Starting bridge session');

    // Frame buffer for Phone → Discord direction
    // Collects upsampled PCM into 20ms Discord frames (3840 bytes)
    const toDiscordBuffer = new FrameBuffer(DISCORD_FRAME_SIZE);

    // Phone → Discord: receive audio from AudioSocket, upsample, frame, send to Discord
    session.on('audio', (pcmData: Buffer) => {
      const discordPcm = audiosocketPcmToDiscord(pcmData);
      const frames = toDiscordBuffer.push(discordPcm);
      for (const frame of frames) {
        this.discord.sendAudio(frame);
      }
    });

    // Hangup detection
    session.on('hangup', () => {
      log.info('Hangup detected — tearing down bridge');
      this.teardown().catch((err) => {
        log.error('Error during teardown', { error: (err as Error).message });
      });
    });

    // Frame buffer for Discord → Phone direction
    const toPhoneBuffer = new FrameBuffer(AUDIOSOCKET_FRAME_SIZE);

    // Join Discord voice and set up Discord → Phone audio flow
    try {
      await this.discord.joinVoice((pcm48kStereo: Buffer) => {
        // Discord → Phone: already decoded to 48kHz stereo PCM by DiscordManager
        // Downsample to 16kHz mono for AudioSocket/Asterisk
        const pcmForPhone = discordPcmToAudiosocket(pcm48kStereo);
        const frames = toPhoneBuffer.push(pcmForPhone);
        for (const frame of frames) {
          session.sendAudio(frame);
        }
      });
    } catch (err) {
      log.error('Failed to join Discord voice', { error: (err as Error).message });
      session.close();
      this.activeSession = null;
    }
  }

  async teardown(): Promise<void> {
    if (!this.activeSession) return;

    const session = this.activeSession;
    this.activeSession = null;

    session.close();
    await this.discord.leaveVoice();

    log.info('Bridge session torn down');
  }
}
