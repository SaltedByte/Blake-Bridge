# Discord–PSTN Voice Bridge

## Requirements & Implementation Specification

**Version:** 1.0
**Date:** 2026-03-30
**Author:** Andrew Lucas / Claude

---

## 1. Overview

### 1.1 Problem Statement

A friend stationed on a civilian resupply ship (Guam ↔ Japan route) has reliable cellular voice coverage but poor/unusable internet. He needs a way to join Discord voice channels via a standard phone call over the PSTN so he can talk with friends while underway or in port.

### 1.2 Solution Summary

A self-hosted Docker stack running on a Mac Mini (M4, Docker Desktop) that:

1. Accepts an inbound PSTN phone call via a SIP trunk (VoIP.ms DID)
2. Authenticates the caller via caller ID whitelist + PIN entry
3. Bridges the authenticated caller's audio into a configured Discord voice channel
4. Tears down the bridge and leaves the Discord channel when the caller hangs up

### 1.3 Design Principles

- **Single-user, single-call**: No concurrent call support needed. One caller at a time.
- **Voice-only**: No TTS/STT, no text relay, no outbound calling.
- **Minimal infrastructure**: Smallest possible PBX footprint — just enough to terminate SIP, play IVR prompts, and hand off audio.
- **Cheap to operate**: Target < $5/month running cost at < 5 hours/month usage.
- **Dockerized**: Entire stack runs as a `docker compose` deployment on the Mac Mini.

---

## 2. Architecture

### 2.1 High-Level Component Diagram

```
[Friend's Phone]
      │
      │  PSTN call
      ▼
[VoIP.ms DID] ──SIP/RTP──▶ [Asterisk Container]
                                │
                                │  1. Caller ID check
                                │  2. PIN IVR
                                │  3. Authenticated → bridge
                                │
                                ▼
                         [Bridge Service Container]
                            (Node.js / TypeScript)
                                │
                                │  Receives RTP audio from Asterisk (via ARI or AudioSocket)
                                │  Sends/receives Opus audio to/from Discord
                                │
                                ▼
                         [Discord Voice Channel]
```

### 2.2 Containers

The stack consists of two containers managed by `docker compose`:

| Container | Image / Base | Role |
|-----------|-------------|------|
| `asterisk` | `debian:bookworm-slim` + Asterisk 20 built from source (ARM64) | SIP endpoint, IVR, caller auth, audio handoff |
| `bridge` | `node:20-slim` | Discord bot + audio bridge logic |

> **Why Asterisk over FreeSWITCH?** For this single-user use case either works. Asterisk is chosen because: (a) its ARI (Asterisk REST Interface) or AudioSocket protocol provides a clean way to stream raw audio to an external process, (b) better ARM64/macOS Docker support, (c) simpler configuration for a single-extension setup.

### 2.3 Network Topology

```
Internet ──▶ Home Router ──▶ Mac Mini (Docker Desktop)
                │
                ├── UDP 5060  → asterisk container (SIP signaling)
                ├── UDP 10000-10100 → asterisk container (RTP media)
                └── TCP 443 outbound → Discord API/Gateway (bridge container)
```

**Port forwarding required on home router:**

| Protocol | External Port(s) | Internal Target | Purpose |
|----------|-------------------|-----------------|---------|
| UDP | 5060 | asterisk:5060 | SIP signaling |
| UDP | 10000–10100 | asterisk:10000–10100 | RTP media (audio) |

> The RTP range is intentionally small (101 ports). Since only one call is ever active, we only need a single RTP stream (2 ports — one for each direction), but Asterisk allocates from a range. 101 ports is plenty with massive headroom.

The bridge container needs **no inbound ports** — it connects outbound to Discord's voice gateway over WebSocket/UDP.

---

## 3. Telephony Layer (Asterisk)

### 3.1 SIP Trunk Configuration

**Provider:** VoIP.ms (recommended)

