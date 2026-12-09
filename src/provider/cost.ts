/**
 * Cost estimation from a model's per-million-token prices.
 */

import type { ModelSpec, Usage } from "../core/types.ts";

/**
 * Compute usage cost in USD using the model's published per-million-token
 * pricing. Returns undefined when the model has no published price, so callers
 * can say "unknown" instead of reporting a misleading $0.0000.
 */
export function computeCost(model: ModelSpec, usage: Usage): number | undefined {
	const pricing = model.pricing;
	if (!pricing) return undefined;

	// Cache tokens are billed at their own rate; providers that do not publish
	// one bill them like ordinary input.
	const cacheRead = usage.cacheRead * (pricing.cacheRead ?? pricing.input);
	const cacheWrite = usage.cacheWrite * (pricing.cacheWrite ?? pricing.input);
	const total = usage.input * pricing.input + usage.output * pricing.output + cacheRead + cacheWrite;
	return total / 1_000_000;
}

/**
 * Cache hit rate over prompt tokens. `input` excludes cached tokens in every
 * adapter, so the denominator is input + cache read + cache write.
 */
export function cacheStats(usage: Usage): { rate: number; cached: number; total: number } | undefined {
	const cached = Math.max(0, usage.cacheRead);
	const total = Math.max(0, usage.input) + cached + Math.max(0, usage.cacheWrite);
	if (total <= 0) return undefined;
	return { rate: cached / total, cached, total };
}
