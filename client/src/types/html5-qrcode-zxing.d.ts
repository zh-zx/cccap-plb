// Type shim for the ZXing UMD bundle shipped inside html5-qrcode (third_party).
// The bundled .d.ts is self-referencing and unusable with moduleResolution "bundler",
// so declare only the surface we use for full-resolution decoding.
declare module 'html5-qrcode/third_party/zxing-js.umd.js' {
  export const BarcodeFormat: {
    AZTEC: number; CODABAR: number; CODE_39: number; CODE_93: number; CODE_128: number;
    DATA_MATRIX: number; EAN_8: number; EAN_13: number; ITF: number; MAXICODE: number;
    PDF_417: number; QR_CODE: number; RSS_14: number; RSS_EXPANDED: number; UPC_A: number;
    UPC_E: number; UPC_EAN_EXTENSION: number;
  };
  export const DecodeHintType: { POSSIBLE_FORMATS: number; TRY_HARDER: number };
  export class HTMLCanvasElementLuminanceSource {
    constructor(canvas: HTMLCanvasElement);
  }
  export class HybridBinarizer {
    constructor(source: HTMLCanvasElementLuminanceSource);
  }
  export class BinaryBitmap {
    constructor(binarizer: HybridBinarizer);
  }
  export class MultiFormatReader {
    constructor(verbosity: boolean, hints: any);
    decode(bitmap: BinaryBitmap): { text?: string } | null;
  }
}
