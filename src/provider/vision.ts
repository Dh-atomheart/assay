/**
 * Conservative vision detection.
 *
 * There is no capability flag in the catalog, and sending an image to a
 * text-only endpoint is a hard 400 rather than a graceful omission. Known
 * multimodal families pass; everything else stays text and gets an explicit
 * `[image omitted]` marker so the model can at least say why.
 */

import type { ModelSpec } from "../core/types.ts";

const VISION_ID = /(?:claude|gemini|gpt-4o|gpt-4\.1|gpt-5|o3|o4|vision|-vl(?:\b|-)|glm-4(?:\.\d+)?v)/i;

export function supportsVision(model: ModelSpec): boolean {
	if (model.provider === "anthropic" || model.provider === "google") return true;
	return VISION_ID.test(model.id);
}
