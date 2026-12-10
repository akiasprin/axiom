# Image support and future media work

Axiom accepts ordered text and images in user messages and tool results. `view_image` and Camoucat screenshots use the shared image contract. The CLI, session store, and Responses provider path are covered by simulated gateway tests. Use the live probe to check user and tool images against a target gateway. An MCP image adapter, preprocessing, and video remain proposals. [Image integration tests](../packages/tui/test/image.test.ts) · [Camoucat](./browser-camoucat.md) · [Live probe](../packages/core/test/image.gateway.ts)

## Input and replay

Use repeatable `--text` and `--image <path>` arguments to compose a one-shot message in argument order. In the interactive editor, `Ctrl+V` inserts a clipboard image at the draft cursor as `[Image N]`. On macOS, a terminal paste containing one absolute supported image path or `file://` URL also inserts an attachment, and Finder file-only clipboard reads fall back to the referenced file; Linux and Windows keep pasted paths as text. A failed macOS file read restores the pasted text. The marker's position controls the order of the outgoing content. Removing the marker removes the attachment. An explicit attachment path or file paste grants a one-time local read. For model-initiated reads, `view_image({ path })` checks connected directories and the session temporary directory. `read` is the text tool. `--no-images` hides `view_image` and rejects image inputs. [CLI](../packages/tui/src/app/main.ts) · [Image draft](../packages/tui/src/terminal/image_input.ts) · [Image tool](../packages/harness/src/tools/files/view_image.ts)

The session stores user images and model-visible tool images inline in JSONL. Replaying a user attachment or tool image after `--resume` works even if its source file or scratch directory has been deleted. The visible transcript uses `[Image N]` for user images, and tool summaries report counts, MIME types, and bytes rather than Base64. Mixed content preserves item order. Base64 adds about one-third to transfer size, and active history can resend attachments on later requests. [Session store](../packages/harness/src/session/session.ts) · [Agent](../packages/harness/src/agent/agent.ts) · [CLI image tests](../packages/tui/test/image.test.ts)

## Content and tool contract

```ts
type ImageMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif";
type ImagePayload =
  | { kind: "inline"; encoding: "base64"; data: string }
  | { kind: "external"; reference:
      | { kind: "file_id"; provider: string; id: string }
      | { kind: "url"; url: string } };
type ContentPart =
  | { kind: "text"; text: string }
  | { kind: "image"; mimeType: ImageMime; payload: ImagePayload;
      detail?: "auto" | "low" | "high" | "original" };
```

`InputContent` is `string | ContentPart[]`, used for input messages and function outputs. `ToolResult.content` uses the same shape, with optional `isError`, `truncated`, `terminate`, and `meta` alongside it. A tool can return a string directly. `ToolResult.attachments` carries user-deliverable images separately from the content sent back to the model. The registry validates content and attachment budgets, then clips text with a visible marker while retaining image parts in their original order. An invalid or oversized image yields a tool error instead of a partial image. The agent persists results in model call order and puts each result under its original `call_id`. Tool summary events carry text size, image count, aggregate image bytes, and MIME types. Failed calls can also carry a bounded error preview. [Content types](../packages/core/src/provider_contract.ts) · [Tool types](../packages/core/src/types.ts) · [Registry](../packages/core/src/registry.ts) · [Agent](../packages/harness/src/agent/agent.ts)

The Responses provider maps text parts to `input_text` and inline images to `input_image` with a MIME-prefixed data URL. The stored Base64 omits the prefix. The provider passes through native content parts from its compaction endpoint. External references are reserved and rejected for Axiom's own image parts. `detail` defaults to `auto`, and the selected provider determines which values it accepts. Local validation covers canonical Base64, byte count, MIME, and recognizable file structure for PNG, JPEG, WebP, and single-frame GIF. It rejects multi-frame GIFs and WebP with the animation flag set. Full pixel decoding, rotation, resampling, and color normalization are outside the current image pipeline. [Validation](../packages/core/src/content.ts) · [Provider](../packages/core/src/provider.ts) · [Responses vision](https://developers.openai.com/api/docs/guides/images-vision) · [Function outputs](https://developers.openai.com/api/docs/guides/function-calling)

