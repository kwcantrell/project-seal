"use server";

import * as z from "zod";

import { verifySession } from "@/lib/dal";
import { SCRIPT_IDS, runScript, type ScriptResult } from "@/lib/scripts";

/**
 * The Server Action boundary for running a shell script.
 *
 * Rendering the button only on an authenticated page proves nothing: the
 * compiler turns this export into an action ID that anyone can POST to, with
 * any argument they like. The session check and the ID validation below are the
 * only things standing between the open internet and a subprocess, so both run
 * here rather than in the component.
 */

const ScriptIdSchema = z.enum(SCRIPT_IDS);

export async function runScriptAction(id: string): Promise<ScriptResult> {
  // Redirects to /login when there is no valid session. Not `if (!user)` —
  // verifySession() throws NEXT_REDIRECT, so it must not sit in a try/catch.
  await verifySession();

  const parsed = ScriptIdSchema.safeParse(id);

  if (!parsed.success) {
    // Deliberately not echoing the submitted value back into the UI, and not
    // throwing: an unknown ID is a caller error, and the button already has a
    // failure state to render it in.
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      durationMs: 0,
      error: "Unknown script.",
    };
  }

  // runScript() resolves with a failure result instead of throwing, so a script
  // that exits non-zero reaches the client as data rather than as the generic
  // "an error occurred in the Server Components render" screen.
  return runScript(parsed.data);
}
