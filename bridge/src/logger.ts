type LogLevel = 'info' | 'warn' | 'error' | 'debug';

function write(level: LogLevel, component: string, message: string, data?: Record<string, unknown>): void {
  const entry = {
    time: new Date().toISOString(),
    level,
    component,
    message,
    ...(data ? { data } : {}),
  };

  const line = JSON.stringify(entry);
  if (level === 'error') {
    console.error(line);
  } else {
    console.log(line);
  }
}

export function createLogger(component: string) {
  return {
    info: (message: string, data?: Record<string, unknown>) => write('info', component, message, data),
    warn: (message: string, data?: Record<string, unknown>) => write('warn', component, message, data),
    error: (message: string, data?: Record<string, unknown>) => write('error', component, message, data),
    debug: (message: string, data?: Record<string, unknown>) => write('debug', component, message, data),
  };
}
