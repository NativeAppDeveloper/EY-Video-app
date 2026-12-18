import type { Logger } from 'pino';
import type { Alerter } from './ports/ports.js';
import { errMsg, withTimeout } from './util.js';

/** Logs always; also POSTs to ALERT_WEBHOOK_URL (Slack/Discord-compatible `text` + `content`). Never throws. */
export class WebhookAlerter implements Alerter {
  constructor(private readonly url: string | undefined, private readonly log: Logger) {}
  async alert(level: 'info' | 'warn' | 'error', message: string, ctx: Record<string, unknown> = {}): Promise<void> {
    this.log[level === 'info' ? 'info' : level]({ alert: true, ...ctx }, message);
    if (!this.url) return;
    const text = `[RecorderApp ${level.toUpperCase()}] ${message} ${JSON.stringify(ctx)}`;
    try {
      await withTimeout(fetch(this.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, content: text }) }), 5000, 'alert');
    } catch (e) { this.log.warn({ err: errMsg(e) }, 'alert delivery failed'); }
  }
}
