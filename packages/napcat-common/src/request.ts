import https from 'node:https';
import http from 'node:http';

export interface HttpRequestOptions {
  signal?: AbortSignal;
  /** Total deadline, including redirects and response body consumption. */
  timeoutMs?: number;
  /** Generic callers retain their existing redirect behavior unless opted in. */
  redirectPolicy?: 'follow' | 'same-origin';
  maxResponseBytes?: number;
}

export class RequestUtil {
  // 适用于获取服务器下发cookies时获取，仅GET
  static async HttpsGetCookies (url: string): Promise<{ [key: string]: string; }> {
    const client = url.startsWith('https') ? https : http;
    return new Promise((resolve, reject) => {
      const req = client.get(url, (res) => {
        const cookies: { [key: string]: string; } = {};

        res.on('data', () => { }); // Necessary to consume the stream
        res.on('end', () => {
          this.handleRedirect(res, url, cookies)
            .then(resolve)
            .catch(reject);
        });

        if (res.headers['set-cookie']) {
          this.extractCookies(res.headers['set-cookie'], cookies);
        }
      });

      req.on('error', (error: Error) => {
        reject(error);
      });
    });
  }

  private static async handleRedirect (res: http.IncomingMessage, url: string, cookies: { [key: string]: string; }): Promise<{ [key: string]: string; }> {
    if (res.statusCode === 301 || res.statusCode === 302) {
      if (res.headers.location) {
        const redirectUrl = new URL(res.headers.location, url);
        const redirectCookies = await this.HttpsGetCookies(redirectUrl.href);
        // 合并重定向过程中的cookies
        return { ...cookies, ...redirectCookies };
      }
    }
    return cookies;
  }

  private static extractCookies (setCookieHeaders: string[], cookies: { [key: string]: string; }) {
    setCookieHeaders.forEach((cookie) => {
      const parts = cookie.split(';')[0]?.split('=');
      if (parts) {
        const key = parts[0];
        const value = parts[1];
        if (key && value && key.length > 0 && value.length > 0) {
          cookies[key] = value;
        }
      }
    });
  }

  // 请求和回复都是JSON data传原始内容 自动编码json
  // 支持 301/302/307/308 重定向（默认最多 5 次）
  static async HttpGetJson<T> (url: string, method: string = 'GET', data?: any, headers: {
    [key: string]: string;
  } = {}, isJsonRet: boolean = true, isArgJson: boolean = true, maxRedirects: number = 5, requestOptions: HttpRequestOptions = {}): Promise<T> {
    const initialUrl = new URL(url);
    const { signal, timeoutMs, maxResponseBytes } = requestOptions;
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      throw new RangeError('HTTP request timeout must be positive');
    }
    if (maxResponseBytes !== undefined && (!Number.isFinite(maxResponseBytes) || maxResponseBytes <= 0)) {
      throw new RangeError('HTTP response size limit must be positive');
    }
    const hasBody = method === 'POST' || method === 'PUT' || method === 'PATCH';
    const body = hasBody && isArgJson ? JSON.stringify(data) : data;
    return new Promise<T>((resolve, reject) => {
      let activeRequest: http.ClientRequest | undefined;
      let activeResponse: http.IncomingMessage | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      };
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        activeResponse?.destroy();
        activeRequest?.destroy();
        reject(error);
      };
      const abort = () => {
        const error = new Error('HTTP request aborted');
        error.name = 'AbortError';
        fail(signal?.reason instanceof Error ? signal.reason : error);
      };

      const request = (target: URL, redirectsLeft: number) => {
        if (settled) return;
        try {
          if (target.protocol !== 'http:' && target.protocol !== 'https:') {
            throw new Error('Unsupported HTTP request protocol');
          }
          const protocol = target.protocol === 'https:' ? https : http;
          const req = protocol.request(target, { method, headers }, (res) => {
            if (settled || activeRequest !== req) {
              res.on('error', () => {});
              res.destroy();
              return;
            }
            activeResponse = res;
            const responseError = (error: Error) => {
              if (activeResponse === res) fail(error);
            };
            res.on('error', responseError);
            res.once('aborted', () => responseError(new Error('HTTP response aborted')));
            res.once('close', () => {
              if (!res.complete) responseError(new Error('HTTP response closed before completion'));
            });

            if ([301, 302, 307, 308].includes(res.statusCode ?? 0) && res.headers.location) {
              try {
                if (redirectsLeft <= 0) throw new Error('Too many redirects');
                const redirectUrl = new URL(res.headers.location, target);
                if (requestOptions.redirectPolicy === 'same-origin' && redirectUrl.origin !== initialUrl.origin) {
                  throw new Error('Cross-origin HTTP redirect is not allowed');
                }
                // Retire this response before following the redirect, so its close
                // event cannot settle the new request or retain an unread socket.
                activeResponse = undefined;
                activeRequest = undefined;
                res.destroy();
                request(redirectUrl, redirectsLeft - 1);
              } catch (error) {
                fail(error);
              }
              return;
            }

            const chunks: Buffer[] = [];
            let bytes = 0;
            res.on('data', (chunk: Buffer) => {
              if (settled) return;
              bytes += chunk.length;
              if (maxResponseBytes !== undefined && bytes > maxResponseBytes) {
                fail(new Error('HTTP response exceeds size limit'));
                return;
              }
              chunks.push(chunk);
            });
            res.once('end', () => {
              if (settled) return;
              try {
                if (!res.complete) throw new Error('HTTP response ended before completion');
                if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
                  throw new Error(`Unexpected status code: ${res.statusCode}`);
                }
                const responseBody = Buffer.concat(chunks, bytes).toString('utf8');
                const result = isJsonRet ? JSON.parse(responseBody) : responseBody;
                settled = true;
                cleanup();
                resolve(result as T);
              } catch (error) {
                fail(error);
              }
            });
          });
          activeRequest = req;
          req.on('error', (error) => {
            if (activeRequest === req) fail(error);
          });
          if (hasBody && body !== undefined) {
            req.write(body);
          }
          req.end();
        } catch (error) {
          fail(error);
        }
      };

      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) {
        abort();
        return;
      }
      if (timeoutMs !== undefined) timer = setTimeout(() => fail(new Error('HTTP request timed out')), timeoutMs);
      request(initialUrl, maxRedirects);
    });
  }

  // 请求返回都是原始内容
  static async HttpGetText (url: string, method: string = 'GET', data?: any, headers: { [key: string]: string; } = {}, options: HttpRequestOptions = {}) {
    return this.HttpGetJson<string>(url, method, data, headers, false, false, 5, options);
  }
}
