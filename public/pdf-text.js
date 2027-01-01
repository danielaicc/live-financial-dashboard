// Turns a PDF statement into plain text with the place of each word, which is
// all the importer needs (src/services/statements.js). The PDF itself is read
// right here, in the browser; for a watched folder, src/services/pdfReader.js
// runs this same file on the computer that holds the folder. Both give
// identical text, so a file counts as the same file either way.

/** How the text of a PDF starts when it is sent on in place of the PDF. */
export const PDF_TEXT = '%STATEMENT-TEXT 1\n';

const MAX_PAGES = 120;
const MAX_PIECES = 120_000;

export class PdfError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

/**
 * `pdfjs` is Mozilla's PDF reader, `bytes` the file. `password` opens a locked
 * PDF. `worthReading(text)`, when given, sees the first two pages and can stop
 * there: the answer is then null.
 */
export async function pdfToText(pdfjs, bytes, { password, worthReading } = {}) {
  const task = pdfjs.getDocument({
    data: bytes,
    password,
    disableFontFace: true,
    useSystemFonts: false,
    useWorkerFetch: false,
    isEvalSupported: false,
    enableXfa: false,
    stopAtErrors: false,
    verbosity: 0,
  });
  try {
    const doc = await task.promise;
    if (doc.numPages > MAX_PAGES) throw new PdfError(`This PDF has more than ${MAX_PAGES} pages, so it does not look like one statement.`, 'TOO_LONG');
    const pages = [];
    let pieces = 0;
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const view = page.getViewport({ scale: 1 });
      const { items } = await page.getTextContent();
      const words = [];
      for (const it of items) {
        if (!it.str || !it.str.trim()) continue;
        const [a, b, c, d, x, y] = pdfjs.Util.transform(view.transform, it.transform);
        // Text turned on its side is a form code, not part of the statement.
        if (Math.abs(b) > Math.abs(a) * 0.1 || a <= 0) continue;
        words.push([round(x), round(y), round(it.width), round(Math.hypot(c, d)), it.str]);
      }
      pieces += words.length;
      if (pieces > MAX_PIECES) throw new PdfError('This PDF has far more text than a statement.', 'TOO_LONG');
      pages.push(words);
      page.cleanup();
      if (n === Math.min(2, doc.numPages) && worthReading && !worthReading(pages.flat().map((w) => w[4]).join(' '))) return null;
    }
    if (!pieces) {
      throw new PdfError('This PDF is a scan or a photo, so there is no text in it to read. Download the statement from your bank\'s website, or use the CSV or QFX version.', 'NO_TEXT');
    }
    return PDF_TEXT + JSON.stringify(pages);
  } catch (err) {
    if (err instanceof PdfError) throw err;
    if (err?.name === 'PasswordException') {
      throw new PdfError(password ? 'That password did not open the PDF.' : 'This PDF is locked with a password.', 'PASSWORD');
    }
    throw new PdfError('This PDF could not be opened. It may be damaged or only partly downloaded. Try downloading it again.', 'UNREADABLE');
  } finally {
    await task.destroy().catch(() => {});
  }
}

const round = (n) => Math.round(n * 10) / 10;
