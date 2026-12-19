import { cometaEnv } from '../env';

const logFile = {
  path: [cometaEnv.userData, 'logs', 'main.log'].join(cometaEnv.sep),
  clear: () => {},
  size: 0,
};

const log = {
  info: (...a: unknown[]) => console.info(...a),
  warn: (...a: unknown[]) => console.warn(...a),
  error: (...a: unknown[]) => console.error(...a),
  debug: (...a: unknown[]) => console.debug(...a),
  verbose: (...a: unknown[]) => console.debug(...a),
  silly: (...a: unknown[]) => console.debug(...a),
  log: (...a: unknown[]) => console.log(...a),
  transports: {
    file: { level: false as any, maxSize: 0, getFile: () => logFile, archiveLog: () => {}, resolvePath: () => logFile.path },
    console: { level: 'debug' },
  },
  initialize: () => {},
  hooks: [] as any[],
  catchErrors: () => {},
  functions: {},
};
export default log;
