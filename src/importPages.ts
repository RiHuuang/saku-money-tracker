import "./pdfCompat";
// The legacy build supplies other polyfills, including Iterator.
import { getDocument, GlobalWorkerOptions, OPS, version as pdfjsVersion } from "pdfjs-dist/legacy/build/pdf.mjs";
import workerUrl from "./importPdfWorker.js?worker&url";
import { isBriCmsStatement, isDanamonSavingsStatement, isMandiriCashManagementStatement, isMaybankConsolidatedSavings, pageLines, parseBcaStatement, parseBriStatement, parseDanamonSavingsStatement, parseMandiriCashManagement, parseSeaBankStatement, parseBcaCardStatement, parseGoPayStatement, parseJagoStatement, parseMaybankConsolidatedSavings, parseStatementPage, parseSuperbankClosurePage, type PageResult, type TextPiece } from "./statementLines";

GlobalWorkerOptions.workerSrc = workerUrl;
export type ImportPage = { kind: "text"; text: string; reading?: PageResult } | { kind: "image"; image: string; pdfPage?: true };
const rasterOps = new Set([
  OPS.paintImageXObject, OPS.paintImageXObjectRepeat,
  OPS.paintInlineImageXObject, OPS.paintInlineImageXObjectGroup,
  OPS.paintImageMaskXObject, OPS.paintImageMaskXObjectGroup, OPS.paintImageMaskXObjectRepeat,
]);

export async function openImportPages(file: File, password = "", reviewMonth = ""): Promise<{ count: number; pages: AsyncGenerator<{ number: number; content: ImportPage }> }> {
  if (file.type.startsWith("image/") || /\.(png|jpe?g|webp)$/i.test(file.name)) {
    if (file.size > 12_000_000) throw new Error("Use an image smaller than 12 MB");
    return { count: 1, pages: (async function* () { yield { number: 1, content: { kind: "image" as const, image: await downsizeImage(file) } }; })() };
  }
  if (!/\.pdf$/i.test(file.name) || file.size > 20_000_000) throw new Error("Use a PDF smaller than 20 MB");
  const decoderPath = import.meta.env.DEV ? "node_modules/pdfjs-dist/wasm/" : `assets/pdfjs-${pdfjsVersion}/`;
  const wasmUrl = new URL(import.meta.env.BASE_URL + decoderPath, location.href).href;
  const task = getDocument({ data: new Uint8Array(await file.arrayBuffer()), password, wasmUrl });
  let pdf: Awaited<typeof task.promise>;
  try {
    pdf = await task.promise;
    if (pdf.numPages > 50) throw new Error("Use a PDF with 50 pages or fewer");
  } catch (error) { await task.destroy(); throw error; }
  const count = pdf.numPages;
  const textCache = new Map<number, string>();
  const readItems = async (page: Awaited<ReturnType<typeof pdf.getPage>>) => {
    const content = await page.getTextContent();
    return content.items.filter((item): item is typeof item & TextPiece => "str" in item && "transform" in item && "width" in item);
  };
  const readText = async (page: Awaited<ReturnType<typeof pdf.getPage>>) => pageLines(await readItems(page)).join("\n");
  let documentReading: PageResult[] | null = null;
  try {
    const first = await pdf.getPage(1);
    const items = await readItems(first);
    const text = pageLines(items).join("\n");
    textCache.set(1, text);
    const briCms = isBriCmsStatement(text);
    const danamon = isDanamonSavingsStatement(text);
    const maybank = isMaybankConsolidatedSavings(text);
    if (isMandiriCashManagementStatement(text)) {
      const pages = [items];
      for (let n = 2; n <= count; n++) {
        const page = await readItems(await pdf.getPage(n));
        pages.push(page);
        textCache.set(n, pageLines(page).join("\n"));
      }
      documentReading = parseMandiriCashManagement(pages, text);
    } else if (briCms || danamon || maybank || (/Monthly Statements/.test(text) && /PERSONAL POCKETS/.test(text)) || /E-statement[\s\S]*Total Coins/.test(text) || /^REKENING (?:KARTU KREDIT|TAHAPAN)/m.test(text) || /SEABANK ACCOUNT|NO\. REKENING SEABANK/i.test(text)) {
      for (let n = 2; n <= count; n++) textCache.set(n, await readText(await pdf.getPage(n)));
      const texts = [...textCache.values()];
      documentReading = briCms ? parseBriStatement(texts, reviewMonth) : danamon ? parseDanamonSavingsStatement(texts, reviewMonth) : maybank ? parseMaybankConsolidatedSavings(texts) : parseJagoStatement(texts, reviewMonth) || parseGoPayStatement(texts, reviewMonth) || parseBcaCardStatement(texts, reviewMonth) || parseBcaStatement(texts, reviewMonth) || parseSeaBankStatement(texts, reviewMonth);
    }
  } catch (error) { await task.destroy(); throw error; }

  const pages = (async function* (): AsyncGenerator<{ number: number; content: ImportPage }> {
    try { for (let n = 1; n <= count; n++) {
      const page = await pdf.getPage(n);
      const text = textCache.get(n) ?? await readText(page);
      if (documentReading) {
        yield { number: n, content: { kind: "text" as const, text, reading: documentReading[n - 1] } };
        page.cleanup(); continue;
      }
      const closure = parseSuperbankClosurePage(text, reviewMonth);
      if (closure) {
        yield { number: n, content: { kind: "text" as const, text, reading: closure } };
        page.cleanup(); continue;
      }
      // A selectable text layer can omit a scanned transaction table of any size.
      // Send mixed pages as images so the review does not silently miss those rows.
      const hasRaster = (await page.getOperatorList()).fnArray.some((op) => rasterOps.has(op));
      // Complete debit and credit totals prove that no positive transaction
      // is missing from its text layer, even when decorative images are present.
      const completeTotalsTable = ((/LAPORAN TRANSAKSI FINANSIAL/i.test(text) && /Britama|BRImo/i.test(text))
        || (/Remaining Balance/i.test(text) && /bluAccount/i.test(text))) && !!parseStatementPage(text, reviewMonth);
      if (text.length > 80 && text.length <= 24000 && (!hasRaster || completeTotalsTable)) yield { number: n, content: { kind: "text" as const, text } };
      else {
        const { width, height } = page.getViewport({ scale: 1 });
        const scale = Math.min(2.8, 1900 / width, Math.sqrt(4_000_000 / (width * height)));
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement("canvas");
        canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
        const context = canvas.getContext("2d");
        if (!context) throw new Error("Could not render PDF page");
        const render = page.render({ canvas, canvasContext: context, viewport });
        let deadline: ReturnType<typeof setTimeout> | undefined;
        let image: string;
        try {
          await Promise.race([
            render.promise,
            new Promise<never>((_, reject) => {
              deadline = setTimeout(() => {
                reject(new Error("pdf_render_timeout"));
                render.cancel();
              }, 30_000);
            }),
          ]);
          image = encodeImportImage(canvas, [0.85, 0.75, 0.65, 0.55]);
        } finally {
          clearTimeout(deadline);
          canvas.width = canvas.height = 0;
        }
        yield { number: n, content: { kind: "image" as const, image, pdfPage: true } };
      }
      page.cleanup();
    } } finally { pdf.cleanup(); await task.destroy(); }
  })();
  return { count, pages };
}

