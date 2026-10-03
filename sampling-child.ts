import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { applySamplingPayload, readSamplingSettings, TEMPLATE_SAMPLING_ENV } from "./sampling.ts";

/** Minimal explicit extension for --no-extensions workspace children. */
export default function (pi: ExtensionAPI): void {
  const raw = process.env[TEMPLATE_SAMPLING_ENV];
  delete process.env[TEMPLATE_SAMPLING_ENV];
  if (!raw) throw new Error(`Missing ${TEMPLATE_SAMPLING_ENV} for workspace sampling child.`);

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid ${TEMPLATE_SAMPLING_ENV} for workspace sampling child.`);
  }
  const settings = readSamplingSettings(value);
  if (!settings || Object.keys(settings).length === 0) {
    throw new Error(`Invalid ${TEMPLATE_SAMPLING_ENV} for workspace sampling child.`);
  }

  pi.on("before_provider_request", (event, ctx) => applySamplingPayload(event.payload, ctx.model, settings));
}
