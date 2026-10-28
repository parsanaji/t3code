import {
  CHAT_BACKGROUND_MAX_IMAGE_BYTES,
  createChatBackgroundImageStore,
} from "./chatBackgroundImages.logic";
import { prepareImageForAttachment } from "./lib/imageCompression";
import { randomUUID } from "./lib/utils";

const DATABASE_NAME = "t3code:chat-backgrounds";
const DATABASE_VERSION = 1;
const STORE_NAME = "images";
let database: Promise<IDBDatabase> | undefined;

/** The next access reopens once `connection` fails or the browser closes it. */
function forgetConnection(connection: Promise<IDBDatabase>) {
  if (database === connection) database = undefined;
}

function openDatabase(): Promise<IDBDatabase> {
  if (database) return database;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.addEventListener("upgradeneeded", () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME);
      }
    });
    request.addEventListener("success", () => {
      const opened = request.result;
      // Opened after this attempt was given up (blocked): nothing will use it.
      if (database !== opening) {
        opened.close();
        return;
      }
      // Another window upgrading the schema waits on this connection.
      opened.addEventListener("versionchange", () => {
        opened.close();
        forgetConnection(opening);
      });
      opened.addEventListener("close", () => forgetConnection(opening));
      resolve(opened);
    });
    request.addEventListener("error", () => reject(request.error));
    request.addEventListener("blocked", () =>
      reject(new Error("Chat background storage is blocked.")),
    );
  });
  database = opening;
  opening.catch(() => forgetConnection(opening));
  return opening;
}

function completed(transaction: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    // A failed request reaches the transaction before `transaction.error` is set.
    const fail = () => reject(transaction.error ?? new Error("Chat background storage failed."));
    transaction.addEventListener("complete", () => resolve());
    transaction.addEventListener("abort", fail);
    transaction.addEventListener("error", fail);
  });
}

async function openTransaction(mode: IDBTransactionMode) {
  const connection = openDatabase();
  try {
    return (await connection).transaction(STORE_NAME, mode);
  } catch (cause) {
    // The browser can close a connection without a `close` event; reopen once.
    if (!(cause instanceof DOMException && cause.name === "InvalidStateError")) throw cause;
    forgetConnection(connection);
    return (await openDatabase()).transaction(STORE_NAME, mode);
  }
}

async function withStore<A>(
  mode: IDBTransactionMode,
  use: (store: IDBObjectStore) => IDBRequest<A> | void,
) {
  const transaction = await openTransaction(mode);
  const request = use(transaction.objectStore(STORE_NAME));
  await completed(transaction);
  return request?.result;
}

async function measureImage(blob: Blob) {
  const bitmap = await createImageBitmap(blob);
  try {
    return { width: bitmap.width, height: bitmap.height };
  } finally {
    bitmap.close();
  }
}

/**
 * Resizes while decoding, so a large photo never sits in memory at full size,
 * then encodes WebP like the attachment pipeline, or JPEG where WebP is missing.
 */
async function downscaleImage(blob: Blob, size: { width: number; height: number }) {
  const bitmap = await createImageBitmap(blob, {
    resizeWidth: size.width,
    resizeHeight: size.height,
    resizeQuality: "high",
  });
  try {
    const canvas = new OffscreenCanvas(size.width, size.height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas is unavailable.");
    context.drawImage(bitmap, 0, 0);
    const webp = await canvas.convertToBlob({ type: "image/webp", quality: 0.92 });
    if (webp.type === "image/webp") return webp;
    context.globalCompositeOperation = "destination-over";
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, size.width, size.height);
    return await canvas.convertToBlob({ type: "image/jpeg", quality: 0.92 });
  } finally {
    bitmap.close();
  }
}

export const chatBackgroundImages = createChatBackgroundImageStore({
  storage: {
    get: (id) => withStore("readonly", (store) => store.get(id)),
    put: async (image) => {
      await withStore("readwrite", (store) => store.put(image, image.id));
    },
    keys: async () =>
      ((await withStore("readonly", (store) => store.getAllKeys())) ?? []).filter(
        (key): key is string => typeof key === "string",
      ),
    remove: async (id) => {
      await withStore("readwrite", (store) => store.delete(id));
    },
  },
  prepare: (file) => prepareImageForAttachment(file, CHAT_BACKGROUND_MAX_IMAGE_BYTES),
  measure: measureImage,
  downscale: downscaleImage,
  createId: () => `chat-background-${randomUUID()}`,
  now: () => new Date().toISOString(),
});
