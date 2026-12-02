import { createHmac } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * 统一主动告警通知器（AlertNotifier）。
 *
 * 面向 7×24 无人值守运行：
 * - 当控制面检测到任务卡死、终态失败、需人工审批/验收、Worker 掉线或连接池拥堵时，
 *   立即向已配置的 Webhook / 调用方回调地址推送结构化事件；
 * - 内置按 `dedupKey` 的冷却去重（默认 5 分钟），防止周期巡检刷屏；
 * - 异常恢复时通过 `markResolved` 仅对曾经告警过的项发出 `service.recovered`；
 * - 可选 HMAC-SHA256 签名（`X-AAP-Signature-256: sha256=...`），失败自动指数退避重试，
 *   且任何网络错误均内部消化、绝不阻塞或带崩服务端主循环。
 */

export type AlertEventType =
  | 'task.stalled'
  | 'task.failed'
  | 'task.needs_human'
  | 'service.degraded'
  | 'service.recovered';

export type AlertSeverity = 'info' | 'warning' | 'critical';

export interface AlertInput {
  readonly dedupKey: string;
  readonly event: AlertEventType;
  readonly severity: AlertSeverity;
  readonly title: string;
  readonly summary: string;
  readonly taskId?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface AlertPayload {
  readonly event: AlertEventType;
  readonly severity: AlertSeverity;
  readonly timestamp: string;
  readonly source: 'aap-watchdog';
  readonly dedupKey: string;
  readonly title: string;
  readonly summary: string;
  /** 兼容飞书/钉钉/Slack 等通用文本机器人的单行摘要。 */
  readonly text: string;
  readonly taskId?: string;
  readonly details: Readonly<Record<string, unknown>>;
}

export interface AlertRecord {
  readonly dedupKey: string;
  readonly event: AlertEventType;
  readonly severity: AlertSeverity;
  readonly title: string;
  readonly summary: string;
  readonly at: string;
  readonly taskId?: string;
  readonly delivered: boolean;
}

export interface AlertNotifierStats {
  readonly webhookCount: number;
  readonly deliveredCount: number;
  readonly failedCount: number;
  readonly suppressedCount: number;
  readonly activeAlertKeys: readonly string[];
  readonly recentAlerts: readonly AlertRecord[];
}

export interface AlertNotifierOptions {
  readonly webhookUrls?: readonly string[];
  readonly webhookSecret?: string;
  readonly cooldownMs?: number;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly retryBaseDelayMs?: number;
  readonly maxRecentRecords?: number;
  readonly now?: () => number;
  readonly fetchImpl?: typeof fetch;
  readonly onLog?: (entry: Record<string, unknown>) => void;
}

export const DEFAULT_ALERT_COOLDOWN_MS = 5 * 60_000;
const DEFAULT_ALERT_TIMEOUT_MS = 5_000;
const DEFAULT_ALERT_MAX_RETRIES = 2;
const DEFAULT_ALERT_RETRY_BASE_MS = 250;
const DEFAULT_MAX_RECENT_RECORDS = 50;

export function parseAlertWebhookUrls(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  const valid: string[] = [];
  for (const part of raw.split(',').map(item => item.trim()).filter(Boolean)) {
    try {
      const parsed = new URL(part);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        valid.push(parsed.toString());
      }
    } catch {
      // 忽略非法 URL，避免启动期配置笔误拖垮服务端
    }
  }
  return [...new Set(valid)];
}

export function signAlertBody(body: string, secret: string): string {
  return 'sha256=' + createHmac('sha256', secret).update(body, 'utf8').digest('hex');
}

export class AlertNotifier {
  private readonly webhookUrls: readonly string[];
  private readonly webhookSecret: string;
  private readonly cooldownMs: number;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly maxRecentRecords: number;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly onLog?: (entry: Record<string, unknown>) => void;

  private readonly lastSentAt = new Map<string, number>();
  private readonly activeKeys = new Set<string>();
  private readonly recent: AlertRecord[] = [];
  private deliveredCount = 0;
  private failedCount = 0;
  private suppressedCount = 0;

