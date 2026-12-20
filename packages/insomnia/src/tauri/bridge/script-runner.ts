/**
 * Main-window side of the script runner: keeps a hidden iframe
 * (script-host.html) and sends it scripts to execute.
 */
import { tr } from '../../common/i18n';
let frameReady: Promise<HTMLIFrameElement> | null = null;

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
  const iframe = await getFrame();
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = event => {
      channel.port1.close();
      if (event.data?.error) reject(new Error(event.data.error));
      else resolve(event.data);
    };
    iframe.contentWindow!.postMessage({ type: 'cometa-run-script', options }, '*', [channel.port2]);
  });
}
