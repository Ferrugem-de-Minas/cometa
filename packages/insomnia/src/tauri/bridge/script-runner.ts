/**
 * Main-window side of the script runner: keeps a hidden iframe
 * (script-host.html) and sends it scripts to execute.
 */
import { tr } from '../../common/i18n';

/**
 * The page has its own copy of every library that scripts can use, so it is closed when no script
 * runs for a while. Opening it again takes a fraction of a second.
 */
const IDLE_MILLIS = 60_000;

let frameReady: Promise<HTMLIFrameElement> | null = null;
let running = 0;
let idle: ReturnType<typeof setTimeout> | undefined;

function closeWhenIdle() {
  clearTimeout(idle);
  idle = setTimeout(async () => {
    const frame = frameReady;
    if (running === 0 && frame) {
      frameReady = null;
      (await frame).remove();
    }
  }, IDLE_MILLIS);
}

function getFrame(): Promise<HTMLIFrameElement> {
  if (frameReady) return frameReady;
  frameReady = new Promise((resolve, reject) => {
    const iframe = document.createElement('iframe');
    iframe.src = './script-host.html';
    iframe.style.display = 'none';
    iframe.setAttribute('aria-hidden', 'true');
    const timeout = setTimeout(() => {
      frameReady = null;
      reject(new Error(tr('O executor de scripts não iniciou', "The script runner didn't start")));
    }, 20000);
    const onMessage = (e: MessageEvent) => {
      if (e.source === iframe.contentWindow && e.data?.type === 'cometa-script-host-ready') {
        window.removeEventListener('message', onMessage);
        clearTimeout(timeout);
        resolve(iframe);
      }
    };
    window.addEventListener('message', onMessage);
    document.body.appendChild(iframe);
  });
  return frameReady;
}

export async function runScriptInHiddenFrame(options: any): Promise<any> {
  running++;
  clearTimeout(idle);
  try {
    const iframe = await getFrame();
    return await new Promise((resolve, reject) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = event => {
        channel.port1.close();
        if (event.data?.error) reject(new Error(event.data.error));
        else resolve(event.data);
      };
      iframe.contentWindow!.postMessage({ type: 'cometa-run-script', options }, '*', [channel.port2]);
    });
  } finally {
    running--;
    closeWhenIdle();
  }
}