- **Cost estimate:** ~$0.85/month DID + ~$0.009/min inbound = **~$3.55/month** at 5 hours usage
- **Protocol:** SIP over UDP (registration-based)
- **Codec:** G.711 µ-law (PCMU) — universal PSTN codec, Asterisk default
- **Registration:** Asterisk registers to VoIP.ms SIP server as a client

**Alternative providers** (drop-in replacements — only SIP trunk config changes):

| Provider | DID Cost | Inbound/min | ~Monthly (5hr) |
|----------|----------|-------------|-----------------|
| VoIP.ms | $0.85 | $0.009 | $3.55 |
| Telnyx | $1.00 | $0.01 | $4.00 |
| Twilio | $1.15 | $0.0085 | $3.70 |

### 3.2 Asterisk Configuration Files

All config files will live in a `config/asterisk/` directory mounted into the container.

#### `pjsip.conf` — SIP trunk to VoIP.ms

```ini
; === Transport ===
[transport-udp]
type=transport
protocol=udp
bind=0.0.0.0:5060

; === VoIP.ms Registration ===
[voipms]
type=registration
transport=transport-udp
outbound_auth=voipms-auth
server_uri=sip:${VOIPMS_SERVER}
client_uri=sip:${VOIPMS_USERNAME}@${VOIPMS_SERVER}
retry_interval=60

[voipms-auth]
type=auth
auth_type=userpass
username=${VOIPMS_USERNAME}
password=${VOIPMS_PASSWORD}

[voipms-endpoint]
type=endpoint
transport=transport-udp
context=inbound
disallow=all
allow=ulaw
outbound_auth=voipms-auth
aors=voipms-aor
from_user=${VOIPMS_USERNAME}
from_domain=${VOIPMS_SERVER}

[voipms-aor]
type=aor
contact=sip:${VOIPMS_SERVER}

[voipms-identify]
type=identify
endpoint=voipms-endpoint
match=${VOIPMS_SERVER}
```

#### `extensions.conf` — Dialplan (IVR + Auth + Bridge)

```ini
[inbound]
; Step 1: Caller ID whitelist check
exten => _X.,1,NoOp(Incoming call from ${CALLERID(num)})
 same => n,Set(ALLOWED=0)
 same => n,AGI(check_callerid.sh,${CALLERID(num)})
 same => n,GotoIf($[${ALLOWED}=1]?pin_entry,s,1)
 same => n,Playback(ss-noservice)
 same => n,Hangup()

[pin_entry]
; Step 2: PIN authentication (3 attempts)
exten => s,1,Set(ATTEMPTS=0)
 same => n(ask_pin),Read(ENTERED_PIN,enter-password,6,,1,10)
 same => n,GotoIf($["${ENTERED_PIN}"="${BRIDGE_PIN}"]?bridge_call,s,1)
 same => n,Set(ATTEMPTS=$[${ATTEMPTS}+1])
 same => n,GotoIf($[${ATTEMPTS}<3]?ask_pin)
 same => n,Playback(vm-goodbye)
 same => n,Hangup()

[bridge_call]
; Step 3: Hand off audio to bridge service via AudioSocket
exten => s,1,NoOp(Authenticated — bridging to Discord)
 same => n,Answer()
 same => n,Playback(beep)
 same => n,AudioSocket(${BRIDGE_AUDIOSOCKET_ID},bridge:9092)
 same => n,Hangup()
```

> **AudioSocket** is an Asterisk channel driver that streams raw signed linear 16-bit PCM audio over a TCP socket. This is the cleanest way to get audio out of Asterisk and into a custom application without ARI complexity. The bridge container listens on port 9092.

### 3.3 Caller ID Whitelist

Stored as a simple text file (`config/whitelist.txt`):

```
+16715551234
+16715555678
```

The `check_callerid.sh` AGI script reads this file and sets the `ALLOWED` channel variable.

### 3.4 IVR Prompt Flow

