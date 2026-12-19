import { cometaEnv } from '../env';

export const platform = () => cometaEnv.platform;
export const arch = () => cometaEnv.arch;
export const homedir = () => cometaEnv.home;
export const tmpdir = () => cometaEnv.temp;
export const hostname = () => 'localhost';
export const type = () => (cometaEnv.platform === 'win32' ? 'Windows_NT' : cometaEnv.platform === 'darwin' ? 'Darwin' : 'Linux');
export const release = () => '';
export const cpus = () => Array.from({ length: navigator.hardwareConcurrency || 4 }, () => ({ model: '', speed: 0, times: {} }));
export const totalmem = () => 0;
export const freemem = () => 0;
export const uptime = () => performance.now() / 1000;
export const networkInterfaces = () => ({});
export const userInfo = () => ({ username: cometaEnv.home.split(/[\\/]/).pop() || 'user', homedir: cometaEnv.home, shell: null, uid: -1, gid: -1 });
export const EOL = cometaEnv.platform === 'win32' ? '\r\n' : '\n';
export const constants = { signals: {}, errno: {} };
export default { platform, arch, homedir, tmpdir, hostname, type, release, cpus, totalmem, freemem, uptime, networkInterfaces, userInfo, EOL, constants };
