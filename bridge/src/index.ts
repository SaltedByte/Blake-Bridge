import { config } from './config.js';
import { AudioSocketServer } from './audiosocket.js';
import { DiscordManager } from './discord.js';
import { Bridge } from './bridge.js';
import { createLogger } from './logger.js';

const log = createLogger('main');

async function main(): Promise<void> {
  log.info('Blake Bridge starting up');

  // Start Discord client
  const discord = new DiscordManager();
  await discord.start();
  log.info('Discord client ready');

  // Create bridge
  const bridge = new Bridge(discord);

  // Start AudioSocket server
  const audioSocket = new AudioSocketServer(config.audiosocketPort);

  audioSocket.on('connection', (session) => {
    log.info('Incoming AudioSocket connection — starting bridge');
    bridge.handleNewSession(session).catch((err) => {
      log.error('Failed to handle AudioSocket session', { error: (err as Error).message });
    });
  });

  log.info('Blake Bridge is running and waiting for calls');

  // Graceful shutdown
  const shutdown = async (signal: string) => {
    log.info(`Received ${signal} — shutting down`);
    await bridge.teardown();
    audioSocket.close();
    await discord.shutdown();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  log.error('Fatal error', { error: (err as Error).message, stack: (err as Error).stack });
  process.exit(1);
});