```
Inbound call
  │
  ├─ Caller ID not in whitelist → play rejection tone → hang up
  │
  ├─ Caller ID whitelisted →
  │     │
  │     ├─ "Enter your passcode"
  │     │
  │     ├─ Correct PIN → beep → bridge to Discord
  │     │
  │     ├─ Wrong PIN (attempt < 3) → retry
  │     │
  │     └─ Wrong PIN (attempt 3) → "Goodbye" → hang up
```

### 3.5 Audio Format Pipeline

```
PSTN → G.711 µ-law (8kHz) → Asterisk transcodes → slin16 (16kHz signed linear PCM)
  → AudioSocket TCP stream → Bridge Service
  → Opus encode (48kHz) → Discord voice channel

Discord voice channel → Opus decode → slin16 → AudioSocket → Asterisk
  → G.711 µ-law → PSTN
```

> Note: PSTN audio is inherently 8kHz narrowband. The caller will sound like a phone call to Discord users. Discord audio sent back will be downsampled to 8kHz for the phone — acceptable quality for voice chat.

---

## 4. Bridge Service (Node.js / TypeScript)

### 4.1 Responsibilities

1. Listen for AudioSocket connections from Asterisk on TCP port 9092
2. On connection: join the configured Discord voice channel
3. Bidirectionally transcode and stream audio between AudioSocket (slin16 PCM) and Discord (Opus)
4. On AudioSocket disconnect (caller hangup): leave the Discord voice channel
5. Post a notification message in a configured Discord text channel on connect/disconnect

### 4.2 Dependencies

```json
{
  "dependencies": {
    "discord.js": "^14.x",
    "@discordjs/voice": "^0.18.x",
    "@discordjs/opus": "^0.9.x",
    "sodium-native": "^4.x",
    "dotenv": "^16.x"
  },
  "devDependencies": {
    "typescript": "^5.x",
    "@types/node": "^20.x",
    "tsx": "^4.x"
  }
}
```

### 4.3 Core Module Structure

```
src/
├── index.ts              # Entry point — starts AudioSocket server + Discord client
├── audiosocket.ts        # AudioSocket TCP server — parses Asterisk's AudioSocket protocol
├── discord.ts            # Discord bot — voice channel join/leave, audio send/receive
├── bridge.ts             # Glue: connects AudioSocket stream ↔ Discord voice stream
├── audio.ts              # PCM ↔ Opus transcoding utilities
├── config.ts             # Environment variable loader + validation
└── logger.ts             # Simple structured logger
```

### 4.4 AudioSocket Protocol

AudioSocket is a simple binary protocol over TCP:

```
Each frame:
  [1 byte]  type:   0x01 = UUID, 0x10 = audio, 0x00 = hangup, 0xFF = error
  [2 bytes] length:  big-endian uint16, payload length
  [N bytes] payload: raw data

Audio payload: signed 16-bit linear PCM, 16kHz, mono
```

The bridge service must:

- Parse incoming frames and extract audio payloads (type `0x10`)
- Detect hangup frames (type `0x00`) to trigger disconnect
- Send audio back to Asterisk as AudioSocket frames (type `0x10`)

### 4.5 Discord Voice Integration

Using `@discordjs/voice`:

```typescript
// Pseudocode — key flow
import { joinVoiceChannel, createAudioPlayer, createAudioResource, VoiceConnectionStatus } from '@discordjs/voice';

// On AudioSocket connection:
const connection = joinVoiceChannel({
  channelId: config.DISCORD_VOICE_CHANNEL_ID,
  guildId: config.DISCORD_GUILD_ID,
  adapterCreator: guild.voiceAdapterCreator,
  selfDeaf: false,  // Must not be deafened — we need to receive audio
});

// Send audio TO Discord:
// AudioSocket slin16 PCM → Opus encode → AudioPlayer → Discord
const player = createAudioPlayer();
connection.subscribe(player);
// Feed PCM frames from AudioSocket into a Readable stream → createAudioResource()

// Receive audio FROM Discord:
// Discord → Opus stream → decode to PCM → AudioSocket frames → Asterisk
connection.receiver.subscribe(userId, { end: { behavior: EndBehaviorType.Manual } });
```