| Limit | Default |
| --- | ---: |
| Decoded bytes per ordinary input or model-visible tool image | 5 MiB |
| Decoded bytes per user-deliverable tool image or Images API reference | 10 MiB |
| Images per user message | 4 |
| Images per tool result | 4 |
| Decoded bytes per tool result with model-visible images | 10 MiB |
| Decoded bytes per tool result with only user-deliverable images | 40 MiB |
| Decoded inline image bytes per request | 16 MiB |
| Serialized request body | 64 MiB |

The agent checks new attachments before persisting them and checks accumulated image bytes as tool results join the active history. The provider checks the final serialized request, including replayed content. Image data is subject to local limits and the gateway's own limits. [Limits](../packages/settings/src/index.ts) · [Agent](../packages/harness/src/agent/agent.ts) · [Provider](../packages/core/src/provider.ts)

## Image generation extension

`image-generation` is enabled by default in new sessions with image support. Use `/extension off image-generation` between runs to turn it off, and `/extension on image-generation` to turn it back on. The `generate_image` tool uses HTTP `POST /images/generations` for a new image and `POST /images/edits` for an edit with references, through the configured model gateway. The image model defaults to `gpt-image-2` and can be changed with `--image-model`. Set `n` to request one to four variations. The default is three images. The tool first requests the full batch. If the gateway returns a partial batch, the tool requests the remaining images one at a time with the same prompt, size, and references. If a follow-up request fails, the tool saves the PNGs it already received and reports the shortfall and error. `--no-images` disables the extension. The gateway must support the Images API and JSON reference images for edits.

For Bridge, `npm run axiom:bridge -- --image-model <id>` sets the image model for new WebUI sessions. A resumed session restores its saved extension state.

The tool enables streaming and requests two partial images with `partial_images: 2`. The WebUI updates the preview in the conversation, and the interactive TUI shows it inline on terminals that support the Kitty graphics protocol. Other interactive terminals show a text update when a preview arrives. Previews are temporary, and completed images are saved and shown through the usual attachment flow. The tool accepts a regular JSON response from gateways that return one, and makes one request without streaming parameters if the gateway explicitly rejects streaming.

References can select images in the latest user message (`attachment:1`, and so on), a generated image ID, `latest_generated`, or an absolute image path within the tool's authorized directories. `latest_generated` selects the last image in the most recent result. Each PNG is saved separately under `<session>.images/` with its own image ID. In the same session, including after `--resume`, pass the saved absolute path directly to `view_image` or use it as a `generate_image` reference. Writable sessions can save files alongside generated PNGs without connecting the shared sessions folder. Use new filenames for derivatives because replacing the original can invalidate its saved attachment metadata. The journal stores attachment metadata, and image edits and Bridge downloads read the PNG on demand. Reference lookup and generation history survive `--resume`, including images from older sessions. Rewinding removes images from the discarded turns. The TUI prints each saved path, and the WebUI renders and downloads live and restored images through the attachment endpoint. A delivered image can complete a turn on its own.

## Verification

The tests cover interleaved content, bad Base64, unsupported references, image budgets, static GIFs, disabled vision, and replay after deleting a source image. `npm run test:image-gateway` requires `AXIOM_BASE_URL`, `AXIOM_MODEL`, and `AXIOM_API_KEY`. It probes direct image input and image content inside a function result, then checks a red-left and blue-right test image. The right side also accepts `cyan` within the smoke test's tolerance. Record success for both paths on the target gateway before relying on browser visual tools. [Content tests](../packages/core/test/content.test.ts) · [CLI image tests](../packages/tui/test/image.test.ts) · [Live probe](../packages/core/test/image.gateway.ts)

## Proposed media work

Keep media additions lightweight and incremental:

- **Cropped browser observations:** Preserve an explicit mapping from cropped regions to the full CSS viewport bound to an `observation_id`. [Browser contract](./browser-agent-spec.md)
- **Image preparation:** Optionally add safe EXIF orientation normalization and region cropping to `view_image`, persisting the exact transmitted bytes so replay stays deterministic.
- **Video / MCP media:** Evaluate only when concrete workflows justify the added runtime footprint. [Roadmap](./README.md#roadmap)
