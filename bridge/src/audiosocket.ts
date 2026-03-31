import net from 'net';
import { EventEmitter } from 'events';
import { createLogger } from './logger.js';

const log = createLogger('audiosocket');

// AudioSocket frame types
const FRAME_TYPE_UUID = 0x01;
const FRAME_TYPE_AUDIO = 0x10;
const FRAME_TYPE_HANGUP = 0x00;
const FRAME_TYPE_ERROR = 0xff;

// AudioSocket header: 1 byte type + 2 bytes length (big-endian)
const HEADER_SIZE = 3;

export interface AudioSocketEvents {
  connection: (session: AudioSocketSession) => void;
}

export class AudioSocketSession extends EventEmitter {
  private socket: net.Socket;
  private buffer: Buffer = Buffer.alloc(0);
  public uuid: string = '';

  constructor(socket: net.Socket) {
    super();
    this.socket = socket;

    socket.on('data', (data) => this.onData(data));
    socket.on('close', () => {
      log.info('AudioSocket connection closed');
      this.emit('hangup');
    });
    socket.on('error', (err) => {
      log.error('AudioSocket socket error', { error: err.message });
      this.emit('hangup');
    });
  }

  private onData(data: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, data]);

    while (this.buffer.length >= HEADER_SIZE) {
      const type = this.buffer[0];
      const payloadLength = this.buffer.readUInt16BE(1);
      const frameSize = HEADER_SIZE + payloadLength;

      if (this.buffer.length < frameSize) {
        break; // Wait for more data
      }

      const payload = this.buffer.subarray(HEADER_SIZE, frameSize);
      this.buffer = this.buffer.subarray(frameSize);

      this.handleFrame(type, payload);
    }
  }

  private handleFrame(type: number, payload: Buffer): void {
    switch (type) {
      case FRAME_TYPE_UUID:
        this.uuid = payload.toString('utf8').replace(/-/g, '');
        log.info('AudioSocket UUID received', { uuid: this.uuid });
        break;

      case FRAME_TYPE_AUDIO:
        this.emit('audio', payload);
        break;

      case FRAME_TYPE_HANGUP:
        log.info('AudioSocket hangup frame received');
        this.emit('hangup');
        break;

      case FRAME_TYPE_ERROR:
        log.error('AudioSocket error frame received', { payload: payload.toString('hex') });
        this.emit('hangup');
        break;

      default:
        log.warn('Unknown AudioSocket frame type', { type });
    }
  }

  /**
   * Send audio data back to Asterisk as an AudioSocket audio frame.
   * Payload must be signed 16-bit linear PCM, 16kHz, mono.
   */
  sendAudio(pcmData: Buffer): void {
    if (this.socket.destroyed) return;

    const header = Buffer.alloc(HEADER_SIZE);
    header[0] = FRAME_TYPE_AUDIO;
    header.writeUInt16BE(pcmData.length, 1);

    this.socket.write(Buffer.concat([header, pcmData]));
  }

  close(): void {
    if (!this.socket.destroyed) {
      this.socket.destroy();
    }
  }
}

export class AudioSocketServer extends EventEmitter {
  private server: net.Server;

  constructor(port: number) {
    super();

    this.server = net.createServer((socket) => {
      log.info('New AudioSocket connection', {
        remote: `${socket.remoteAddress}:${socket.remotePort}`,
      });
      const session = new AudioSocketSession(socket);
      this.emit('connection', session);
    });

    this.server.listen(port, '0.0.0.0', () => {
      log.info(`AudioSocket server listening on port ${port}`);
    });

    this.server.on('error', (err) => {
      log.error('AudioSocket server error', { error: err.message });
    });
  }

  close(): void {
    this.server.close();
  }
}