### 4.6 Audio Mixing (Discord → Phone)

Discord provides separate audio streams per user. Since the phone caller needs to hear everyone in the channel, the bridge must:

1. Subscribe to all user audio streams in the voice channel
2. Decode each Opus stream to PCM
3. Mix all PCM streams (sum samples, clamp to int16 range)
4. Downsample from 48kHz stereo (Discord native) to 16kHz mono (AudioSocket)
5. Send mixed frames to Asterisk via AudioSocket

> This is the most technically complex part of the bridge. A simple additive mixer with clipping prevention is sufficient for a small group of users.

### 4.7 Event Lifecycle

```
1. Asterisk receives inbound call
2. Caller passes CID + PIN checks
3. Asterisk opens AudioSocket connection to bridge:9092
4. Bridge detects new AudioSocket connection
5. Bridge joins Discord voice channel
6. Bridge posts "[Phone] Connected" in text channel
7. Audio flows bidirectionally
8. Caller hangs up → Asterisk sends hangup frame (0x00) / TCP closes
9. Bridge detects disconnect
10. Bridge leaves Discord voice channel immediately
11. Bridge posts "[Phone] Disconnected" in text channel
12. Bridge returns to idle, listening for next AudioSocket connection
```

---

## 5. Configuration

All configuration via environment variables in a `.env` file (not committed to repo).

```env
# === VoIP.ms SIP Trunk ===
VOIPMS_SERVER=chicago3.voip.ms        # Nearest POP — pick during VoIP.ms setup
VOIPMS_USERNAME=100000_mysubaccount
VOIPMS_PASSWORD=supersecretpassword

# === Bridge Security ===
BRIDGE_PIN=123456                      # 4-6 digit PIN for IVR
CALLER_WHITELIST=+16715551234,+16715555678   # Comma-separated CIDs (also in whitelist.txt)

# === Discord ===
DISCORD_BOT_TOKEN=MTIz...your-bot-token
DISCORD_GUILD_ID=123456789012345678     # Server ID
DISCORD_VOICE_CHANNEL_ID=123456789012345678  # Voice channel to bridge into
DISCORD_TEXT_CHANNEL_ID=123456789012345678    # Text channel for connect/disconnect notifications

# === AudioSocket ===
AUDIOSOCKET_LISTEN_PORT=9092
AUDIOSOCKET_UUID=some-uuid-v4          # Must match ${BRIDGE_AUDIOSOCKET_ID} in Asterisk dialplan

# === Asterisk (used in container config templating) ===
ASTERISK_SIP_PORT=5060
ASTERISK_RTP_START=10000
ASTERISK_RTP_END=10100
```

---

## 6. Docker Compose

```yaml
version: "3.8"

services:
  asterisk:
    build:
      context: ./asterisk
      dockerfile: Dockerfile
    container_name: voip-asterisk
    restart: unless-stopped
    network_mode: host  # Simplifies SIP NAT traversal
    env_file: .env
    volumes:
      - ./config/asterisk:/etc/asterisk/custom:ro
      - ./config/whitelist.txt:/etc/asterisk/whitelist.txt:ro
    # network_mode: host means no port mapping needed —
    # ports 5060/udp and 10000-10100/udp are directly exposed

  bridge:
    build:
      context: ./bridge
      dockerfile: Dockerfile
    container_name: voip-bridge
    restart: unless-stopped
    env_file: .env
    ports:
      - "9092:9092"  # AudioSocket — only needs to be reachable from asterisk container
    depends_on:
      - asterisk
```

> **`network_mode: host` for Asterisk:** SIP and RTP are notoriously difficult behind Docker's NAT. Using host networking on the Asterisk container avoids double-NAT issues (home router NAT + Docker NAT). The bridge container can use normal Docker networking since it only makes outbound connections to Discord and receives inbound connections from the Asterisk container on the same host.

