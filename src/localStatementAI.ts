import { Capacitor, registerPlugin } from "@capacitor/core";

// On-device text recognition (ML Kit). No language model ships with Saku.
export type ColoredAmount = { rowIndex: number; text: string; direction: "expense" | "income" };
interface LocalStatementAIPlugin {
  recognizeImage(options: { image: string }): Promise<{ text: string; rows?: string; coloredAmounts?: ColoredAmount[] }>;
}

export const nativeAIAvailable = Capacitor.getPlatform() === "android";
const nativeOCR = registerPlugin<LocalStatementAIPlugin>("LocalStatementAI");
export const localStatementAI: LocalStatementAIPlugin = {
  async recognizeImage(options) {
    let timer: ReturnType<typeof setTimeout>;
    try {
      return await Promise.race([
        nativeOCR.recognizeImage(options),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("native_ocr_timeout")), 20_000); }),
      ]);
    } finally { clearTimeout(timer!); }
  },
};
