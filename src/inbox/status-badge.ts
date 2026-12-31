import type { Severity } from '../config/types.ts';
import type { InboxStats, InboxUnreadBySeverity } from '../store/types.ts';
import type { LifecyclePhase, StatusBarTone } from '../worker/types.ts';
import type { InboxStatusEventSummary } from './realtime-hub.ts';

export const INBOX_OPEN_COMMAND_ID = 'inbox.open' as const;

const MAX_STATUS_TEXT_LENGTH = 64;
const MAX_STATUS_TOOLTIP_LENGTH = 256;

export interface StatusBarPresentation {
  readonly text: string;
  readonly tone: StatusBarTone;
  readonly tooltip: string;
}

export interface FormatInboxStatusBarInput {
  readonly phase: LifecyclePhase;
  readonly listenerCount: number;
  readonly diagnosticMessage?: string;
  readonly stats?: InboxStats | null;
}

function clampCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.trunc(value);
}

function listenerSummaryText(listenerCount: number): string {
  const count = clampCount(listenerCount);
  if (count > 0) {
    return `${count} host listener${count === 1 ? '' : 's'} active`;
  }
  return 'no HTTP listener configured';
}

function createZeroUnreadBySeverity(): Record<Severity, number> {
  return { info: 0, warning: 0, error: 0, critical: 0 };
}

function cloneStats(stats: InboxStats): InboxStats {
  const unreadBySeverity: InboxUnreadBySeverity = {
    info: clampCount(stats.unreadBySeverity.info),
    warning: clampCount(stats.unreadBySeverity.warning),
    error: clampCount(stats.unreadBySeverity.error),
    critical: clampCount(stats.unreadBySeverity.critical),
  };
  const unreadCount = clampCount(stats.unreadCount);
  const criticalUnread = clampCount(stats.criticalUnread);
  return {
    totalCount: clampCount(stats.totalCount),
    unreadCount,
    unreadBySeverity,
    criticalUnread,
    hasCriticalUnread: stats.hasCriticalUnread || criticalUnread > 0,
    sources: [...stats.sources],
  };
}

function computeStatsFromTracked(
  tracked: ReadonlyMap<string, { severity: Severity; inboxUnread: boolean }>,
  previousSources: readonly string[],
): InboxStats {
  const unreadBySeverity = createZeroUnreadBySeverity();
  let unreadCount = 0;
  for (const entry of tracked.values()) {
    if (entry.inboxUnread) {
      unreadCount += 1;
      unreadBySeverity[entry.severity] += 1;
    }
  }
  const criticalUnread = unreadBySeverity.critical;
  return {
    totalCount: tracked.size,
    unreadCount,
    unreadBySeverity,
    criticalUnread,
    hasCriticalUnread: criticalUnread > 0,
    sources: [...previousSources],
  };
}

/**
 * Formats status bar text, tone, and tooltip strictly from runtime phase,
 * listener count, and numeric inbox counts. Never includes event titles,
 * bodies, sources, IDs, or any sensitive event content.
 */
export function formatInboxStatusBar(input: FormatInboxStatusBarInput): StatusBarPresentation {
  const listenerCount = clampCount(input.listenerCount);

  if (input.phase === 'unsupported') {
    return {
      text: 'Notify: unsupported',
      tone: 'danger',
      tooltip: (input.diagnosticMessage || 'Orca Notify Inbox runtime unsupported').slice(
        0,
        MAX_STATUS_TOOLTIP_LENGTH,
      ),
    };
  }

  if (input.phase === 'disposed') {
    return {
      text: 'Notify: stopped',
      tone: 'neutral',
      tooltip: 'Orca Notify Inbox worker stopped',
    };
  }

  const stats = input.stats ?? null;
  const unreadCount = stats ? clampCount(stats.unreadCount) : 0;
  const criticalUnread = stats ? clampCount(stats.criticalUnread) : 0;
  const hasCritical = stats !== null && (stats.hasCriticalUnread || criticalUnread > 0);
  const listenerSummary = listenerSummaryText(listenerCount);

  if (input.phase === 'degraded') {
    if (hasCritical) {
      const text =
        criticalUnread > 0
          ? `! Notify (${unreadCount}, ${criticalUnread} critical)`
          : `! Notify (${unreadCount})`;
      const tooltip = `Orca Notify Inbox (degraded): ${unreadCount} unread (${criticalUnread} critical) · ${listenerSummary}`;
      return {
        text: text.slice(0, MAX_STATUS_TEXT_LENGTH),
        tone: 'danger',
        tooltip: tooltip.slice(0, MAX_STATUS_TOOLTIP_LENGTH),
      };
    }
    if (unreadCount > 0) {
      const text = `Notify (${unreadCount}) degraded`;
      const tooltip = `Orca Notify Inbox (degraded): ${unreadCount} unread · ${listenerSummary}`;
      return {
        text: text.slice(0, MAX_STATUS_TEXT_LENGTH),
        tone: 'warning',
        tooltip: tooltip.slice(0, MAX_STATUS_TOOLTIP_LENGTH),
      };
    }
    return {
      text: 'Notify: degraded',
      tone: 'warning',
      tooltip: (input.diagnosticMessage || 'Orca Notify Inbox running in degraded mode').slice(
        0,
        MAX_STATUS_TOOLTIP_LENGTH,
      ),
    };
  }

  if (stats === null) {
    const text = listenerCount > 0 ? 'Notify: listening' : 'Notify: ready';
    const tooltip =
      listenerCount > 0
        ? `Orca Notify Inbox active (${listenerCount} host listener)`
        : 'Orca Notify Inbox resident worker ready (no HTTP listener configured yet)';
    return {
      text: text.slice(0, MAX_STATUS_TEXT_LENGTH),
      tone: 'success',
      tooltip: tooltip.slice(0, MAX_STATUS_TOOLTIP_LENGTH),
    };
  }

  if (hasCritical) {
    const text =
      criticalUnread > 0
        ? `! Notify (${unreadCount}, ${criticalUnread} critical)`
        : `! Notify (${unreadCount})`;
    const tooltip = `Orca Notify Inbox: ${unreadCount} unread (${criticalUnread} critical) · ${listenerSummary}`;
    return {
      text: text.slice(0, MAX_STATUS_TEXT_LENGTH),
      tone: 'danger',
      tooltip: tooltip.slice(0, MAX_STATUS_TOOLTIP_LENGTH),
    };
  }

  if (unreadCount > 0) {
    const text = `Notify (${unreadCount})`;
    const tooltip = `Orca Notify Inbox: ${unreadCount} unread · ${listenerSummary}`;
    return {
      text: text.slice(0, MAX_STATUS_TEXT_LENGTH),
      tone: 'accent',
      tooltip: tooltip.slice(0, MAX_STATUS_TOOLTIP_LENGTH),
    };
  }

  const text = listenerCount > 0 ? 'Notify: listening' : 'Notify: ready';
  const tooltip = `Orca Notify Inbox: 0 unread · ${listenerSummary}`;
  return {
    text: text.slice(0, MAX_STATUS_TEXT_LENGTH),
    tone: 'success',
    tooltip: tooltip.slice(0, MAX_STATUS_TOOLTIP_LENGTH),
  };
}

