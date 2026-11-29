// pdfjs-dist ships no declaration for its worker module. It is imported only to
// pre-register the in-process worker (see electron/scraper/house.ts).
declare module 'pdfjs-dist/legacy/build/pdf.worker.mjs' {
  export const WorkerMessageHandler: unknown;
}
