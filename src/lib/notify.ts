import { sendPushToReportWatchers, type PushPayload } from './webpush';
import { and, desc, eq, isNull, or, sql } from 'drizzle-orm';
import { db } from './db/client';
import { inIds } from './db/sql';
import { notifications, reports, votes, users } from './db/schema';
import { readSetting } from './settings';
import { BLURPLE } from './webhook';

/**
 * Telling people what happened to the thing they reported or voted on.
 */

export type NotificationKind = 'status_changed' | 'comment' | 'duplicate' | 'mentioned';

/**
 * Notifies everyone invested in a report: the person who filed it and everyone
 * who voted. The actor is excluded.
 */
export async function notifyWatchers(
  reportId: number,
  kind: NotificationKind,
  detail: string | null,
  actorId: string | null,
) {
  const skip = actorId ?? '\0';
  await db().run(sql`
    INSERT INTO notifications (user_id, report_id, kind, detail)
    SELECT who, ${reportId}, ${kind}, ${detail} FROM (
      SELECT reporter_id AS who FROM reports WHERE id = ${reportId}
      UNION
      SELECT discord_id AS who FROM votes WHERE report_id = ${reportId}
    )
    WHERE who <> ${skip}
  `);
}

/** How many unread updates this person has. Cheap: covered by an index. */
export async function unreadCount(userId: string): Promise<number> {
  const [row] = await db()
    .select({ n: sql<number>`count(*)` })
    .from(notifications)
    .where(and(eq(notifications.userId, userId), isNull(notifications.readAt)));
  return row?.n ?? 0;
}

/** The columns a row needs. Deliberately not `select()` — `body` is large. */
const rowShape = {
  id: reports.id,
  kind: reports.kind,
  category: reports.category,
  platform: reports.platform,
  appVersion: reports.appVersion,
  title: reports.title,
  status: reports.status,
  votes: reports.votes,
  attachmentCount: reports.attachmentCount,
  commentCount: reports.commentCount,
  createdAt: reports.createdAt,
} as const;

/** What this person filed. */
export function myReports(userId: string, limit = 50) {
  return db()
    .select(rowShape)
    .from(reports)
    .where(eq(reports.reporterId, userId))
    .orderBy(desc(reports.createdAt))
    .limit(limit);
}

/** What this person backed but did not file. */
export function myBacked(userId: string, limit = 50) {
  return db()
    .select(rowShape)
    .from(votes)
    .innerJoin(reports, eq(reports.id, votes.reportId))
    .where(and(eq(votes.discordId, userId), sql`${reports.reporterId} <> ${userId}`))
    .orderBy(desc(votes.createdAt))
    .limit(limit);
}

/** The update feed, newest first. */
export async function myUpdates(userId: string, limit = 30) {
  const rows = await db()
    .select({
      id: notifications.id,
      kind: notifications.kind,
      detail: notifications.detail,
      createdAt: notifications.createdAt,
      readAt: notifications.readAt,
      reportId: reports.id,
      reportTitle: reports.title,
      reportStatus: reports.status,
      reportKind: reports.kind,
      reportCategory: reports.category,
      reportPlatform: reports.platform,
    })
    .from(notifications)
    .innerJoin(reports, eq(reports.id, notifications.reportId))
    .where(eq(notifications.userId, userId))
    .orderBy(desc(notifications.createdAt))
    .limit(limit);
  return rows;
}

/** Marks the feed read. Called when the page is *left*, not when loaded. */
export async function markRead(userId: string, ids: number[]) {
  if (!ids.length) return;
  await db()
    .update(notifications)
    .set({ readAt: sql`(unixepoch())` })
    .where(
      and(
        eq(notifications.userId, userId),
        isNull(notifications.readAt),
        inIds(notifications.id, ids),
      ),
    );
}

/* --- Discord DM notifications ------------------------------------------- */

const DISCORD_API = 'https://discord.com/api/v10';

export interface DmEmbed {
  /** Shown as the small line above the title — who did this. */
  author?: string;
  /** What happened, in plain words — no emoji, no markdown flourishes. e.g. "New reply", "You were mentioned", "Report marked as Fixed". */
  title: string;
  /** The quoted comment / status note, if any. Already truncated by the caller — see `truncateQuote` below. */
  description?: string;
  /** Clicking the title takes them here — a specific comment when there is one, the report otherwise. */
  url?: string;
  /** One of GREEN / YELLOW / RED / BLURPLE from webhook.ts, or any 0xRRGGBB. */
  color?: number;
  /** Small line under the embed — the report title, so the DM makes sense out of context. */
  footer?: string;
}

/** Truncates comment text for an embed description without cutting a word in half. */
export function truncateQuote(text: string, max = 300): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  return `${cut.slice(0, lastSpace > max * 0.6 ? lastSpace : max)}…`;
}

