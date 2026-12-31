/**
 * Pictures in a message to an agent (docs/features/agents.md, "Pictures").
 * A picture is kept by the daemon first, like any dropped file, and named by
 * its path from then on: in the draft, in the message, in the transcript.
 *
 *     const { pictures, others } = sortFiles(files);
 *     const kept = await keepPictures(pictures); // MessageImage[]
 *     await sendChatMessage(chat.id, "What is this?", kept);
 */
import { keepFiles } from "../../lib/drops";
import type { ChatImage, ChatItem } from "./chat";
import type { Provider, ProviderModels } from "./types";

/** A picture of a message: where the daemon has it, and what it is called. */
export type MessageImage = Pick<ChatImage, "path" | "name"> &
  Partial<Pick<ChatImage, "width" | "height">>;

/** Most pictures the daemon takes in one message. */
export const MAX_PICTURES = 20;
/** The types a model can see. */
const TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
/**
 * A picture longer than this on a side is made smaller before it is sent: the
 * models that see the most detail see no more of it than this. It also stays
 * under the lower limit the API has for a conversation with many pictures.
 */
export const MAX_SIDE = 2576;
/**
 * And so is one larger than this: 5 MB in base64, the lowest limit of the
 * services Claude is run on. The daemon refuses more than 7.5 MB.
 */
export const MAX_BYTES = 3_750_000;

/** True when a chat with this provider can be sent pictures. Missing on an older daemon. */
export const takesPictures = (provider: Provider | undefined): boolean => provider?.images === true;

/**
 * The name of the model a message would go to, if its CLI says that it takes no
 * pictures: the CLI would leave them out without a word. A null `model` is the
 * provider's default, and `reported` what the chat is on then.
 */
export function blindModel(
  models: readonly ProviderModels[] | null,
  providerId: string,
  model: string | null,
  reported?: string | null,
): string | null {
  const id = model ?? reported;
  const listed = models?.find((entry) => entry.provider === providerId)?.models;
  const found = listed?.find((entry) => entry.id === id);
  return found?.text_only ? found.name : null;
}

/** Why a message with pictures is not sent to that model. */
export const noPictures = (model: string): string =>
  `${model} takes no pictures. Choose another model, or remove them.`;

/** Which of these files a model can see, and the others, which go to the agent as paths. */
export function sortFiles(files: readonly File[]): { pictures: File[]; others: File[] } {
  return {
    pictures: files.filter((file) => TYPES.has(file.type)),
    others: files.filter((file) => !TYPES.has(file.type)),
  };
}

/** How large a picture is drawn so that neither side is over `MAX_SIDE`. */
export function fitted(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

/** The file under a name that says what it is: the daemon shows only what is named like a picture. */
function named(file: File): File {
  const extension = EXTENSIONS[file.type];
  if (!extension || /\.(png|jpe?g|gif|webp)$/i.test(file.name)) return file;
  return new File([file], `${file.name || "picture"}.${extension}`, { type: file.type });
}

function drawn(
  bitmap: ImageBitmap,
  size: { width: number; height: number },
  type: string,
): Promise<Blob | null> {
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  const context = canvas.getContext("2d");
  if (!context) return Promise.resolve(null);
  if (type === "image/jpeg") {
    // It has no transparency: what was see-through would be black.
    context.fillStyle = "#fff";
    context.fillRect(0, 0, size.width, size.height);
  }
  context.imageSmoothingQuality = "high";
  context.drawImage(bitmap, 0, 0, size.width, size.height);
  return new Promise((resolve) => canvas.toBlob(resolve, type, 0.9));
}

/**
 * The picture as it is sent: as it is when it is small enough, else drawn
 * smaller. Null when it cannot be read as a picture, whatever it calls itself.
 */
export async function fitPicture(
  file: File,
): Promise<{ file: File; width?: number; height?: number } | null> {
  if (typeof createImageBitmap !== "function") return { file: named(file) };
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return null;
  }
  try {
    let size = fitted(bitmap.width, bitmap.height);
    if (size.width === bitmap.width && file.size <= MAX_BYTES) {
      return { file: named(file), ...size };
    }
    // Sharp edges (a screenshot's text) stay sharp in PNG; a photo that is
    // still too large that way is a JPEG, smaller each time.
    for (const type of ["image/png", "image/jpeg", "image/jpeg", "image/jpeg"]) {
      const blob = await drawn(bitmap, size, type);
      // The browser can answer with another type than it was asked for.
      const extension = blob ? EXTENSIONS[blob.type] : undefined;
      if (blob && extension && blob.size <= MAX_BYTES) {
        const name = `${file.name.replace(/\.[^.]*$/, "") || "picture"}.${extension}`;
        return { file: new File([blob], name, { type: blob.type }), ...size };
      }
      if (type === "image/jpeg") {
        size = { width: Math.ceil(size.width * 0.7), height: Math.ceil(size.height * 0.7) };
      }
    }
    // It could not be drawn: the daemon says whether it is too large.
    return { file: named(file), width: bitmap.width, height: bitmap.height };
  } finally {
    bitmap.close();
  }
}

/**
 * Makes each picture fit and has the daemon keep it. `unreadable`: files that
 * say they are pictures and are not.
 */
export async function keepPictures(
  files: readonly File[],
): Promise<{ images: MessageImage[]; unreadable: File[] }> {
  const images: MessageImage[] = [];
  const unreadable: File[] = [];
  // One after another: a large one is held in memory while it is drawn.
  for (const file of files) {
    const fit = await fitPicture(file);
    if (!fit) {
      unreadable.push(file);
      continue;
    }
    const [kept] = await keepFiles([fit.file]);
    if (!kept) continue;
    images.push({
      path: kept.path,
      name: kept.name,
      ...(fit.width && fit.height ? { width: fit.width, height: fit.height } : {}),
    });
  }
  return { images, unreadable };
}

/** A path in a message's text: in quotes when it has a space, so the agent reads it as one. */
export const writtenPath = (path: string): string => (/\s/.test(path) ? `"${path}"` : path);

/** The message for an agent that cannot be sent pictures: their paths, then the words. */
export function withPaths(text: string, images: readonly MessageImage[]): string {
  return [images.map((image) => writtenPath(image.path)).join(" "), text]
    .filter((part) => part !== "")
    .join("\n");
}

/** What a message is called where only words fit: its text, else how many pictures it is. */
export function saidText(text: string, images: readonly MessageImage[] = []): string {
  if (text !== "" || images.length === 0) return text;
  return images.length === 1 ? "1 picture" : `${images.length} pictures`;
}

/** The pictures the newest message with this text had: bringing the words back brings them too. */
export function picturesSaid(items: readonly ChatItem[], text: string): MessageImage[] {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.type === "user" && item.text === text) return item.images ?? [];
  }
  return [];
}
