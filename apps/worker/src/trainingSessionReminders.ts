import type { DB, Env } from '@czqm/common';
import {
  courses,
  integrations,
  notifications,
  preferences,
  trainingSessions
} from '@czqm/db/schema';
import { and, eq, isNull, lt, lte, notExists, sql } from 'drizzle-orm';

export const trainingSessionReminderPrefix = 'training-session-reminder:';
const trainingSessionReminderType = 'trainingUpdates';
const enqueueBatchSize = 100;
const notesGracePeriodMs = 12 * 60 * 60 * 1000;

const reminderKinds = ['missed-start', 'missed-end', 'missing-notes'] as const;
type ReminderKind = (typeof reminderKinds)[number];

const reminderCopy: Record<ReminderKind, string> = {
  'missed-start':
    'Your confirmed training session has passed its scheduled start. Please open it in Vector to start it, reschedule it, or mark it as a no-show.',
  'missed-end':
    'Your training session is still in progress past its scheduled end. If training has finished, please end the session in Vector.',
  'missing-notes':
    'Your training session ended at least 12 hours ago and its notes are still unsubmitted. Please submit the training notes in Vector.'
};

function reminderEligibility(kind: ReminderKind, now: Date) {
  switch (kind) {
    case 'missed-start':
      return and(
        eq(trainingSessions.status, 'confirmed'),
        isNull(trainingSessions.actualStartedAt),
        lt(trainingSessions.startsAt, now)
      );
    case 'missed-end':
      return and(
        eq(trainingSessions.status, 'in_progress'),
        isNull(trainingSessions.actualEndedAt),
        lt(trainingSessions.endsAt, now)
      );
    case 'missing-notes':
      return and(
        eq(trainingSessions.status, 'completed'),
        isNull(trainingSessions.notesSubmittedAt),
        lte(trainingSessions.actualEndedAt, new Date(now.getTime() - notesGracePeriodMs))
      );
  }
}

function reminderMessage(kind: ReminderKind, vectorUrl: string) {
  const link = `${vectorUrl.replace(/\/$/, '')}/i/sessions/`;
  return sql<string>`${reminderCopy[kind]} || ${'\n\n'} || substr(${courses.name}, 1, 200) ||
    ${' · Session #'} || ${trainingSessions.id} || ${'\n<'} || ${link} || ${trainingSessions.id} || '>'`;
}

export async function queueTrainingSessionReminders(
  db: DB,
  env: Pick<Env, 'PUBLIC_VECTOR_URL'>,
  now = new Date()
) {
  const vectorUrl = env.PUBLIC_VECTOR_URL;
  if (!vectorUrl) {
    console.warn('Training session reminders require PUBLIC_VECTOR_URL in the worker');
    return;
  }

  for (const kind of reminderKinds) {
    const id = sql<string>`${`${trainingSessionReminderPrefix}${kind}:`} || ${trainingSessions.id}`;
    // Select and enqueue in one statement so the session must still qualify at insert time.
    const enqueueBatch = () =>
      db
        .insert(notifications)
        .select(
          db
            .select({
              id: id.as('id'),
              timestamp: sql`${sql.param(now, notifications.timestamp)}`.as('timestamp'),
              userId: trainingSessions.scheduledByCid,
              type: sql`${trainingSessionReminderType}`.as('type'),
              message: reminderMessage(kind, vectorUrl).as('message'),
              sent: sql`null`.as('sent'),
              buttons: sql`null`.as('buttons'),
              location: sql`'discord'`.as('location')
            })
            .from(trainingSessions)
            .innerJoin(courses, eq(courses.id, trainingSessions.courseId))
            .where(
              and(
                reminderEligibility(kind, now),
                notExists(
                  db
                    .select({ id: notifications.id })
                    .from(notifications)
                    .where(eq(notifications.id, id))
                )
              )
            )
            .orderBy(trainingSessions.id)
            .limit(enqueueBatchSize)
        )
        .onConflictDoNothing({ target: notifications.id });

    let queued: number;
    do {
      queued = (await enqueueBatch()).rowsAffected;
    } while (queued === enqueueBatchSize);
  }
}

export async function resolveTrainingSessionReminder(
  db: DB,
  reminderId: string,
  vectorUrl: string,
  now: Date
) {
  const [kind, id] = reminderId.slice(trainingSessionReminderPrefix.length).split(':');
  const reminderKind = reminderKinds.find((value) => value === kind);
  if (!reminderKind || !id || !/^\d+$/.test(id)) return;

  const [session] = await db
    .select({
      userId: trainingSessions.scheduledByCid,
      discordId: integrations.integrationUserId,
      preference: preferences.value,
      message: reminderMessage(reminderKind, vectorUrl)
    })
    .from(trainingSessions)
    .innerJoin(courses, eq(courses.id, trainingSessions.courseId))
    .leftJoin(
      integrations,
      and(eq(integrations.cid, trainingSessions.scheduledByCid), eq(integrations.type, 0))
    )
    .leftJoin(
      preferences,
      and(
        eq(preferences.cid, trainingSessions.scheduledByCid),
        eq(preferences.key, trainingSessionReminderType)
      )
    )
    .where(and(eq(trainingSessions.id, Number(id)), reminderEligibility(reminderKind, now)));

  return session;
}