/**
 * Send a DM to a Discord user via a bot token, as a single embed rather than
 * plain text — matches the announcement/log channel's visual style instead
 * of ad-hoc bold-text-and-quote-block markdown.
 *
 * The bot must share a guild with the target user, otherwise Discord returns
 * 403. This is best-effort: a failure is logged but never propagated.
 */
function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Keep quoted comment handles readable without triggering Telegram mentions. */
function escapeTelegramQuote(str: string): string {
  return escapeHtml(str).replace(/@(?=[a-z0-9_.]{2,32}(?![a-z0-9_]))/gi, '@\u200b');
}

/**
 * Send a DM to a Telegram user via the Telegram Bot API.
 * Uses HTML markup and interactive inline links.
 */
export async function sendTelegramDm(
  telegramId: string,
  embed: DmEmbed,
): Promise<boolean> {
  const botToken = await readSetting('telegram_bot_token');
  const dmEnabled = await readSetting('telegram_dm_enabled');
  if (!botToken || (dmEnabled !== 'true' && dmEnabled !== '1')) {
    return false;
  }

  try {
    const authorLine = embed.author ? `👤 <b>${escapeHtml(embed.author)}</b>\n` : '';
    const footerLine = embed.footer ? `\n\n<i>${escapeHtml(embed.footer)}</i>` : '';
    const descLine = embed.description ? `\n\n<blockquote>${escapeTelegramQuote(embed.description)}</blockquote>` : '';
    const linkLine = embed.url ? `\n\n🔗 <a href="${embed.url}">View on AnymeX Desk</a>` : '';

    const text = `${authorLine}<b>${escapeHtml(embed.title)}</b>${descLine}${footerLine}${linkLine}`.trim();

    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: telegramId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: false,
      }),
    });

    if (!res.ok) {
      console.warn('[TelegramDM] Failed to send message:', res.status, await res.text());
      return false;
    }
    console.log('[TelegramDM] Sent to', telegramId);
    return true;
  } catch (err) {
    console.error('[TelegramDM] Exception', err);
    return false;
  }
}

/**
 * Send a DM to a user. Routes automatically to Telegram if recipientId is a
 * Telegram ID (`tg:12345`), and also mirrors to Telegram if the user has
 * linked a Telegram account.
 */
export async function sendDiscordDm(
  discordId: string,
  embed: DmEmbed,
): Promise<boolean> {
  // If this ID is a Telegram-only ID (e.g. tg:123456), route directly to Telegram
  if (discordId.startsWith('tg:')) {
    return sendTelegramDm(discordId.slice('tg:'.length), embed);
  }

  // Also mirror to Telegram asynchronously if user has Telegram linked and enabled
  db()
    .select({
      telegramId: users.telegramId,
      notifyTelegram: users.notifyTelegram,
      notifyDiscord: users.notifyDiscord,
    })
    .from(users)
    .where(eq(users.discordId, discordId))
    .then(([u]) => {
      if (u?.telegramId && u.notifyTelegram) {
        sendTelegramDm(u.telegramId, embed).catch(() => {});
      }
    })
    .catch(() => {});

  const botToken = await readSetting('discord_bot_token');
  const dmEnabled = await readSetting('discord_dm_enabled');
  if (!botToken || (dmEnabled !== 'true' && dmEnabled !== '1')) {
    console.warn('[DM] Skipped: no token or disabled', { hasToken: !!botToken, dmEnabled });
    return false;
  }

  try {
    // Create or retrieve the DM channel.
    const dmRes = await fetch(`${DISCORD_API}/users/@me/channels`, {
      method: 'POST',
      headers: {
        authorization: `Bot ${botToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ recipient_id: discordId }),
    });
    if (!dmRes.ok) {
      console.error('[DM] Failed to create channel', { status: dmRes.status, body: await dmRes.text() });
      return false;
    }
    const dmChannel = (await dmRes.json()) as { id: string };

    // Send the message.
    const msgRes = await fetch(`${DISCORD_API}/channels/${dmChannel.id}/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bot ${botToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        embeds: [
          {
            author: embed.author ? { name: embed.author } : undefined,
            title: embed.title,
            description: embed.description,
            url: embed.url,
            color: embed.color ?? BLURPLE,
            footer: embed.footer ? { text: embed.footer } : undefined,
          },
        ],
        allowed_mentions: { parse: [] },
      }),
    });
    if (!msgRes.ok) {
      console.error('[DM] Failed to send message', { status: msgRes.status, body: await msgRes.text() });
      return false;
    }
    console.log('[DM] Sent to', discordId);
    return true;
  } catch (err) {
    console.error('[DM] Exception', err);
    return false;
  }
}
