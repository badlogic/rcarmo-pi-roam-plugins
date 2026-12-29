// A fetch observer is safe to inject only when both the authoritative provider
// kind and the actual resolved model API are supported by the pinned SDKs.
// This is an observation aid, not proof that all transport secrets are seen.
import { builtInKindOf, CompatibleKind } from "@earendil-works/pi-roam/v1/providers";

const VERIFIED_FETCH_APIS = new Set([
	"openai-completions",
	"openai-responses",
	"openai-codex-responses",
	"azure-openai-responses",
	"anthropic-messages",
	"google-generative-ai",
	"google-vertex",
	"mistral-conversations",
	"pi-messages",
]);
export function trustedFetchKind(kind: string): boolean {
	if (kind === CompatibleKind.name || kind === "pi.radius.models") return true;
	const prefix = "pi.providers.";
	if (!kind.startsWith(prefix)) return false;
	return builtInKindOf(kind.slice(prefix.length))?.name === kind;
}
export function verifiedFetchApi(api: string): boolean {
	return VERIFIED_FETCH_APIS.has(api);
}
