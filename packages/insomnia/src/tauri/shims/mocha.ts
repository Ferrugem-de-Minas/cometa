// Upstream imports the Mocha class from 'mocha' (Node entry). In the browser
// bundle we load the browser entry (sets up globals) and expose the class.
import 'mocha/browser-entry.js';

const Mocha: any = (globalThis as any).Mocha;
export default Mocha;
export const reporters = Mocha.reporters;
export const Runnable = Mocha.Runnable;
export const Runner = Mocha.Runner;
export const Test = Mocha.Test;
export const Suite = Mocha.Suite;
