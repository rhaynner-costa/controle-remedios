import { and, asc, desc, eq, gte, inArray, lt, lte } from 'drizzle-orm';
import { db } from '@/db/client';
import {
  doseLogs,
  medications,
  treatmentCycles,
  DoseLog,
  Medication,
  TreatmentCycle,
} from '@/db/schema';
import {
  buildScheduledIso,
  extractIsoDatePart,
  getLocalDateString,
  getLocalDateTimeIso,
  isScheduledTimeReached,
} from '@/utils/dateUtils';
import { archiveMedication } from './medicationService';
import {
  cancelDoseScheduledNotifications,
  cancelNotificationIds,
  scheduleDoseNotification,
  scheduleSnoozeNotification,
} from './notificationService';

async function updateCycleNotificationIds(
  cycleId: number,
  options: { add?: string[]; remove?: string[] }
): Promise<void> {
  const [cycle] = await db
    .select()
    .from(treatmentCycles)
    .where(eq(treatmentCycles.id, cycleId))
    .limit(1);

  if (!cycle) return;

  let currentIds: string[] = [];
  try {
    currentIds = JSON.parse(cycle.notificationIds || '[]');
  } catch {
    currentIds = [];
  }

  const removeSet = new Set(options.remove ?? []);
  const nextIds = currentIds.filter((id) => !removeSet.has(id));

  for (const id of options.add ?? []) {
    if (id && !nextIds.includes(id)) {
      nextIds.push(id);
    }
  }

  await db
    .update(treatmentCycles)
    .set({ notificationIds: JSON.stringify(nextIds) })
    .where(eq(treatmentCycles.id, cycleId));
}

export interface DailyDoseItem {
  doseLog: DoseLog;
  medication: Medication;
  cycle: TreatmentCycle;
}

/**
 * Garante que todos os slots de doses previstas para a data informada (YYYY-MM-DD)
 * existam em `dose_logs` para todos os medicamentos ativos.
 */
export async function syncDailyDosesForDate(
  dateStr: string = getLocalDateString()
): Promise<void> {
  try {
    const activeMeds = await db
      .select()
      .from(medications)
      .where(eq(medications.status, 'ativo'));

    const targetDateObj = new Date(`${dateStr}T12:00:00`);
    const weekday = targetDateObj.getDay();
    const nowIso = new Date().toISOString();

    for (const med of activeMeds) {
      const activeCycles = await db
        .select()
        .from(treatmentCycles)
        .where(
          and(
            eq(treatmentCycles.medicationId, med.id),
            eq(treatmentCycles.isActive, true)
          )
        );

      for (const cycle of activeCycles) {
        if (dateStr < cycle.startDate) continue;
        if (cycle.endDate && dateStr > cycle.endDate) continue;

        const allCycleLogs = await db
          .select()
          .from(doseLogs)
          .where(eq(doseLogs.treatmentCycleId, cycle.id));

        if (
          !cycle.isContinuous &&
          cycle.targetOccurrences &&
          allCycleLogs.length >= cycle.targetOccurrences
        ) {
          continue;
        }

        const daysOfWeek: number[] = JSON.parse(
          cycle.daysOfWeek || '[0,1,2,3,4,5,6]'
        );
        if (!daysOfWeek.includes(weekday)) continue;

        const scheduledTimes: string[] = JSON.parse(
          cycle.scheduledTimes || '["08:00"]'
        );

        let currentCount = allCycleLogs.length;

        for (const timeStr of scheduledTimes) {
          if (
            !cycle.isContinuous &&
            cycle.targetOccurrences &&
            currentCount >= cycle.targetOccurrences
          ) {
            break;
          }

          const scheduledAt = buildScheduledIso(dateStr, timeStr);

          const existing = await db
            .select()
            .from(doseLogs)
            .where(
              and(
                eq(doseLogs.treatmentCycleId, cycle.id),
                eq(doseLogs.scheduledAt, scheduledAt)
              )
            )
            .limit(1);

          if (existing.length === 0) {
            const [inserted] = await db
              .insert(doseLogs)
              .values({
                treatmentCycleId: cycle.id,
                medicationId: med.id,
                scheduledAt,
                status: 'pendente',
                takenAt: null,
                snoozedUntil: null,
                notificationId: null,
                snoozeNotificationId: null,
                notes: null,
                createdAt: nowIso,
              })
              .returning();

            if (inserted) {
              const notifId = await scheduleDoseNotification({
                doseLogId: inserted.id,
                medicationId: med.id,
                cycleId: cycle.id,
                commercialName: med.commercialName,
                concentration: med.concentration,
                doseAmount: cycle.doseAmount,
                scheduledAt: inserted.scheduledAt,
              });
              if (notifId) {
                await db
                  .update(doseLogs)
                  .set({ notificationId: notifId })
                  .where(eq(doseLogs.id, inserted.id));
                await updateCycleNotificationIds(cycle.id, { add: [notifId] });
              }
            }

            currentCount += 1;
          }
        }
      }
    }
  } catch (error) {
    console.error('[ScheduleService] Erro ao sincronizar doses do dia:', error);
    throw error;
  }
}

