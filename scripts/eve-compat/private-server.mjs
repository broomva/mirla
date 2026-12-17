import { privateComparison } from "./private.ts";
import { serve } from "./serve.mjs";

await privateComparison((route, fail) => serve(route, fail, true));
