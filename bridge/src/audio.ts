const DISCORD_CHANNELS = 2;
const RATIO = 6;

const MU_LAW_DECODE_TABLE = new Int16Array(256);

for (let i = 0; i < 256; i++) {
  MU_LAW_DECODE_TABLE[i] = decodeMuLawSample(i);
}

export const PHONE_FRAME_SAMPLES = 160;
export const DISCORD_FRAME_SAMPLES = 960;
export const DISCORD_FRAME_BYTES = DISCORD_FRAME_SAMPLES * DISCORD_CHANNELS * 2;

export class FrameBuffer {
  private buffer = Buffer.alloc(0);

  constructor(private readonly frameSize: number) {}

  push(data: Buffer): Buffer[] {
    this.buffer = Buffer.concat([this.buffer, data]);
    const out: Buffer[] = [];
    while (this.buffer.length >= this.frameSize) {
      out.push(this.buffer.subarray(0, this.frameSize));
      this.buffer = this.buffer.subarray(this.frameSize);
    }
    return out;
  }
}

export function ulawToPcm16(payload: Buffer): Int16Array {
  const pcm = new Int16Array(payload.length);
  for (let i = 0; i < payload.length; i++) {
    pcm[i] = MU_LAW_DECODE_TABLE[payload[i]];
  }
  return pcm;
}

export function pcm16ToUlaw(samples: Int16Array): Buffer {
  const out = Buffer.alloc(samples.length);
  for (let i = 0; i < samples.length; i++) {
    out[i] = encodeMuLawSample(samples[i]);
  }
  return out;
}

export function upsamplePhoneToDiscord(input: Int16Array): Buffer {
  const output = Buffer.alloc(input.length * RATIO * DISCORD_CHANNELS * 2);

  for (let i = 0; i < input.length; i++) {
    const current = input[i];
    const next = i + 1 < input.length ? input[i + 1] : current;

    for (let j = 0; j < RATIO; j++) {
      const t = j / RATIO;
      const sample = clampInt16(Math.round(current + (next - current) * t));
      const offset = (i * RATIO + j) * 4;
      output.writeInt16LE(sample, offset);
      output.writeInt16LE(sample, offset + 2);
    }
  }

  return output;
}

export function downsampleDiscordToPhone(input: Buffer): Int16Array {
  const frames = Math.floor(input.length / 4);
  const output = new Int16Array(Math.floor(frames / RATIO));

  for (let i = 0; i < output.length; i++) {
    const src = i * RATIO;
    const left = input.readInt16LE(src * 4);
    const right = input.readInt16LE(src * 4 + 2);
    output[i] = clampInt16(Math.round((left + right) / 2));
  }

  return output;
}

function decodeMuLawSample(value: number): number {
  value = ~value & 0xff;
  const sign = value & 0x80;
  const exponent = (value >> 4) & 0x07;
  const mantissa = value & 0x0f;
  let sample = ((mantissa << 3) + 0x84) << exponent;
  sample -= 0x84;
  return sign ? -sample : sample;
}

function encodeMuLawSample(sample: number): number {
  const BIAS = 0x84;
  const CLIP = 32635;

  let pcm = Math.max(-CLIP, Math.min(CLIP, sample));
  let sign = 0;
  if (pcm < 0) {
    sign = 0x80;
    pcm = -pcm;
  }

  pcm += BIAS;

  let exponent = 7;
  for (let expMask = 0x4000; (pcm & expMask) === 0 && exponent > 0; exponent--, expMask >>= 1) {
    // Walk down until we find the segment.
  }

  const mantissa = (pcm >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

function clampInt16(value: number): number {
  return Math.max(-32768, Math.min(32767, value));
}