/**
 * Doses pendentes de dias anteriores à data de hoje viram `nao_tomado`.
 * No próprio dia continuam `pendente`.
 */
export async function markOverdueDosesAsMissed(): Promise<void> {
  try {
    await db
      .update(doseLogs)
      .set({ status: 'nao_tomado' })
      .where(
        and(
          eq(doseLogs.status, 'pendente'),
          lt(doseLogs.scheduledAt, `${getLocalDateString()}T00:00:00`)
        )
      );
  } catch (error) {
    console.error('[ScheduleService] Erro ao marcar doses não tomadas:', error);
    throw error;
  }
}

async function hydrateDoseItems(
  logs: DoseLog[],
  onlyActiveOrResolved: boolean
): Promise<DailyDoseItem[]> {
  if (logs.length === 0) return [];

  const medIds = Array.from(new Set(logs.map((l) => l.medicationId)));
  const cycleIds = Array.from(new Set(logs.map((l) => l.treatmentCycleId)));

  const [medRows, cycleRows] = await Promise.all([
    db.select().from(medications).where(inArray(medications.id, medIds)),
    db
      .select()
      .from(treatmentCycles)
      .where(inArray(treatmentCycles.id, cycleIds)),
  ]);

  const medMap = new Map(medRows.map((m) => [m.id, m]));
  const cycleMap = new Map(cycleRows.map((c) => [c.id, c]));

  const items: DailyDoseItem[] = [];
  for (const log of logs) {
    const med = medMap.get(log.medicationId);
    const cycle = cycleMap.get(log.treatmentCycleId);
    if (!med || !cycle) continue;

    if (!onlyActiveOrResolved || med.status === 'ativo' || log.status !== 'pendente') {
      items.push({ doseLog: log, medication: med, cycle });
    }
  }

  return items;
}

export async function getDosesForDate(
  dateStr: string = getLocalDateString()
): Promise<DailyDoseItem[]> {
  try {
    await markOverdueDosesAsMissed();
    await syncDailyDosesForDate(dateStr);

    const startBound = `${dateStr}T00:00:00`;
    const endBound = `${dateStr}T23:59:59`;

    const logs = await db
      .select()
      .from(doseLogs)
      .where(
        and(
          gte(doseLogs.scheduledAt, startBound),
          lte(doseLogs.scheduledAt, endBound)
        )
      )
      .orderBy(asc(doseLogs.scheduledAt));

    return await hydrateDoseItems(logs, true);
  } catch (error) {
    console.error('[ScheduleService] Erro ao buscar doses da data:', error);
    throw error;
  }
}

export interface MarkDoseTakenResult {
  autoArchived: boolean;
  takenCount: number;
  targetOccurrences: number | null;
}

/**
 * Marca uma dose como tomada, salva o horário real (`taken_at`), atualiza o contador
 * de ocorrências do ciclo e arquiva automaticamente o medicamento caso atinja a última dose.
 */
export async function markDoseAsTaken(
  doseLogId: number,
  customTakenAtIso?: string
): Promise<MarkDoseTakenResult> {
  try {
    const takenIso = customTakenAtIso || getLocalDateTimeIso();
    const [log] = await db
      .select()
      .from(doseLogs)
      .where(eq(doseLogs.id, doseLogId))
      .limit(1);

    if (!log) {
      throw new Error('Registro de dose não encontrado.');
    }

    if (extractIsoDatePart(log.scheduledAt) > getLocalDateString()) {
      throw new Error(
        'Não é possível marcar como tomado um medicamento agendado para uma data futura.'
      );
    }

    const cancelledIds = await cancelDoseScheduledNotifications({
      doseLogId: log.id,
      cycleId: log.treatmentCycleId,
      scheduledAt: log.scheduledAt,
      notificationId: log.notificationId,
      snoozeNotificationId: log.snoozeNotificationId,
    });

    await db
      .update(doseLogs)
      .set({
        status: 'tomado',
        takenAt: takenIso,
        snoozedUntil: null,
        notificationId: null,
        snoozeNotificationId: null,
      })
      .where(eq(doseLogs.id, doseLogId));

    if (cancelledIds.length > 0) {
      await updateCycleNotificationIds(log.treatmentCycleId, {
        remove: cancelledIds,
      });
    }

    const takenLogs = await db
      .select()
      .from(doseLogs)
      .where(
        and(
          eq(doseLogs.treatmentCycleId, log.treatmentCycleId),
          eq(doseLogs.status, 'tomado')
        )
      );

    const newTakenCount = takenLogs.length;

    await db
      .update(treatmentCycles)
      .set({ takenCount: newTakenCount })
      .where(eq(treatmentCycles.id, log.treatmentCycleId));

    const [cycle] = await db
      .select()
      .from(treatmentCycles)
      .where(eq(treatmentCycles.id, log.treatmentCycleId))
      .limit(1);

    let autoArchived = false;
    if (
      cycle &&
      !cycle.isContinuous &&
      cycle.targetOccurrences &&
      newTakenCount >= cycle.targetOccurrences
    ) {
      await archiveMedication(cycle.medicationId);
      autoArchived = true;
    }

    return {
      autoArchived,
      takenCount: newTakenCount,
      targetOccurrences: cycle?.targetOccurrences ?? null,
    };
  } catch (error) {
    console.error('[ScheduleService] Erro ao marcar dose como tomada:', error);
    throw error;
  }
}