/**
 * Tracks live inbox unread/critical counts for the host status bar from
 * authoritative `InboxStats` snapshots and sanitized `InboxStatusEventSummary`
 * deltas without storing any event titles, bodies, sources, or attachments.
 */
export class StatusBadgeTracker {
  private hostEpoch: string | null = null;
  private lastSeq = 0;
  private stats: InboxStats | null = null;
  private readonly trackedEvents = new Map<
    string,
    { severity: Severity; inboxUnread: boolean; version: number }
  >();
  private readonly deletedVersions = new Map<string, number>();

  constructor(initialStats?: InboxStats | null) {
    if (initialStats) {
      this.stats = cloneStats(initialStats);
    }
  }

  getStats(): InboxStats | null {
    return this.stats ? cloneStats(this.stats) : null;
  }

  setStats(stats: InboxStats): InboxStats {
    this.stats = cloneStats(stats);
    return this.getStats()!;
  }

  applySummary(summary: InboxStatusEventSummary): InboxStats | null {
    if (this.hostEpoch !== null && this.hostEpoch !== summary.hostEpoch) {
      this.trackedEvents.clear();
      this.deletedVersions.clear();
      this.lastSeq = 0;
      this.hostEpoch = summary.hostEpoch;
    } else if (this.hostEpoch === null) {
      this.hostEpoch = summary.hostEpoch;
    }

    if (summary.stats !== undefined) {
      if (summary.seq >= this.lastSeq || this.stats === null) {
        this.stats = cloneStats(summary.stats);
      }
      this.lastSeq = Math.max(this.lastSeq, summary.seq);
      this.recordEventMetadata(summary);
      return this.getStats();
    }

    if (summary.type === 'resync_required') {
      return this.getStats();
    }

    this.lastSeq = Math.max(this.lastSeq, summary.seq);
    const updated = this.recordEventMetadata(summary);
    if (updated) {
      this.stats = computeStatsFromTracked(this.trackedEvents, this.stats?.sources ?? []);
    }
    return this.getStats();
  }

  private recordEventMetadata(summary: InboxStatusEventSummary): boolean {
    const eventId = summary.eventId;
    const version = summary.inboxVersion;
    if (!eventId || version === undefined) {
      return false;
    }

    if (summary.type === 'event_deleted') {
      const prevDeleted = this.deletedVersions.get(eventId);
      const nextDeleted = prevDeleted !== undefined ? Math.max(prevDeleted, version) : version;
      this.deletedVersions.set(eventId, nextDeleted);
      const existing = this.trackedEvents.get(eventId);
      if (existing && existing.version > version) {
        return false;
      }
      return this.trackedEvents.delete(eventId);
    }

    const deletedVersion = this.deletedVersions.get(eventId);
    if (deletedVersion !== undefined && version <= deletedVersion) {
      return false;
    }

    const existing = this.trackedEvents.get(eventId);
    if (existing && version <= existing.version) {
      return false;
    }

    if (deletedVersion !== undefined) {
      this.deletedVersions.delete(eventId);
    }

    const severity = summary.severity ?? existing?.severity;
    const inboxUnread = summary.inboxUnread ?? existing?.inboxUnread;
    if (severity === undefined || inboxUnread === undefined) {
      return false;
    }

    this.trackedEvents.set(eventId, { severity, inboxUnread, version });
    return true;
  }
}
