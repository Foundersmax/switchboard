// Document attachments: PDFs and text files. Every attachment carries plain
// text, so any model can read it; PDFs also keep their bytes for providers that
// read PDFs natively (layout, tables, charts).

import { extractText, getDocumentProxy } from 'unpdf';
import { UserError, type Attachment } from './types.ts';

export const MAX_FILES = 4;
export const MAX_PDF_BYTES = 10 * 1024 * 1024;
export const MAX_TEXT_CHARS = 1_000_000;
const MAX_PDF_PAGES = 300;

const TEXT_TYPES = /^(text\/[\w.+-]+|application\/(json|xml|x-yaml|yaml|javascript|typescript|x-sh|sql))$/;

export async function cleanFiles(raw: unknown): Promise<Attachment[] | undefined> {
  if (!Array.isArray(raw) || !raw.length) return;
  if (raw.length > MAX_FILES) throw new UserError(`Attach up to ${MAX_FILES} files at a time.`);
  return Promise.all(raw.map(async (f: any): Promise<Attachment> => {
    const name = String(f?.name ?? 'file').slice(0, 120);
    if (f?.mediaType === 'application/pdf') {
      if (typeof f.data !== 'string') throw new UserError(`${name} could not be read.`);
      const bytes = Buffer.from(f.data, 'base64');
      if (bytes.length > MAX_PDF_BYTES) throw new UserError(`${name} is over 10 MB.`);
      let pages: number, text: string;
      try {
        const pdf = await getDocumentProxy(new Uint8Array(bytes));
        const out = await extractText(pdf);
        pages = out.totalPages;
        text = out.text.map((t) => t.trim()).join('\n\n'); // keep page breaks
      } catch {
        throw new UserError(`${name} doesn't look like a valid PDF.`);
      }
      if (pages > MAX_PDF_PAGES) throw new UserError(`${name} has ${pages} pages; the limit is ${MAX_PDF_PAGES}.`);
      return { name, mediaType: 'application/pdf', data: f.data, text: text.trim(), pages };
    }
    if (TEXT_TYPES.test(f?.mediaType) && typeof f.text === 'string') {
      if (f.text.length > MAX_TEXT_CHARS) throw new UserError(`${name} is too long.`);
      return { name, mediaType: f.mediaType, text: f.text };
    }
    throw new UserError(`${name}: only PDFs and text files can be attached.`);
  }));
}

const esc = (s: string) => s.replace(/"/g, "'");

/** The plain-text form of a document, for models that can't take the file itself. */
export const asText = (f: Attachment) =>
  `<document name="${esc(f.name)}"${f.pages ? ` pages="${f.pages}"` : ''}>\n${f.text || '(no extractable text: this PDF may be scanned images)'}\n</document>`;

/** Rough input size of an attachment, for routing and the credit check. */
export const attachmentTokens = (f: Attachment) => Math.ceil(f.text.length / 4) + (f.pages ?? 0) * 800;
