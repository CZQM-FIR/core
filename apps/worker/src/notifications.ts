import * as schema from '@czqm/db/schema';
import { createHash } from 'node:crypto';
import { DB, Env } from '@czqm/common';
import { defaultOnPreferences, type NotificationType } from '@czqm/common/notifications';
import { and, asc, eq, gt, isNull, like, lte, notExists, sql } from 'drizzle-orm';
import { SESClient, SendEmailCommand } from '@aws-sdk/client-ses';
import { type } from 'arktype';
import {
  resolveTrainingSessionReminder,
  trainingSessionReminderPrefix
} from './trainingSessionReminders.js';

const trainingReminderPattern = `${trainingSessionReminderPrefix}%`;
const discordGlobalCooldownKey = 'worker.discord.globalDmCooldownUntil';
const reminderClaimMs = 60_000;
const reminderRetryDelayMs = 3 * 60 * 60 * 1000;

const activeDiscordCooldown = (db: DB, now: Date) =>
  db
    .select({ key: schema.appSettings.key })
    .from(schema.appSettings)
    .where(
      and(
        eq(schema.appSettings.key, discordGlobalCooldownKey),
        gt(schema.appSettings.value, now.toISOString())
      )
    );

async function recordDiscordRateLimit(db: DB, response: Response, clock: () => Date) {
  const details: { retry_after?: number; global?: boolean } | null = await response
    .json()
    .catch(() => null);
  const retryAfterSeconds = Number(response.headers.get('retry-after') ?? details?.retry_after);
  const retryDelayMs =
    Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
      ? Math.ceil(retryAfterSeconds * 1000)
      : 60_000;
  // Notification timestamps have second precision; round up to avoid an early retry.
  const retryAt = new Date(Math.ceil((clock().getTime() + retryDelayMs) / 1000) * 1000);
  if (
    response.headers.get('x-ratelimit-global') === 'true' ||
    response.headers.get('x-ratelimit-scope') === 'global' ||
    details?.global === true
  ) {
    const value = retryAt.toISOString();
    await db
      .insert(schema.appSettings)
      .values({ key: discordGlobalCooldownKey, value })
      .onConflictDoUpdate({
        target: schema.appSettings.key,
        set: { value: sql`max(${schema.appSettings.value}, ${value})` }
      });
  }
  return retryAt;
}

interface NotificationQueueItem {
  id: string;
  user: schema.User & {
    integrations: schema.Integration[];
    preferences: schema.Preference[];
    flags: schema.Flag[];
  };
}

interface DiscordNotificationQueueItem {
  buttons?: schema.Notification['buttons'];
  userId: string;
  message: string;
  nonce?: string;
}

interface EmailNotificationQueueItem extends NotificationQueueItem {
  subject: string;
  body: string;
  to?: string;
  bcc?: string[];
  replyto?: string;
}

const sendEmail = async (notification: EmailNotificationQueueItem, env: Env) => {
  const { to, bcc, user, subject, body } = notification;

  const sesClient = new SESClient({
    region: env.AWS_REGION,
    credentials: {
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY
    }
  });

  try {
    const command = new SendEmailCommand({
      Source: env.AWS_SENDER_EMAIL,
      ...(notification.replyto && { ReplyToAddresses: [notification.replyto] }),
      Destination: {
        ToAddresses: [to || user.email],
        BccAddresses: bcc || []
      },
      Message: {
        Body: {
          Html: {
            Charset: 'UTF-8',
            Data: body
          }
        },
        Subject: {
          Charset: 'UTF-8',
          Data: subject
        }
      }
    });

    const data = await sesClient.send(command);
    console.log('Email sent:', data.MessageId);
    return { success: true };
  } catch (err: unknown) {
    console.error('Error sending email:', err);
    return { success: false, error: err };
  }
};

const sendDiscordMessage = async (
  env: Pick<Env, 'DISCORD_BOT_TOKEN'>,
  notification: DiscordNotificationQueueItem
) => {
  const signal = AbortSignal.timeout(15_000);
  const dmRes = await fetch('https://discord.com/api/v10/users/@me/channels', {
    method: 'POST',
    signal,
    headers: {
      Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      recipient_id: notification.userId
    })
  });

  if (!dmRes.ok) {
    return dmRes;
  }

  const dmData: { id: string } = await dmRes.json();
  const channelId = dmData.id;

  return await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
    method: 'POST',
    signal,
    headers: {
      Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      content: notification.message,
      ...(notification.nonce && {
        nonce: notification.nonce,
        enforce_nonce: true,
        allowed_mentions: { parse: [] }
      }),
      components: notification.buttons?.length
        ? [
            {
              type: 1,
              components: notification.buttons
            }
          ]
        : []
    })
  });
};