> **Docker Desktop on macOS note:** `network_mode: host` behaves differently on Docker Desktop for Mac than on Linux — it maps to the VM's network, not the true host. We may need to use standard port mapping instead and configure Asterisk's `external_media_address` and `external_signaling_address` in `pjsip.conf` to point to the Mac's LAN IP. This will be tested during implementation and the config adjusted accordingly.

---

## 7. Dockerfiles

### 7.1 Asterisk

```dockerfile
FROM debian:bookworm-slim

RUN apt-get update && apt-get install -y \
    build-essential wget libssl-dev libncurses-dev libnewt-dev \
    libxml2-dev libsqlite3-dev uuid-dev libjansson-dev \
    && rm -rf /var/lib/apt/lists/*

# Build Asterisk 20 LTS from source (ARM64 compatible)
ARG ASTERISK_VERSION=20.11.0
RUN cd /usr/src \
    && wget https://downloads.asterisk.org/pub/telephony/asterisk/asterisk-${ASTERISK_VERSION}.tar.gz \
    && tar xzf asterisk-${ASTERISK_VERSION}.tar.gz \
    && cd asterisk-${ASTERISK_VERSION} \
    && ./configure --with-jansson-bundled \
    && make menuselect.makeopts \
    && menuselect/menuselect \
       --enable res_audiosocket \
       --enable chan_audiosocket \
       --enable codec_ulaw \
       --enable codec_alaw \
       --enable res_pjsip \
       menuselect.makeopts \
    && make -j$(nproc) \
    && make install \
    && make samples \
    && rm -rf /usr/src/asterisk*

COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

ENTRYPOINT ["/entrypoint.sh"]
CMD ["asterisk", "-fvvv"]
```

The `entrypoint.sh` script will template environment variables into the Asterisk config files before starting Asterisk.

### 7.2 Bridge

```dockerfile
FROM node:20-slim

RUN apt-get update && apt-get install -y \
    python3 make g++ libopus-dev libsodium-dev \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src/ ./src/

RUN npm run build

CMD ["node", "dist/index.js"]
```

---

## 8. Security Considerations

### 8.1 Authentication Layers

| Layer | Mechanism | Bypass Impact |
|-------|-----------|---------------|
| 1 — Caller ID | Whitelist check before any IVR interaction | Unknown callers get immediate rejection tone — no indication a bridge exists |
| 2 — PIN | 4-6 digit DTMF entry, 3 attempts max | Whitelisted caller without PIN cannot bridge |

### 8.2 Network Security

- **SIP port (5060):** Exposed to internet. Asterisk's `pjsip.conf` `identify` section ensures only traffic from VoIP.ms servers is accepted. All other SIP traffic is dropped.
- **RTP ports (10000-10100):** Only carry media once a SIP session is established.
- **AudioSocket (9092):** Internal only — not exposed outside the Docker host. Communication between Asterisk and bridge containers.
- **Discord bot token:** Stored in `.env`, never committed. Bot has minimal permissions (Connect, Speak, Send Messages in one channel).

### 8.3 Fail2ban / Rate Limiting

For a single-user system, full fail2ban is overkill. However, the Asterisk dialplan already implements rate limiting via:

- Caller ID rejection (no interaction allowed for unknown numbers)
- 3-attempt PIN limit with hangup

If SIP scanning becomes an issue (bots probing port 5060), an optional `iptables` rule or Asterisk `acl.conf` can restrict SIP traffic to VoIP.ms IP ranges only.

### 8.4 Discord Bot Permissions

Minimum required bot permissions (integer: `3146752`):

- `Connect` — join voice channels
- `Speak` — send audio to voice channel
- `Send Messages` — post connect/disconnect notifications
- `Use Voice Activity` — transmit without push-to-talk

The bot should be added to only the target server with these scoped permissions.

---

## 9. Discord Bot Setup

Steps for setting up the Discord bot (to be done manually before deployment):

