import type { z } from "zod";
import type { providerCapabilitiesSchema, providerCommandCapabilitySchema } from "./engine-api.js";

export type ProviderCapabilities = z.infer<typeof providerCapabilitiesSchema>;
export type ProviderCommandCapability = z.infer<typeof providerCommandCapabilitySchema>;
export type ProviderModelCapability = NonNullable<ProviderCapabilities["models"]>[number];
