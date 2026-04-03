import { AriClient } from './ari.js';
import { DISCORD_FRAME_BYTES, FrameBuffer, downsampleDiscordToPhone, pcm16ToUlaw, ulawToPcm16, upsamplePhoneToDiscord } from './audio.js';
import { config } from './config.js';
import { DiscordBridge } from './discord.js';
import { createLogger } from './logger.js';
import { RtpSocket } from './rtp.js';

const log = createLogger('main');

interface ActiveCall {
  callChannelId: string;
  externalChannelId: string;
  bridgeId: string;
  remoteHost: string;
  remotePort: number;
}

async function main(): Promise<void> {
  const ari = new AriClient();
  const discord = new DiscordBridge();
  const rtp = new RtpSocket(config.mediaBindHost, config.mediaBindPort);

  let activeCall: ActiveCall | null = null;
  const toDiscordFrames = new FrameBuffer(DISCORD_FRAME_BYTES);

  await discord.start();
  await rtp.start();
  await ari.start();

  rtp.on('packet', async ({ payload }) => {
    if (!activeCall) {
      return;
    }

    const pcm8 = ulawToPcm16(payload);
    const discordPcm = upsamplePhoneToDiscord(pcm8);
    const frames = toDiscordFrames.push(discordPcm);
    for (const frame of frames) {
      discord.sendAudio(frame);
    }
  });

  ari.on('event', async (event: { type: string; application?: string; channel?: { id: string; name: string } }) => {
    if (!event.channel || event.application !== config.ariApp) {
      return;
    }

    if (event.type === 'StasisStart') {
      if (event.channel.name.startsWith('UnicastRTP/')) {
        return;
      }

      if (activeCall) {
        log.warn('Rejecting call because one is already active', { channelId: event.channel.id });
        await ari.hangupChannel(event.channel.id).catch(() => undefined);
        return;
      }

      try {
        const bridgeId = `bridge-${Date.now()}`;
        await ari.createBridge(bridgeId);
        await ari.addChannelToBridge(bridgeId, event.channel.id);

        const external = await ari.createExternalMedia();
        await ari.addChannelToBridge(bridgeId, external.id);

        const remoteHost = await ari.getChannelVar(external.id, 'UNICASTRTP_LOCAL_ADDRESS');
        const remotePort = parseInt(await ari.getChannelVar(external.id, 'UNICASTRTP_LOCAL_PORT'), 10);

        await discord.joinVoice(async (pcm48: Buffer) => {
          if (!activeCall) {
            return;
          }

          const phonePcm = downsampleDiscordToPhone(pcm48);
          const ulaw = pcm16ToUlaw(phonePcm);
          await rtp.sendPcmu(ulaw, activeCall.remoteHost, activeCall.remotePort);
        });

        activeCall = {
          callChannelId: event.channel.id,
          externalChannelId: external.id,
          bridgeId,
          remoteHost,
          remotePort,
        };

        log.info('Call bridged', {
          callChannelId: activeCall.callChannelId,
          externalChannelId: activeCall.externalChannelId,
          bridgeId: activeCall.bridgeId,
          remoteHost: activeCall.remoteHost,
          remotePort: activeCall.remotePort,
        });
      } catch (error) {
        log.error('Failed to start active call', { error: (error as Error).message, channelId: event.channel.id });
        await discord.leaveVoice().catch(() => undefined);
        await ari.hangupChannel(event.channel.id).catch(() => undefined);
      }
    }

    if (event.type === 'StasisEnd' && activeCall) {
      if (event.channel.id === activeCall.callChannelId || event.channel.id === activeCall.externalChannelId) {
        const endedCall = activeCall;
        activeCall = null;
        await discord.leaveVoice().catch(() => undefined);
        await ari.deleteBridge(endedCall.bridgeId).catch(() => undefined);
        if (event.channel.id !== endedCall.externalChannelId) {
          await ari.hangupChannel(endedCall.externalChannelId).catch(() => undefined);
        }
        log.info('Call torn down', { channelId: event.channel.id });
      }
    }
  });

  log.info('Blake Bridge ARI service ready', {
    ariBaseUrl: config.ariBaseUrl,
    mediaBindHost: config.mediaBindHost,
    mediaBindPort: config.mediaBindPort,
  });
}

main().catch((error) => {
  log.error('Fatal bridge error', { error: (error as Error).message, stack: (error as Error).stack ?? '' });
  process.exit(1);
});