1. Go to https://discord.com/developers/applications
2. Create a new application (e.g., "Phone Bridge")
3. Go to "Bot" tab → create bot → copy token → save as `DISCORD_BOT_TOKEN` in `.env`
4. Under "Privileged Gateway Intents" — enable **Server Members Intent** and **Message Content Intent** (message content only needed if adding admin commands later)
5. Go to "OAuth2" → "URL Generator"
   - Scopes: `bot`
   - Permissions: `Connect`, `Speak`, `Send Messages`, `Use Voice Activity`
6. Use generated URL to invite bot to your server
7. Copy the server (guild) ID → `DISCORD_GUILD_ID`
8. Copy the target voice channel ID → `DISCORD_VOICE_CHANNEL_ID`
9. Copy the text notification channel ID → `DISCORD_TEXT_CHANNEL_ID`

---

## 10. VoIP.ms Setup

Steps for setting up the VoIP.ms SIP trunk:

1. Create a VoIP.ms account at https://voip.ms
2. Add funds ($15 minimum, lasts months at this usage)
3. **Create a Sub Account:**
   - Main menu → Sub Accounts → Create Sub Account
   - Pick a username/password → these become `VOIPMS_USERNAME` / `VOIPMS_PASSWORD`
   - Protocol: SIP/UDP
   - Device Type: Asterisk/PBX
   - Allowed Codecs: G.711 µ-law
   - CallerID: Leave default or set to your DID once purchased
