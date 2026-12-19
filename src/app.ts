// Entry point of a product built by verified-delivery-harness: the frame
// (frame.ts, the same for every product) runs this product's logic (logic.ts,
// written by the builder from mold.json).
import { createRuntime, type RuntimeOptions } from "./frame.js";
import * as logic from "./logic.js";

export function createApp(opts: Omit<RuntimeOptions, "logic">) {
  return createRuntime({ ...opts, logic: logic as any });
}
