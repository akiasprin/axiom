// Initialize Prism core before any language grammar module evaluates.
import Prism from "prismjs/components/prism-core.js";

Prism.manual = true;
(globalThis as unknown as { Prism: typeof Prism }).Prism = Prism;

export default Prism;
