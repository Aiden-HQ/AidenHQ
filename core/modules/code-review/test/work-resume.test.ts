// Progress a stopped pass made before its reads is kept: a reply's thread pages carry over to the continuation, so a slow host
// read never starts again.
import { expect, test } from "bun:test";
import { sharedWorld } from "../../../test/shared-world.ts";
import { bootReviewWorld, reads, resetReviewWorld, setThreadPages, setThreadSlow, workPass } from "./world.ts";

const fresh = sharedWorld(bootReviewWorld, resetReviewWorld);

const A = "a".repeat(40);
const REPO = "acme/app";
const T = '"mod_code_review"';

