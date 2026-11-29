// Optional Telegram / Slack webhook alerts, throttled per event key.
import type { AlertSettings } from './types.js';
import { PROJECT_NAME } from './project.js';

export type AlertEvent = 'keyFailure' | 'circuitOpen' | 'quota' | 'test';

export class Alerter {
  private last = new Map<string, number>();
  constructor(
    private fetchFn: typeof fetch = fetch,
    private throttleMs = 10 * 60_000,
    private now: () => number = Date.now,
  ) {}

  /** Returns a promise to hand to waitUntil, or null when nothing is sent. */
  send(settings: AlertSettings, event: AlertEvent, dedupeKey: string, text: string): Promise<void> | null {
    if (event !== 'test' && settings.events && settings.events[event] === false) return null;
    const hasTarget = (settings.telegramBotToken && settings.telegramChatId) || settings.slackWebhookUrl;
    if (!hasTarget) return null;
    const k = `${event}:${dedupeKey}`;
    if (event !== 'test') {
      const t = this.last.get(k);
      if (t && this.now() - t < this.throttleMs) return null;
      this.last.set(k, this.now());
    }
    const msg = `[${PROJECT_NAME}] ${text}`;
    const jobs: Promise<unknown>[] = [];
    if (settings.telegramBotToken && settings.telegramChatId) {
      jobs.push(
        this.fetchFn(`https://api.telegram.org/bot${settings.telegramBotToken}/sendMessage`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chat_id: settings.telegramChatId, text: msg, disable_web_page_preview: true }),
        }),
      );
    }
    if (settings.slackWebhookUrl) {
      jobs.push(
        this.fetchFn(settings.slackWebhookUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: msg }),
        }),
      );
    }
    return Promise.allSettled(jobs).then((rs) => {
      for (const r of rs) if (r.status === 'rejected') console.error('alert failed', r.reason);
    });
  }
}
