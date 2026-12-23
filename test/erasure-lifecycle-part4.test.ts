import "./helpers/isolate-session.ts";
import { registerLifecyclePart } from "./helpers/lifecycle-model.ts";

registerLifecyclePart(import.meta.url);
