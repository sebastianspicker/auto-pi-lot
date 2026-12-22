import { format } from "node:util";

/** Control characters other than newline and tab are shown escaped, so a log line cannot drive the terminal. */
export function sanitizeLine(line: string): string {
  let out = "";
  for (const char of line) {
    const code = char.codePointAt(0) ?? 0;
    const control = (code < 0x20 && code !== 0x0a && code !== 0x09) || (code >= 0x7f && code <= 0x9f);
    out += control ? `\\x${code.toString(16).padStart(2, "0")}` : char;
  }
  return out;
}

/** `JSON.stringify` escapes C0 controls only. DEL and C1 become `\u00XX`, so the text stays the same JSON. */
function escapeJsonControls(json: string): string {
  return json.replaceAll(/[\u007f-\u009f]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * Everything the CLI prints may quote a file or a model: a journal line in an error, a summary in a
 * report. Escaping at the console covers every command. `artifact` writes its bytes to the stream itself.
 */
export function guardConsole(): void {
  const { error, log } = console;
  console.error = (...values: unknown[]) => error(sanitizeLine(format(...values)));
  console.log = (...values: unknown[]) => log(escapeJsonControls(format(...values)));
}
