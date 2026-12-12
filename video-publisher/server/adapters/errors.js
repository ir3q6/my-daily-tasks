/** A failure at a named step of a platform publish. */
export class PublishError extends Error {
  constructor(step, code, message, { retryable = true, details, httpStatus } = {}) {
    super(message);
    this.step = step; // 'auth' | 'upload' | 'metadata' | 'processing' | 'publish' | 'callback'
    this.code = code;
    this.retryable = retryable;
    this.details = details;
    this.httpStatus = httpStatus;
  }
}

/** fetch with timeout that turns HTTP/network failures into PublishErrors. */
export async function call(step, url, init = {}, timeoutMs = 60000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(url, { ...init, signal: ctrl.signal });
  } catch (e) {
    throw new PublishError(step, e.name === 'AbortError' ? 'timeout' : 'network_error', `${step}: ${e.message}`);
  } finally {
    clearTimeout(t);
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  return { res, json, text };
}

export const redact = (s) => String(s || '').replace(/(access_token|refresh_token|client_secret|sig)=[^&\s"]+/gi, '$1=***');
