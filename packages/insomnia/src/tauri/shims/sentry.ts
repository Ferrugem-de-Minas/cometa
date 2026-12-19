// Error reporting / telemetry is disabled in Cometa: every Sentry API is a no-op.
const noop = () => {};
const scope = { setUser: noop, setTag: noop, setExtra: noop, setContext: noop };
export const init = noop;
export const captureException = noop;
export const captureMessage = noop;
export const setUser = noop;
export const setTag = noop;
export const addBreadcrumb = noop;
export const withScope = (fn: (s: typeof scope) => void) => fn(scope);
export const getCurrentScope = () => scope;
export const browserTracingIntegration = () => ({});
export const anrIntegration = () => ({});
export const metrics = { distribution: noop, increment: noop, gauge: noop, set: noop };
export default { init, captureException, captureMessage, setUser, setTag, addBreadcrumb, withScope, getCurrentScope, browserTracingIntegration, anrIntegration, metrics };