export async function markDoseAsSkipped(doseLogId: number): Promise<void> {
  try {
    const [log] = await db
      .select()
      .from(doseLogs)
      .where(eq(doseLogs.id, doseLogId))
      .limit(1);

    if (!log) throw new Error('Dose não encontrada.');
    if (!isScheduledTimeReached(log.scheduledAt)) {
      throw new Error(
        'Só é possível pular o medicamento após a data e hora de agendamento.'
      );
    }

    const cancelledIds = await cancelDoseScheduledNotifications({
      doseLogId: log.id,
      cycleId: log.treatmentCycleId,
      scheduledAt: log.scheduledAt,
      notificationId: log.notificationId,
      snoozeNotificationId: log.snoozeNotificationId,
    });

    await db
      .update(doseLogs)
      .set({
        status: 'pulado',
        takenAt: null,
        snoozedUntil: null,
        notificationId: null,
        snoozeNotificationId: null,
      })
      .where(eq(doseLogs.id, doseLogId));

    if (cancelledIds.length > 0) {
      await updateCycleNotificationIds(log.treatmentCycleId, {
        remove: cancelledIds,
      });
    }
  } catch (error) {
    console.error('[ScheduleService] Erro ao marcar dose como pulada:', error);
    throw error;
  }
}

export async function revertDoseToPending(doseLogId: number): Promise<void> {
  try {
    const [log] = await db
      .select()
      .from(doseLogs)
      .where(eq(doseLogs.id, doseLogId))
      .limit(1);

    if (!log) return;

    await db
      .update(doseLogs)
      .set({
        status: 'pendente',
        takenAt: null,
        snoozedUntil: null,
      })
      .where(eq(doseLogs.id, doseLogId));

    const takenLogs = await db
      .select()
      .from(doseLogs)
      .where(
        and(
          eq(doseLogs.treatmentCycleId, log.treatmentCycleId),
          eq(doseLogs.status, 'tomado')
        )
      );

    const newTakenCount = takenLogs.length;

    const [cycle] = await db
      .select()
      .from(treatmentCycles)
      .where(eq(treatmentCycles.id, log.treatmentCycleId))
      .limit(1);

    const shouldReactivate =
      cycle &&
      !cycle.isActive &&
      (!cycle.targetOccurrences || newTakenCount < cycle.targetOccurrences);

    await db
      .update(treatmentCycles)
      .set({
        takenCount: newTakenCount,
        ...(shouldReactivate ? { isActive: true, endDate: null } : {}),
      })
      .where(eq(treatmentCycles.id, log.treatmentCycleId));

    if (shouldReactivate && cycle) {
      await db
        .update(medications)
        .set({ status: 'ativo', updatedAt: new Date().toISOString() })
        .where(eq(medications.id, cycle.medicationId));
    }

    // Se a dose voltou a ficar pendente antes da hora agendada, reagenda a notificação
    if (cycle && (cycle.isActive || shouldReactivate)) {
      const [med] = await db
        .select()
        .from(medications)
        .where(eq(medications.id, cycle.medicationId))
        .limit(1);

      if (med && med.status === 'ativo') {
        const dosesToReschedule = shouldReactivate
          ? await db
              .select()
              .from(doseLogs)
              .where(
                and(
                  eq(doseLogs.treatmentCycleId, cycle.id),
                  eq(doseLogs.status, 'pendente')
                )
              )
          : !log.notificationId
            ? [log]
            : [];

        const addedNotifIds: string[] = [];
        const removedNotifIds: string[] = [];
        for (const pendingDose of dosesToReschedule) {
          if (pendingDose.notificationId) continue;

          // Evita duplicidade caso ainda exista notificação legada no SO para o mesmo slot
          const staleIds = await cancelDoseScheduledNotifications({
            doseLogId: pendingDose.id,
            cycleId: cycle.id,
            scheduledAt: pendingDose.scheduledAt,
            notificationId: pendingDose.notificationId,
            snoozeNotificationId: pendingDose.snoozeNotificationId,
          });
          removedNotifIds.push(...staleIds);

          const notifId = await scheduleDoseNotification({
            doseLogId: pendingDose.id,
            medicationId: med.id,
            cycleId: cycle.id,
            commercialName: med.commercialName,
            concentration: med.concentration,
            doseAmount: cycle.doseAmount,
            scheduledAt: pendingDose.scheduledAt,
          });

          if (notifId) {
            await db
              .update(doseLogs)
              .set({ notificationId: notifId, snoozeNotificationId: null })
              .where(eq(doseLogs.id, pendingDose.id));
            addedNotifIds.push(notifId);
          }
        }

        if (addedNotifIds.length > 0 || removedNotifIds.length > 0) {
          await updateCycleNotificationIds(cycle.id, {
            add: addedNotifIds,
            remove: removedNotifIds,
          });
        }
      }
    }
  } catch (error) {
    console.error('[ScheduleService] Erro ao reverter status da dose:', error);
    throw error;
  }
}

