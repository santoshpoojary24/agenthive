import fs from 'node:fs';
import path from 'node:path';

/** Hides anything in a log line that looks like a key or token, in case a server message ever includes one. */
export function scrub(line: string): string {
  return line
    .replace(/\bahp_[A-Za-z0-9_-]{8,}/g, 'ahp_[hidden]')
    .replace(/\bAQ\.[A-Za-z0-9._-]{16,}/g, 'AQ.[hidden]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, 'AIza[hidden]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, 'sk-[hidden]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[hidden]')
    .replace(/\b(APP_SECRET|GEMINI_API_KEY|API_KEY|SECRET|TOKEN|PASSWORD)(=|:\s*)\S+/gi, '$1$2[hidden]');
}

/** A log file that never grows without end: when it passes `maxBytes` it becomes `.1`, `.1` becomes `.2`, and so on up to `keep`. */
export class RotatingLog {
  private size = 0;
  constructor(
    private readonly file: string,
    private readonly maxBytes = 1_000_000,
    private readonly keep = 3,
  ) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      this.size = fs.statSync(file).size;
    } catch {
      this.size = 0;
    }
  }
  write(line: string): void {
    const text = `${scrub(line.replace(/\r?\n$/, '')).slice(0, 4000)}\n`;
    try {
      if (this.size + text.length > this.maxBytes) this.rotate();
      fs.appendFileSync(this.file, text, { mode: 0o600 });
      this.size += text.length;
    } catch {
      /* a full disk must not take the app down */
    }
  }
  private rotate() {
    for (let i = this.keep; i >= 1; i--) {
      const from = i === 1 ? this.file : `${this.file}.${i - 1}`;
      const to = `${this.file}.${i}`;
      try {
        if (fs.existsSync(from)) fs.renameSync(from, to);
      } catch {
        /* ignore */
      }
    }
    this.size = 0;
  }
}

/** Turns arbitrary chunks of output into whole lines. */
export function lineSplitter(onLine: (line: string) => void): { push(chunk: string): void; flush(): void } {
  let rest = '';
  return {
    push(chunk) {
      rest += chunk;
      let i: number;
      while ((i = rest.indexOf('\n')) >= 0) {
        onLine(rest.slice(0, i));
        rest = rest.slice(i + 1);
      }
      if (rest.length > 20_000) {
        onLine(rest);
        rest = '';
      }
    },
    flush() {
      if (rest) onLine(rest);
      rest = '';
    },
  };
}
