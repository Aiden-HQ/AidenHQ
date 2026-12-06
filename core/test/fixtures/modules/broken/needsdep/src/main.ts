import { defineModule } from "@aidenhq/core-sdk";
import leftPad from "left-pad";

export default defineModule({ tools: { needsdep: { pad: (i) => leftPad(String(i), 5) } } });