  constructor(options: AlertNotifierOptions = {}) {
    this.webhookUrls = [...(options.webhookUrls ?? [])];
    this.webhookSecret = (options.webhookSecret ?? '').trim();
    this.cooldownMs = Math.max(0, options.cooldownMs ?? DEFAULT_ALERT_COOLDOWN_MS);
    this.timeoutMs = Math.max(500, options.timeoutMs ?? DEFAULT_ALERT_TIMEOUT_MS);
    this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_ALERT_MAX_RETRIES);
    this.retryBaseDelayMs = Math.max(10, options.retryBaseDelayMs ?? DEFAULT_ALERT_RETRY_BASE_MS);
    this.maxRecentRecords = Math.max(1, options.maxRecentRecords ?? DEFAULT_MAX_RECENT_RECORDS);
    this.now = options.now ?? Date.now;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.onLog = options.onLog;
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): AlertNotifier {
    const cooldownRaw = Number.parseInt(env.AAP_ALERT_COOLDOWN_MS ?? '', 10);
    return new AlertNotifier({
      webhookUrls: parseAlertWebhookUrls(env.AAP_ALERT_WEBHOOK_URL),
      webhookSecret: env.AAP_ALERT_WEBHOOK_SECRET ?? '',
      ...(Number.isSafeInteger(cooldownRaw) && cooldownRaw >= 0 ? { cooldownMs: cooldownRaw } : {}),
    });
  }

  isActive(dedupKey: string): boolean {
    return this.activeKeys.has(dedupKey);
  }

  /**
   * 上报一条告警。命中冷却窗口时跳过实际网络投递（计入 `suppressedCount`）。
   * 返回 `true` 表示本轮已真正触发发送（或已记录为新告警），`false` 表示处于冷却期被去重。
   */
  async notify(input: AlertInput, options: { readonly trackActive?: boolean } = {}): Promise<boolean> {
    const nowMs = this.now();
    if (options.trackActive !== false && input.event !== 'service.recovered') {
      this.activeKeys.add(input.dedupKey);
    }
    const prev = this.lastSentAt.get(input.dedupKey);
    if (prev !== undefined && this.cooldownMs > 0 && nowMs - prev < this.cooldownMs) {
      this.suppressedCount += 1;
      return false;
    }
    this.lastSentAt.set(input.dedupKey, nowMs);

    const timestamp = new Date(nowMs).toISOString();
    const payload: AlertPayload = {
      event: input.event,
      severity: input.severity,
      timestamp,
      source: 'aap-watchdog',
      dedupKey: input.dedupKey,
      title: input.title,
      summary: input.summary,
      text: `[AAP ${input.severity.toUpperCase()}] ${input.title}: ${input.summary}`,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      details: input.details ?? {},
    };

    const delivered = await this.dispatchPayload(payload);
    this.pushRecent({
      dedupKey: input.dedupKey,
      event: input.event,
      severity: input.severity,
      title: input.title,
      summary: input.summary,
      at: timestamp,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      delivered,
    });
    return true;
  }

  /**
   * 标记此前处于告警态的 `dedupKey` 已恢复；仅当该 key 之前确实告警过时，
   * 才发送 `service.recovered` 通知并清除冷却状态。
   */
  async markResolved(
    dedupKey: string,
    recovery: { readonly title: string; readonly summary: string; readonly details?: Readonly<Record<string, unknown>> },
  ): Promise<boolean> {
    if (!this.activeKeys.has(dedupKey)) return false;
    this.activeKeys.delete(dedupKey);
    this.lastSentAt.delete(dedupKey);
    const nowMs = this.now();
    const timestamp = new Date(nowMs).toISOString();
    const payload: AlertPayload = {
      event: 'service.recovered',
      severity: 'info',
      timestamp,
      source: 'aap-watchdog',
      dedupKey,
      title: recovery.title,
      summary: recovery.summary,
      text: `[AAP RECOVERED] ${recovery.title}: ${recovery.summary}`,
      details: recovery.details ?? {},
    };
    const delivered = await this.dispatchPayload(payload);
    this.pushRecent({
      dedupKey,
      event: 'service.recovered',
      severity: 'info',
      title: recovery.title,
      summary: recovery.summary,
      at: timestamp,
      delivered,
    });
    return true;
  }

  stats(): AlertNotifierStats {
    return {
      webhookCount: this.webhookUrls.length,
      deliveredCount: this.deliveredCount,
      failedCount: this.failedCount,
      suppressedCount: this.suppressedCount,
      activeAlertKeys: [...this.activeKeys].sort(),
      recentAlerts: [...this.recent],
    };
  }

  private pushRecent(record: AlertRecord): void {
    this.recent.push(record);
    if (this.recent.length > this.maxRecentRecords) {
      this.recent.splice(0, this.recent.length - this.maxRecentRecords);
    }
  }

  private async dispatchPayload(payload: AlertPayload): Promise<boolean> {
    this.onLog?.({
      event: 'watchdog.alert',
      alertEvent: payload.event,
      severity: payload.severity,
      dedupKey: payload.dedupKey,
      title: payload.title,
      summary: payload.summary,
      ...(payload.taskId ? { taskId: payload.taskId } : {}),
    });

    if (this.webhookUrls.length === 0) return false;

    const body = JSON.stringify(payload);
    const headers: Record<string, string> = {
      'content-type': 'application/json; charset=utf-8',
      'user-agent': 'AAP-Watchdog/1.0',
      'x-aap-event': payload.event,
      'x-aap-dedup-key': payload.dedupKey,
    };
    if (this.webhookSecret) {
      headers['x-aap-signature-256'] = signAlertBody(body, this.webhookSecret);
    }

    let anyDelivered = false;
    await Promise.all(this.webhookUrls.map(async url => {
      const ok = await this.postWithRetry(url, body, headers);
      if (ok) {
        this.deliveredCount += 1;
        anyDelivered = true;
      } else {
        this.failedCount += 1;
      }
    }));
    return anyDelivered;
  }

  private async postWithRetry(url: string, body: string, headers: Record<string, string>): Promise<boolean> {
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        const res = await this.fetchImpl(url, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (res.ok) return true;
        // 4xx 除 429 外通常为配置错误，不必重试
        if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          return false;
        }
      } catch {
        // 网络错误继续重试直到耗尽
      }
      if (attempt < this.maxRetries) {
        await delay(this.retryBaseDelayMs * (attempt + 1)).catch(() => {});
      }
    }
    return false;
  }
}