export const sendTrainingSessionReminders = async (
  db: DB,
  env: Pick<Env, 'DISCORD_BOT_TOKEN' | 'PUBLIC_VECTOR_URL'>,
  clock = () => new Date()
) => {
  if (!env.PUBLIC_VECTOR_URL) return;

  const dueAt = clock();
  const reminders = await db
    .select({ id: schema.notifications.id })
    .from(schema.notifications)
    .where(
      and(
        like(schema.notifications.id, trainingReminderPattern),
        eq(schema.notifications.location, 'discord'),
        isNull(schema.notifications.sent),
        lte(schema.notifications.timestamp, dueAt),
        notExists(activeDiscordCooldown(db, dueAt))
      )
    )
    .orderBy(asc(schema.notifications.timestamp), asc(schema.notifications.id))
    .limit(25);

  for (const reminder of reminders) {
    const pending = and(
      eq(schema.notifications.id, reminder.id),
      isNull(schema.notifications.sent)
    );
    try {
      // Reserve the attempt beyond the request timeout, but retry ambiguous failures
      // soon enough for Discord to deduplicate an accepted message by its nonce.
      const now = clock();
      const reservedUntil = new Date(now.getTime() + reminderClaimMs);
      const [deferred] = await db
        .update(schema.notifications)
        .set({ timestamp: reservedUntil })
        .where(
          and(
            pending,
            lte(schema.notifications.timestamp, now),
            notExists(activeDiscordCooldown(db, now))
          )
        )
        .returning({ userId: schema.notifications.userId });
      if (!deferred) continue;
      const claimed = and(pending, eq(schema.notifications.timestamp, reservedUntil));

      const session = await resolveTrainingSessionReminder(
        db,
        reminder.id,
        env.PUBLIC_VECTOR_URL,
        now
      );
      if (!session) {
        await db.delete(schema.notifications).where(claimed);
        continue;
      }
      if (session.userId !== deferred.userId) {
        await db
          .update(schema.notifications)
          .set({ userId: session.userId, message: session.message })
          .where(claimed);
      }

      const retryAt = (delay: number) =>
        db
          .update(schema.notifications)
          .set({ timestamp: new Date(clock().getTime() + delay) })
          .where(claimed);

      const allowsReminder = session.preference === null || session.preference === 'true';
      if (!allowsReminder || !session.discordId) {
        if (allowsReminder) {
          console.warn(`Training session reminder ${reminder.id} has no linked Discord recipient`);
        }
        await retryAt(reminderRetryDelayMs);
        continue;
      }

      const nonce = createHash('sha256')
        .update(`${reminder.id}:${session.discordId}`)
        .digest('hex')
        .slice(0, 25);
      const response = await sendDiscordMessage(env, {
        userId: session.discordId,
        message: session.message,
        nonce
      });
      if (response.ok) {
        await db.update(schema.notifications).set({ sent: clock() }).where(claimed);
        continue;
      }

      console.warn(`Discord rejected training session reminder ${reminder.id}: ${response.status}`);
      if (response.status === 429) {
        const timestamp = await recordDiscordRateLimit(db, response, clock);
        await db.update(schema.notifications).set({ timestamp }).where(claimed);
        break;
      }
      if (response.status < 500) await retryAt(reminderRetryDelayMs);
    } catch (err) {
      console.error(
        `Failed to process training session reminder ${reminder.id}:`,
        err instanceof Error ? err.name : 'Unknown error'
      );
    }
  }
};

export const notificationsJob = async (db: DB, env: Env) => {
  console.log('running notifications job');
  // Fetch notifications that need to be sent
  const notifications = await db.query.notifications.findMany({
    where: { sent: { isNull: true }, id: { notLike: trainingReminderPattern } },
    with: {
      user: {
        with: {
          integrations: true,
          preferences: true,
          flags: true
        }
      }
    }
  });

  console.log(`Found ${notifications.length} notifications to process`);

  const discordNotificationQueue: (DiscordNotificationQueueItem & { id: string })[] = [];

  const userAllowsNotification = (user: NotificationQueueItem['user'], notificationType: string) =>
    user.preferences.some((pref) => pref.key === notificationType && pref.value === 'true') ||
    (!user.preferences.find((pref) => pref.key === notificationType) &&
      defaultOnPreferences.includes(notificationType as NotificationType));

  for (const notification of notifications) {
    const { user } = notification;

    if (notification.location === 'discord') {
      const integration = user.integrations.find((item) => item.type === 0);
      if (!integration) continue;
      if (!userAllowsNotification(user, notification.type)) continue;

      discordNotificationQueue.push({
        id: notification.id,
        userId: integration.integrationUserId,
        message: notification.message,
        buttons: notification.buttons
      });
      continue;
    }

    if (notification.location !== 'email') continue;

    const MessageJson = type({
      to: 'string.email?',
      bcc: 'string.email[]?',
      subject: 'string',
      body: 'string',
      replyto: 'string.email?'
    });

    let parsed: unknown;
    try {
      parsed = JSON.parse(notification.message);
    } catch (err) {
      console.error('Invalid email message JSON for notification ID:', notification.id, err);
      continue;
    }

    const messageJson = MessageJson(parsed);
    if (messageJson instanceof type.errors) {
      console.error(
        'Invalid email message JSON for notification ID:',
        notification.id,
        messageJson.summary
      );
      continue;
    }

    const { to, bcc, subject, body, replyto } = messageJson;
    if (!to && !userAllowsNotification(user, notification.type)) continue;

    const email = await sendEmail(
      {
        id: notification.id,
        to,
        bcc,
        subject,
        body,
        user,
        replyto
      },
      env
    );

    if (email.success) {
      await db
        .update(schema.notifications)
        .set({ sent: new Date() })
        .where(eq(schema.notifications.id, notification.id));
    }
  }

  for await (const notification of discordNotificationQueue) {
    if ((await activeDiscordCooldown(db, new Date())).length > 0) break;
    let messageRes: Response;
    try {
      messageRes = await sendDiscordMessage(env, notification);
    } catch (err) {
      console.error(
        `Failed to send Discord notification ${notification.id}:`,
        err instanceof Error ? err.name : 'Unknown error'
      );
      continue;
    }

    if (messageRes.status === 429) {
      await recordDiscordRateLimit(db, messageRes, () => new Date());
      console.warn('Discord rate limited notification delivery');
      break;
    }
    if (!messageRes.ok) {
      console.error('Failed to send message:', await messageRes.text());
      continue;
    }

    await db
      .update(schema.notifications)
      .set({ sent: new Date() })
      .where(eq(schema.notifications.id, notification.id));
  }
};
