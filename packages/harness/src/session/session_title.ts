import type { ModelResponse } from "@axiom/core";
import { sessionDefaults } from "@axiom/settings";
import { sessionTitlePrefix as titlePrefix } from "../prompts/session_title.ts";

/** Hide the metadata line even when the provider splits its prefix across chunks. */
export class SessionTitleResponse {
  private leading: string | undefined = "";

  visibleDelta(delta: string): string {
    if (this.leading === undefined) return delta;
    const combined = this.leading + delta;
    const start = combined.trimStart();
    if (
      titlePrefix.startsWith(start) &&
      start.length < titlePrefix.length &&
      combined.length < sessionDefaults.maxTitlePrefixBufferChars
    ) {
      this.leading = combined;
      return "";
    }
    this.leading = undefined;
    if (!start.startsWith(titlePrefix)) return combined;
    const end = start.indexOf("\n");
    if (end >= 0) return start.slice(end + 1);
    this.leading = titlePrefix;
    return "";
  }

  complete(response: ModelResponse): {
    response: ModelResponse;
    title?: string;
  } {
    const text = response.text;
    const start = text?.trimStart();
    if (!text || !start?.startsWith(titlePrefix)) return { response };
    const end = start.indexOf("\n");
    const header = start
      .slice(titlePrefix.length, end < 0 ? undefined : end)
      .trim();
    let title: unknown;
    if (header.length <= sessionDefaults.maxTitleHeaderChars) {
      try {
        title = JSON.parse(header);
      } catch {
        /* The next user message can request a title again. */
      }
    }
    let remaining =
      end < 0 ? text.length : text.length - start.length + end + 1;
    const output = response.output.flatMap((item) => {
      if (!remaining || item.type !== "message" || !Array.isArray(item.content))
        return [item];
      const content = item.content.flatMap((part) => {
        if (
          !remaining ||
          part?.type !== "output_text" ||
          typeof part.text !== "string"
        )
          return [part];
        const visible = part.text.slice(remaining);
        remaining -= Math.min(remaining, part.text.length);
        return visible ? [{ ...part, text: visible }] : [];
      });
      return content.length ? [{ ...item, content }] : [];
    });
    return {
      response: {
        ...response,
        output,
        text: end < 0 ? null : start.slice(end + 1) || null,
      },
      title: typeof title === "string" ? title : undefined,
    };
  }
}
