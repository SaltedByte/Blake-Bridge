import { createLogger } from './logger.js';

const log = createLogger('audio');

// Discord: 48kHz, stereo, signed 16-bit LE
// AudioSocket: 8kHz, mono, signed 16-bit LE (G.711 ulaw transcoded to slin by Asterisk)
// Discord frame: 20ms = 960 samples @ 48kHz = 3840 bytes (stereo s16le)
// AudioSocket frame: 20ms = 160 samples @ 8kHz = 320 bytes (mono s16le)

const DISCORD_SAMPLE_RATE = 48000;
const DISCORD_CHANNELS = 2;
const DISCORD_FRAME_SAMPLES = 960; // 20ms at 48kHz
const DISCORD_FRAME_SIZE = DISCORD_FRAME_SAMPLES * DISCORD_CHANNELS * 2; // 3840 bytes

const AUDIOSOCKET_SAMPLE_RATE = 8000;
const AUDIOSOCKET_FRAME_SAMPLES = 160; // 20ms at 8kHz
const AUDIOSOCKET_FRAME_SIZE = AUDIOSOCKET_FRAME_SAMPLES * 2; // 320 bytes (mono)

const RATIO = DISCORD_SAMPLE_RATE / AUDIOSOCKET_SAMPLE_RATE; // 6

/**
 * Downsample 48kHz stereo PCM to 8kHz mono PCM.
 */
export function discordPcmToAudiosocket(input: Buffer): Buffer {
  const inputSamples = input.length / (2 * DISCORD_CHANNELS);
  const outputSamples = Math.floor(inputSamples / RATIO);
  const output = Buffer.alloc(outputSamples * 2);

  for (let i = 0; i < outputSamples; i++) {
    const srcIdx = Math.floor(i * RATIO);
    const left = input.readInt16LE(srcIdx * 4);
    const right = input.readInt16LE(srcIdx * 4 + 2);
    const mono = Math.round((left + right) / 2);
    output.writeInt16LE(clampInt16(mono), i * 2);
  }

  return output;
}

/**
 * Upsample 8kHz mono PCM to 48kHz stereo PCM.
 * Uses linear interpolation for smoother upsampling.
 */
export function audiosocketPcmToDiscord(input: Buffer): Buffer {
  const inputSamples = input.length / 2;
  const outputSamples = inputSamples * RATIO;
  const output = Buffer.alloc(outputSamples * 2 * DISCORD_CHANNELS);

  for (let i = 0; i < inputSamples; i++) {
    const sample = input.readInt16LE(i * 2);
    const nextSample = (i + 1 < inputSamples) ? input.readInt16LE((i + 1) * 2) : sample;

    for (let j = 0; j < RATIO; j++) {
      // Linear interpolation between current and next sample
      const t = j / RATIO;
      const interpolated = Math.round(sample + (nextSample - sample) * t);
      const outIdx = (i * RATIO + j) * 4;
      output.writeInt16LE(clampInt16(interpolated), outIdx);     // left
      output.writeInt16LE(clampInt16(interpolated), outIdx + 2); // right
    }
  }

  return output;
}

/**
 * Buffers incoming PCM data and emits complete frames of the target size.
 */
export class FrameBuffer {
  private buffer: Buffer = Buffer.alloc(0);
  private frameSize: number;

  constructor(frameSize: number) {
    this.frameSize = frameSize;
  }

  /** Push data in, get complete frames out */
  push(data: Buffer): Buffer[] {
    this.buffer = Buffer.concat([this.buffer, data]);
    const frames: Buffer[] = [];

    while (this.buffer.length >= this.frameSize) {
      frames.push(this.buffer.subarray(0, this.frameSize));
      this.buffer = this.buffer.subarray(this.frameSize);
    }

    return frames;
  }

  clear(): void {
    this.buffer = Buffer.alloc(0);
  }
}

export { DISCORD_FRAME_SIZE, AUDIOSOCKET_FRAME_SIZE };

function clampInt16(value: number): number {
  return Math.max(-32768, Math.min(32767, value));
}
