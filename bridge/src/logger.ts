type LogLevel = 'info' | 'warn' | 'error' | 'debug';

function timestamp(): string {
  return new Date().toISOString();
}

function log(level: LogLevel, component: string, message: string, data?: Record<string, unknown>): void {
  const entry = {
    time: timestamp(),
    level,
    component,
    message,
    ...(data && { data }),
  };
  const output = JSON.stringify(entry);
  if (level === 'error') {
    console.error(output);
  } else {
    console.log(output);
  }
}

export function createLogger(component: string) {
  return {
    info: (msg: string, data?: Record<string, unknown>) => log('info', component, msg, data),
    warn: (msg: string, data?: Record<string, unknown>) => log('warn', component, msg, data),
    error: (msg: string, data?: Record<string, unknown>) => log('error', component, msg, data),
    debug: (msg: string, data?: Record<string, unknown>) => log('debug', component, msg, data),
  };
}