async function downsizeImage(file: File): Promise<string> {
  const image = await createImageBitmap(file);
  try {
    // Preserve readable text in tall phone captures; the encoder still enforces
    // the Worker's data-URL limit after this pixel-count bound.
    const factor = Math.min(1, 1900 / image.width, Math.sqrt(4_000_000 / (image.width * image.height)));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.floor(image.width * factor));
    canvas.height = Math.max(1, Math.floor(image.height * factor));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not prepare this image. Try a smaller screenshot.");
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const data = encodeImportImage(canvas);
    canvas.width = canvas.height = 0;
    return data;
  } finally { image.close(); }
}

// Leave room below the Worker's 3 MB data-URL limit for JSON request overhead.
function encodeImportImage(canvas: HTMLCanvasElement, qualities = [0.75, 0.65, 0.55]): string {
  for (let size = 0; size < 5; size++) {
    for (const quality of qualities) {
      const data = canvas.toDataURL("image/jpeg", quality);
      if (data.startsWith("data:image/jpeg;base64,") && data.length <= 2_900_000) return data;
    }
    const smaller = document.createElement("canvas");
    smaller.width = Math.max(1, Math.floor(canvas.width * 0.85));
    smaller.height = Math.max(1, Math.floor(canvas.height * 0.85));
    const context = smaller.getContext("2d");
    if (!context) throw new Error("Could not resize this page");
    context.drawImage(canvas, 0, 0, smaller.width, smaller.height);
    canvas.width = smaller.width; canvas.height = smaller.height;
    const resized = canvas.getContext("2d");
    if (!resized) throw new Error("Could not resize this page");
    resized.drawImage(smaller, 0, 0);
    smaller.width = smaller.height = 0;
  }
  throw new Error("This page is too detailed to process. Crop it into smaller screenshots and retry.");
}