export async function snoozeDose15Minutes(doseLogId: number): Promise<void> {
  try {
    const [log] = await db
      .select()
      .from(doseLogs)
      .where(eq(doseLogs.id, doseLogId))
      .limit(1);

    if (!log) throw new Error('Dose não encontrada.');
    if (!isScheduledTimeReached(log.scheduledAt)) {
      throw new Error(
        'Só é possível adiar o lembrete após a data e hora de agendamento.'
      );
    }

    const [med] = await db
      .select()
      .from(medications)
      .where(eq(medications.id, log.medicationId))
      .limit(1);

    const [cycle] = await db
      .select()
      .from(treatmentCycles)
      .where(eq(treatmentCycles.id, log.treatmentCycleId))
      .limit(1);

    if (!med || !cycle) throw new Error('Medicamento ou ciclo não encontrado.');

    if (log.snoozeNotificationId) {
      await cancelNotificationIds([log.snoozeNotificationId]);
    }

    const snoozeDate = new Date(Date.now() + 15 * 60 * 1000);
    const snoozeNotifId = await scheduleSnoozeNotification({
      medicationId: med.id,
      cycleId: cycle.id,
      doseLogId: log.id,
      commercialName: med.commercialName,
      doseAmount: cycle.doseAmount,
      minutes: 15,
    });

    await db
      .update(doseLogs)
      .set({
        snoozedUntil: snoozeDate.toISOString(),
        snoozeNotificationId: snoozeNotifId,
      })
      .where(eq(doseLogs.id, doseLogId));
  } catch (error) {
    console.error('[ScheduleService] Erro ao adiar dose:', error);
    throw error;
  }
}

export type HistoryStatusFilter = 'todas' | 'nao_tomadas' | 'tomadas';

export interface DoseHistoryFilters {
  startDate?: string; // YYYY-MM-DD
  endDate?: string; // YYYY-MM-DD
  statusFilter?: HistoryStatusFilter;
  limit?: number;
}

export async function getDoseHistory(
  filters: DoseHistoryFilters = {}
): Promise<DailyDoseItem[]> {
  try {
    await markOverdueDosesAsMissed();

    const todayEnd = `${getLocalDateString()}T23:59:59`;
    const requestedEnd = filters.endDate
      ? `${filters.endDate}T23:59:59`
      : todayEnd;
    const effectiveEnd = requestedEnd < todayEnd ? requestedEnd : todayEnd;

    const conditions = [lte(doseLogs.scheduledAt, effectiveEnd)];

    if (filters.startDate) {
      conditions.push(gte(doseLogs.scheduledAt, `${filters.startDate}T00:00:00`));
    }

    if (filters.statusFilter === 'tomadas') {
      conditions.push(eq(doseLogs.status, 'tomado'));
    } else if (filters.statusFilter === 'nao_tomadas') {
      conditions.push(inArray(doseLogs.status, ['nao_tomado', 'pulado']));
    }

    const combined =
      filters.startDate || filters.endDate
        ? await db
            .select()
            .from(doseLogs)
            .where(and(...conditions))
            .orderBy(desc(doseLogs.scheduledAt))
        : await db
            .select()
            .from(doseLogs)
            .where(and(...conditions))
            .orderBy(desc(doseLogs.scheduledAt))
            .limit(filters.limit ?? 300);

    return await hydrateDoseItems(combined, false);
  } catch (error) {
    console.error('[ScheduleService] Erro ao buscar histórico de doses:', error);
    throw error;
  }
}
