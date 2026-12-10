import path from "node:path";
import { sessionDefaults } from "@axiom/settings";

// SessionStore supplies a canonical journal path. Derive the two sibling names
// lexically, so an existing symlink can never redefine an access boundary.
export function sessionArtifactDirectories(journal: string) {
  return {
    images: `${journal}.images`,
    docs: path.join(
      path.dirname(journal),
      `${path.basename(journal, sessionDefaults.fileExt)}.docs`,
    ),
  };
}
