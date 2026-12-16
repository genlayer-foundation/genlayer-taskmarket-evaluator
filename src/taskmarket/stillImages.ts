import sharp from "sharp";
import {sha256} from "viem";

// These are public, checksum-verified task attachments. Never give a URL,
// filename, vector document or multi-page input to the image decoder.
export const maxImageBytes = 8 * 1024 * 1024;
// GenVM's prompt handler accepts at most two images, and recognizes a
// JPEG only by FF D8 FF E0. Sharp normally starts with the quantization
// tables (FF DB) when stripping metadata. Add a standard JFIF APP0 marker
// with no thumbnail or user-supplied metadata. Pixels stay identical.
export const maxImages = 2;
const jfif = Buffer.from("ffe000104a46494600010100000100010000","hex");
const pixels = 16_000_000;
const maxEdge = 8192;
const jpegBudget = 128 * 1024;
type Format = "png" | "jpeg" | "webp";
export type StillImage = {
  source: Format; width: number; height: number;
  previewWidth: number; previewHeight: number;
  sha256: string; jpeg: string;
};

export function imageFormat(file: {mimeType:string;fileName:string}): Format | undefined {
  const mime = file.mimeType.split(";")[0].trim().toLowerCase();
  const ext = file.fileName.toLowerCase().match(/\.(png|jpe?g|webp)$/)?.[1];
  const format = ext === "jpg" ? "jpeg" : ext;
  if (format !== "png" && format !== "jpeg" && format !== "webp") return;
  if (mime === "application/octet-stream" || mime === "image/"+format || (format === "jpeg" && mime === "image/jpg"))
    return format;
}

// Decoders may silently expose just the first frame. Reject animation
// declarations in the original container before decoding any pixels.
function stillContainer(data:Buffer, format:Format) {
  if (format === "jpeg") return data[0]===255 && data[1]===216 && data[2]===255 &&
    data.at(-2)===255 && data.at(-1)===217 && !data.includes(Buffer.from("MPF\0"));
  const png = format === "png";
  if (png ? data.subarray(0,8).toString("hex")!=="89504e470d0a1a0a" :
      data.length<12 || data.toString("latin1",0,4)!=="RIFF" || data.readUInt32LE(4)!==data.length-8 ||
      data.toString("latin1",8,12)!=="WEBP") return false;
  let offset = png ? 8 : 12;
  while (offset<data.length) {
    if (offset+8>data.length) return false;
    const type = data.toString("latin1",offset+(png?4:0),offset+(png?8:4));
    const length = png ? data.readUInt32BE(offset) : data.readUInt32LE(offset+4);
    if (png ? ["acTL","fcTL","fdAT"].includes(type) :
        type==="ANIM" || type==="ANMF" || (type==="VP8X" && (data[offset+8]&2))) return false;
    offset += length + (png ? 12 : 8 + (length%2));
    if (png && type==="IEND") return !length && offset===data.length;
  }
  return !png && offset===data.length;
}

export async function renderStill(data:Buffer, format:Format, count:number):Promise<StillImage | undefined> {
  if (count < 1 || count > maxImages || data.length>maxImageBytes || !stillContainer(data,format)) return;
  try {
    const source = sharp(data,{limitInputPixels:pixels,failOn:"warning",sequentialRead:true});
    const meta = await source.metadata();
    if (meta.format!==format || (meta.pages??1)!==1 || meta.delay || meta.loop!=null ||
        !meta.width || !meta.height || meta.width>maxEdge || meta.height>maxEdge || meta.width*meta.height>pixels) return;
    // Keep originals bound by the manifest and persist this exact normalized
    // image for retries. Share a bounded transport budget across all images.
    const oriented = source.autoOrient().flatten({background:"#eeeeee"}).toColourspace("srgb");
    for (const [edge,quality] of [[1536,88],[1152,77],[896,70],[640,63],[448,58],[320,48],[224,40]]) {
      const {data,info} = await oriented.clone().resize({width:edge,height:edge,fit:"inside",withoutEnlargement:true})
        .jpeg({quality,progressive:false}).toBuffer({resolveWithObject:true});
      const bytes = data[3]===0xe0 ? data : Buffer.concat([data.subarray(0,2),jfif,data.subarray(2)]);
      if (bytes.length*count<=jpegBudget) return {
        source:format,width:meta.width,height:meta.height,previewWidth:info.width,previewHeight:info.height,
        sha256:sha256(bytes).slice(2),jpeg:bytes.toString("base64"),
      };
    }
    throw new Error("Cannot fit image preview into jury transport");
  } catch (error) {
    // Infrastructure failures remain retryable. Only a format/decoding error
    // on already verified bytes makes the submitted file unsupported.
    if (error instanceof Error && /exceeds pixel limit|unsupported image format|corrupt header|pngload|jpegload|webpload|libspng|VipsJpeg|VipsPng|premature end|Invalid SOS|bad image|invalid image|unable to read image/i.test(error.message) &&
        !/memory|resource|allocation|timeout/i.test(error.message)) return;
    throw error;
  }
}
