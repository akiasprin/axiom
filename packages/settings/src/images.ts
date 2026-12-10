import { providerDefaults } from "./provider.ts";

/** Conservative local limits independent of a provider's published maximums. */
export const imageDefaults = {
  maxImageBytes: 5 * 1024 * 1024,
  maxAttachmentImageBytes: 10 * 1024 * 1024,
  maxImagesPerMessage: 4,
  maxImagesPerToolResult: 4,
  maxToolResultImageBytes: 10 * 1024 * 1024,
  maxRequestImageBytes: 16 * 1024 * 1024,
  /**
   * view_image shrinks larger PNGs to this size. Vision models downscale
   * beyond it anyway, so this mostly saves bytes. Larger sources stay as they are.
   */
  viewImageMaxEdge: 1568,
  viewImageMaxPixels: 1_150_000,
  viewImageMaxSourcePixels: 40_000_000,
  /**
   * Model requests keep the newest context images and replace older ones with
   * a note. Pruning starts above the prune limits and drops to the kept limits,
   * so cached prompt prefixes change only once per batch. The byte limit leaves
   * room for one maximal tool result within maxRequestImageBytes.
   */
  contextImagesKept: 8,
  contextImagesPruneCount: 16,
  contextImageKeptBytes: 3 * 1024 * 1024,
  contextImagePruneBytes: 6 * 1024 * 1024,
  /** Use providerDefaults.maxRequestBodyBytes for serialized request limits. */
  maxRequestBodyBytes: providerDefaults.maxRequestBodyBytes,
} as const;
