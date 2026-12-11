import {
  remainingTranslationTime,
  translationHTTPError,
  TranslationCancelledError,
  TranslationTimeoutError,
  type TranslationRequestControl,
} from "./translationRouter.ts";

type HTTPOptions = NonNullable<Parameters<typeof Zotero.HTTP.request>[2]>;

/** Zotero owns the XHR, including requests with multiple internal HTTP steps. */
export async function requestTranslationHTTP(
  method: string, url: string, options: HTTPOptions, control?: TranslationRequestControl,
): Promise<XMLHttpRequest> {
  if (!control) return Zotero.HTTP.request(method, url, options);
  if (control.cancellation.cancelled) throw new TranslationCancelledError();
  const timeout = Math.max(1, Math.floor(remainingTranslationTime(control.deadline)));
  let unsubscribe: (() => void) | undefined;
  try {
    return await Zotero.HTTP.request(method, url, {
      ...options, timeout, errorDelayMax: 0, logBodyLength: 0,
      cancellerReceiver: (abort: () => void) => {
        unsubscribe?.();
        unsubscribe = control.cancellation.onCancel(abort);
      },
    });
  } catch (error) {
    const http = translationHTTPError(error);
    if (http) throw http;
    if (control.cancellation.cancelled) throw new TranslationCancelledError();
    if (/Request timed out/i.test((error as Error)?.message || "") || Date.now() >= control.deadline) {
      throw new TranslationTimeoutError();
    }
    throw error;
  } finally {
    unsubscribe?.();
  }
}