4. **Purchase a DID:**
   - DID Numbers → Order DID
   - Pick a US number (area code doesn't matter for inbound — pick one near your server for lowest latency)
   - Route the DID to your sub account
5. **Note the SIP server:**
   - Sub Accounts → select your sub account → note the "Server" field (e.g., `chicago3.voip.ms`)
   - This becomes `VOIPMS_SERVER`
6. **NAT settings:** In sub account settings, set "NAT" to "Route" or "Yes"

---

## 11. Repository Structure

```
discord-phone-bridge/
├── README.md                     # Quick start guide
├── REQUIREMENTS.md               # This document
├── docker-compose.yml
├── .env.example                  # Template with all variables, no secrets
├── .gitignore                    # .env, node_modules, dist, etc.
│
├── asterisk/
│   ├── Dockerfile
│   ├── entrypoint.sh             # Templates env vars into configs, starts Asterisk
│   └── config/
│       ├── pjsip.conf
│       ├── extensions.conf
│       ├── rtp.conf              # RTP port range
│       ├── modules.conf          # Only load needed modules
│       ├── agi-bin/
│       │   └── check_callerid.sh # Caller ID whitelist AGI script
│       └── sounds/               # Optional: custom IVR prompts
│
├── bridge/
│   ├── Dockerfile
│   ├── package.json
│   ├── tsconfig.json
│   └── src/
│       ├── index.ts
│       ├── audiosocket.ts
│       ├── discord.ts
│       ├── bridge.ts
│       ├── audio.ts
│       ├── config.ts
│       └── logger.ts
│
└── config/
    └── whitelist.txt             # Caller ID whitelist (one number per line)
```

---

## 12. Testing Plan

### 12.1 Unit Tests

- AudioSocket frame parser: correctly parses UUID, audio, and hangup frames
- Audio mixer: correctly sums and clamps PCM samples from multiple sources
- Config validation: rejects missing/invalid environment variables
- Caller ID whitelist parser: handles edge cases (spaces, country codes, empty lines)

### 12.2 Integration Tests (Manual)

| # | Test | Expected Result |
|---|------|-----------------|
| 1 | Call DID from non-whitelisted number | Rejection tone, immediate hangup |
| 2 | Call DID from whitelisted number, enter wrong PIN 3x | "Goodbye" message, hangup |
| 3 | Call DID from whitelisted number, enter correct PIN | Beep, bot joins Discord voice channel, audio flows |
| 4 | Speak into phone while in Discord channel | Discord users hear phone audio |
| 5 | Discord users speak while phone is connected | Phone caller hears Discord audio (mixed) |
| 6 | Hang up phone | Bot immediately leaves Discord voice channel |
| 7 | Call in when nobody is in Discord voice channel | Bot joins (empty channel), bridges audio — anyone joining later hears the caller |
| 8 | Two rapid call/hangup cycles | Bot correctly joins and leaves each time without zombie connections |

### 12.3 Local Testing Without VoIP.ms

For development, you can test without a real SIP trunk:

- Use a free SIP softphone (e.g., Oem, Zoiper, Oem) to register as a local SIP extension on Asterisk
- Configure a local test extension in `pjsip.conf` that routes to the same `[inbound]` context
- This lets you test the full IVR → PIN → AudioSocket → Discord flow without spending money

---

## 13. Known Limitations & Future Considerations

### 13.1 Current Scope Limitations

- **No outbound calling:** Discord users cannot call the phone user. Inbound only.
- **No text relay:** Discord text chat is not relayed to the phone caller.
- **Single call:** Only one phone call can be bridged at a time.
- **Phone audio quality:** PSTN is 8kHz narrowband — the caller will sound like a phone call to Discord users. This is inherent to PSTN and cannot be improved.

### 13.2 Docker Desktop macOS Caveats

- `network_mode: host` on Docker Desktop for Mac runs inside a Linux VM, not the true macOS host. If SIP registration or RTP media fails, the fallback is:
  1. Use standard port mapping (`ports:` in compose)
  2. Set `external_media_address` and `external_signaling_address` in `pjsip.conf` to the Mac's LAN IP
  3. Ensure the router forwards to that LAN IP
- This will be the first thing validated during implementation.

### 13.3 Potential Future Enhancements (Not In Scope)

- Outbound calling: Discord slash command to call the friend's phone
- Multiple voice channels: Bridge to different Discord channels based on DTMF menu
- TTS relay: Read Discord text messages to the phone caller
- Web dashboard: Simple status page showing bridge state
- Let's Encrypt + SRTP: Encrypted SIP/media (overkill for this use case)

---

## 14. Implementation Order

Recommended build sequence for Claude Code:

1. **Scaffold** — repo structure, `docker-compose.yml`, Dockerfiles, `.env.example`, `tsconfig.json`, `package.json`
2. **Asterisk container** — Dockerfile, `entrypoint.sh`, config files with env var templating, test SIP registration
3. **AudioSocket server** — `audiosocket.ts` — TCP server that parses the AudioSocket binary protocol
4. **Discord bot** — `discord.ts` — basic bot that can join/leave a voice channel on command
5. **Audio pipeline** — `audio.ts` — PCM ↔ Opus transcoding, sample rate conversion, multi-stream mixer
6. **Bridge glue** — `bridge.ts` — connects AudioSocket ↔ Discord voice, manages lifecycle
7. **IVR & auth** — Asterisk dialplan (`extensions.conf`), caller ID AGI script, PIN entry
8. **Entry point** — `index.ts` — wires everything together, graceful shutdown handlers
9. **Notifications** — text channel messages on connect/disconnect
10. **Testing & hardening** — error handling, reconnection logic, logging, edge cases

---

## 15. Acceptance Criteria

The project is complete when:

- [ ] `docker compose up` starts both containers with no errors
- [ ] Asterisk registers to VoIP.ms and the DID is reachable
- [ ] Calling from a non-whitelisted number results in immediate rejection
- [ ] Calling from a whitelisted number prompts for PIN
- [ ] Correct PIN entry bridges audio to Discord voice channel
- [ ] Audio flows bidirectionally with acceptable quality (phone-quality inbound, clear outbound)
- [ ] Hanging up the phone causes the bot to leave the Discord voice channel within 2 seconds
- [ ] Connect/disconnect messages appear in the configured Discord text channel
- [ ] The system handles repeated connect/disconnect cycles without resource leaks
- [ ] All configuration is via `.env` — no hardcoded secrets or IDs
