import dgram, { RemoteInfo } from 'node:dgram';
import { EventEmitter } from 'node:events';
import { createLogger } from './logger.js';

const log = createLogger('rtp');

export interface RtpPacketEvent {
  payload: Buffer;
  remote: RemoteInfo;
}

export class RtpSocket extends EventEmitter {
  private socket = dgram.createSocket('udp4');
  private sequence = Math.floor(Math.random() * 0xffff);
  private timestamp = Math.floor(Math.random() * 0xffffffff);
  private ssrc = Math.floor(Math.random() * 0xffffffff);

  constructor(private readonly bindHost: string, private readonly bindPort: number) {
    super();
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.socket.once('error', reject);
      this.socket.bind(this.bindPort, this.bindHost, () => {
        this.socket.off('error', reject);
        resolve();
      });
    });

    this.socket.on('message', (message, remote) => {
      if (message.length < 12) {
        return;
      }

      const csrcCount = message[0] & 0x0f;
      const headerLength = 12 + csrcCount * 4;
      if (message.length < headerLength) {
        return;
      }

      let offset = headerLength;
      const hasExtension = (message[0] & 0x10) !== 0;
      if (hasExtension) {
        if (message.length < offset + 4) {
          return;
        }
        const extensionLength = message.readUInt16BE(offset + 2) * 4;
        offset += 4 + extensionLength;
      }

      const hasPadding = (message[0] & 0x20) !== 0;
      let payloadEnd = message.length;
      if (hasPadding) {
        payloadEnd -= message[message.length - 1];
      }

      if (payloadEnd <= offset) {
        return;
      }

      this.emit('packet', {
        payload: message.subarray(offset, payloadEnd),
        remote,
      } satisfies RtpPacketEvent);
    });

    log.info('RTP socket listening', { bindHost: this.bindHost, bindPort: this.bindPort });
  }

  async sendPcmu(payload: Buffer, remoteHost: string, remotePort: number): Promise<void> {
    const packet = Buffer.alloc(12 + payload.length);
    packet[0] = 0x80;
    packet[1] = 0x00;
    packet.writeUInt16BE(this.sequence, 2);
    packet.writeUInt32BE(this.timestamp >>> 0, 4);
    packet.writeUInt32BE(this.ssrc >>> 0, 8);
    payload.copy(packet, 12);

    this.sequence = (this.sequence + 1) & 0xffff;
    this.timestamp = (this.timestamp + payload.length) >>> 0;

    await new Promise<void>((resolve, reject) => {
      this.socket.send(packet, remotePort, remoteHost, (error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  }

  close(): void {
    this.socket.close();
  }
}
