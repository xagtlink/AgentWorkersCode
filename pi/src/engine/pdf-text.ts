import { Worker, parentPort, workerData } from 'node:worker_threads';

// Keep the parser out of the agent event loop. Never pass filenames, tokens,
// URLs or inherited process settings to the parser.
export function pdfText(bytes: Uint8Array, page?: number, signal?: AbortSignal) {
  if (bytes.length > 12 * 1024 * 1024 || !Buffer.from(bytes.subarray(0, 5)).equals(Buffer.from('%PDF-')))
    throw Error('INVALID_PDF');
  signal?.throwIfAborted();
  return new Promise<{ text: string; pages: number; truncated: boolean }>((resolve, reject) => {
    const w = new Worker(new URL(import.meta.url), {
      workerData: { bytes, page },
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 144 },
    });
    const fail = () => finish();
    const timer = setTimeout(fail, 12000);
    let done = false;
    function finish(result?: any) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', fail);
      void w.terminate();
      if (result?.text) resolve(result);
      else reject(Error('PDF_TEXT_UNAVAILABLE'));
    }
    signal?.addEventListener('abort', fail, { once: true });
    w.once('message', finish);
    w.once('error', fail);
    w.once('exit', fail);
  });
}

if (parentPort && workerData?.bytes instanceof Uint8Array) {
  const { getDocumentProxy } = await import('unpdf');
  const doc = await getDocumentProxy(workerData.bytes, {
    verbosity: 0,
    useWorkerFetch: false,
    disableFontFace: true,
  });
  try {
    const start = workerData.page ?? 1,
      end = workerData.page ?? Math.min(doc.numPages, 24);
    let text = '',
      truncated = end < doc.numPages && !workerData.page;
    for (let n = start; n <= end; n++) {
      const page = await doc.getPage(n);
      const { items } = await page.getTextContent();
      const body = items
        .map((item: any) => item.str ?? '')
        .join(' ')
        .trim();
      page.cleanup();
      if (body) text += '\n[Page ' + n + ']\n' + body;
      if (text.length > 32000) {
        text = text.slice(0, 32000);
        truncated = true;
        break;
      }
    }
    parentPort.postMessage({ text, pages: doc.numPages, truncated });
  } finally {
    await doc.cleanup();
  }
}
