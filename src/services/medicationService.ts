import { desc, eq, and, gt, inArray } from 'drizzle-orm';
import { db } from '@/db/client';
import {
  medications,
  treatmentCycles,
  doseLogs,
  Medication,
  MedicationStatus,
  MedicationType,
  PillShape,
  RecurrenceType,
  TreatmentCycle,
} from '@/db/schema';
import {
  cancelNotificationIds,
  scheduleCycleDosesNotifications,
} from './notificationService';
import {
  buildScheduledIso,
  calculateTimesFromInterval,
  getLocalDateString,
  getLocalDateTimeIso,
} from '@/utils/dateUtils';

export interface CycleInput {
  doseAmount: string;
  recurrenceType?: RecurrenceType;
  intervalHours?: number;
  startTime?: string;
  scheduledTimes?: string[];
  daysOfWeek?: number[];
  isContinuous?: boolean;
  targetOccurrences?: number | null;
  durationDays?: number | null;
  startDate?: string;
}

export interface CreateMedicationInput {
  commercialName: string;
  activeIngredient: string;
  concentration: string;
  type: MedicationType;
  boxPhotoBase64?: string | null;
  pillShape: PillShape;
  pillColorPrimary: string;
  pillColorSecondary: string;
  cycle: CycleInput;
}

export interface MedicationWithCycle extends Medication {
  activeCycle: TreatmentCycle | null;
  allCycles: TreatmentCycle[];
}

function normalizeCycleSchedule(input: CycleInput): {
  scheduledTimes: string[];
  daysOfWeek: number[];
  durationDays: number | null;
  targetOccurrences: number;
} {
  let scheduledTimes: string[] = [];

  if (input.recurrenceType === 'interval_hours') {
    const interval = input.intervalHours && input.intervalHours > 0 ? input.intervalHours : 8;
    const baseTime = input.startTime || '08:00';
    scheduledTimes = calculateTimesFromInterval(baseTime, interval);
  } else {
    scheduledTimes =
      input.scheduledTimes && input.scheduledTimes.length > 0
        ? [...input.scheduledTimes].sort()
        : ['08:00'];
  }

  const daysOfWeek = [0, 1, 2, 3, 4, 5, 6];

  const durationDays =
    input.durationDays && input.durationDays > 0 ? input.durationDays : null;

  // Quando durationDays é informado, multiplica os dias pela quantidade de horários no dia.
  const targetOccurrences = durationDays
    ? durationDays * scheduledTimes.length
    : input.targetOccurrences && input.targetOccurrences > 0
      ? input.targetOccurrences
      : scheduledTimes.length;

  return { scheduledTimes, daysOfWeek, durationDays, targetOccurrences };
}

/**
 * Gera exatamente N horários agendados (YYYY-MM-DDTHH:mm:00) repetindo
 * os horários fixos informados a partir de startDate.
 */
function buildOccurrenceSlots(
  startDate: string,
  scheduledTimes: string[],
  targetOccurrences: number
): string[] {
  const slots: string[] = [];
  const [y, m, d] = startDate.split('-').map(Number);
  let dayOffset = 0;

  while (slots.length < targetOccurrences) {
    const currentDay = new Date(y, m - 1, d + dayOffset);
    const dateStr = getLocalDateString(currentDay);

    for (const timeStr of scheduledTimes) {
      if (slots.length >= targetOccurrences) break;
      slots.push(buildScheduledIso(dateStr, timeStr));
    }
    dayOffset += 1;
  }

  return slots;
}

async function persistScheduledDoseNotifications(
  cycleId: number,
  scheduledMap: Map<number, string>
): Promise<string[]> {
  const notifIds = Array.from(scheduledMap.values());

  await db.transaction(async (tx) => {
    for (const [doseLogId, notificationId] of scheduledMap.entries()) {
      await tx
        .update(doseLogs)
        .set({ notificationId })
        .where(eq(doseLogs.id, doseLogId));
    }

    await tx
      .update(treatmentCycles)
      .set({ notificationIds: JSON.stringify(notifIds) })
      .where(eq(treatmentCycles.id, cycleId));
  });

  return notifIds;
}

export async function createMedicationWithCycle(
  input: CreateMedicationInput
): Promise<MedicationWithCycle> {
  const commercialName = input.commercialName.trim();
  const activeIngredient = input.activeIngredient.trim();
  const concentration = input.concentration.trim();

  if (!commercialName || !activeIngredient || !concentration) {
    throw new Error('Preencha nome comercial, princípio ativo e dosagem.');
  }

  try {
    const now = new Date().toISOString();
    const startDate = input.cycle.startDate || getLocalDateString();
    const { scheduledTimes, daysOfWeek, durationDays, targetOccurrences } =
      normalizeCycleSchedule(input.cycle);

    const slots = buildOccurrenceSlots(
      startDate,
      scheduledTimes,
      targetOccurrences
    );

    const { createdMed, createdCycle, createdDoseLogs } = await db.transaction(
      async (tx) => {
        const [medRow] = await tx
          .insert(medications)
          .values({
            commercialName,
            activeIngredient,
            concentration,
            type: input.type,
            status: 'ativo',
            boxPhotoBase64: input.boxPhotoBase64 || null,
            pillShape: input.pillShape,
            pillColorPrimary: input.pillColorPrimary,
            pillColorSecondary: input.pillColorSecondary,
            createdAt: now,
            updatedAt: now,
          })
          .returning();

        const [cycleRow] = await tx
          .insert(treatmentCycles)
          .values({
            medicationId: medRow.id,
            doseAmount: input.cycle.doseAmount.trim() || '1 dose',
            recurrenceType: 'fixed_times',
            intervalHours: null,
            scheduledTimes: JSON.stringify(scheduledTimes),
            daysOfWeek: JSON.stringify(daysOfWeek),
            isContinuous: false,
            targetOccurrences,
            durationDays,
            takenCount: 0,
            startDate,
            endDate: null,
            isActive: true,
            notificationIds: '[]',
            createdAt: now,
          })
          .returning();

        const insertedLogs =
          slots.length > 0
            ? await tx
                .insert(doseLogs)
                .values(
                  slots.map((scheduledAt) => ({
                    treatmentCycleId: cycleRow.id,
                    medicationId: medRow.id,
                    scheduledAt,
                    status: 'pendente' as const,
                    takenAt: null,
                    snoozedUntil: null,
                    notificationId: null,
                    snoozeNotificationId: null,
                    notes: null,
                    createdAt: now,
                  }))
                )
                .returning()
            : [];

        return {
          createdMed: medRow,
          createdCycle: cycleRow,
          createdDoseLogs: insertedLogs,
        };
      }
    );

    const scheduledMap = await scheduleCycleDosesNotifications({
      medicationId: createdMed.id,
      cycleId: createdCycle.id,
      commercialName: createdMed.commercialName,
      concentration: createdMed.concentration,
      doseAmount: createdCycle.doseAmount,
      doses: createdDoseLogs.map((d) => ({
        id: d.id,
        scheduledAt: d.scheduledAt,
      })),
    });

    if (scheduledMap.size > 0) {
      const notifIds = await persistScheduledDoseNotifications(
        createdCycle.id,
        scheduledMap
      );
      createdCycle.notificationIds = JSON.stringify(notifIds);
    }

    return {
      ...createdMed,
      activeCycle: createdCycle,
      allCycles: [createdCycle],
    };
  } catch (error) {
    console.error('[MedicationService] Erro ao cadastrar medicamento:', error);
    throw error;
  }
}

export async function listMedicationsByStatus(
  status?: MedicationStatus
): Promise<MedicationWithCycle[]> {
  try {
    const meds = status
      ? await db
          .select()
          .from(medications)
          .where(eq(medications.status, status))
          .orderBy(desc(medications.updatedAt))
      : await db
          .select()
          .from(medications)
          .orderBy(desc(medications.updatedAt));

    if (meds.length === 0) return [];

    const allCycles = await db
      .select()
      .from(treatmentCycles)
      .where(
        inArray(
          treatmentCycles.medicationId,
          meds.map((m) => m.id)
        )
      )
      .orderBy(desc(treatmentCycles.id));

    const cyclesByMed = new Map<number, TreatmentCycle[]>();
    for (const c of allCycles) {
      const list = cyclesByMed.get(c.medicationId) ?? [];
      list.push(c);
      cyclesByMed.set(c.medicationId, list);
    }

    return meds.map((med) => {
      const cycles = cyclesByMed.get(med.id) ?? [];
      const activeCycle = cycles.find((c) => c.isActive) ?? cycles[0] ?? null;
      return {
        ...med,
        activeCycle,
        allCycles: cycles,
      };
    });
  } catch (error) {
    console.error('[MedicationService] Erro ao listar medicamentos:', error);
    throw error;
  }
}

export async function getMedicationDetail(
  medicationId: number
): Promise<MedicationWithCycle | null> {
  try {
    const rows = await db
      .select()
      .from(medications)
      .where(eq(medications.id, medicationId))
      .limit(1);

    if (!rows[0]) return null;

    const cycles = await db
      .select()
      .from(treatmentCycles)
      .where(eq(treatmentCycles.medicationId, medicationId))
      .orderBy(desc(treatmentCycles.id));

    const activeCycle = cycles.find((c) => c.isActive) ?? null;

    return {
      ...rows[0],
      activeCycle,
      allCycles: cycles,
    };
  } catch (error) {
    console.error('[MedicationService] Erro ao buscar detalhes do medicamento:', error);
    throw error;
  }
}

/**
 * Arquiva o medicamento (exclusão lógica com data_fim registrada no ciclo),
 * encerrando lembretes, limpando doses futuras ainda pendentes e mantendo todo o histórico.
 */
export async function archiveMedication(medicationId: number): Promise<void> {
  try {
    const now = new Date().toISOString();
    const nowLocalIso = getLocalDateTimeIso();
    const todayDate = getLocalDateString();
    const detail = await getMedicationDetail(medicationId);
    if (!detail) throw new Error('Medicamento não encontrado.');

    const activeCycles = detail.allCycles.filter((c) => c.isActive);
    const idsToCancel: string[] = [];
    for (const cycle of activeCycles) {
      const cycleNotifIds: string[] = JSON.parse(cycle.notificationIds || '[]');
      idsToCancel.push(...cycleNotifIds);

      const cycleLogs = await db
        .select()
        .from(doseLogs)
        .where(eq(doseLogs.treatmentCycleId, cycle.id));
      for (const log of cycleLogs) {
        if (log.notificationId) idsToCancel.push(log.notificationId);
        if (log.snoozeNotificationId) idsToCancel.push(log.snoozeNotificationId);
      }
    }
    await cancelNotificationIds(idsToCancel);

    await db.transaction(async (tx) => {
      for (const cycle of activeCycles) {
        await tx
          .delete(doseLogs)
          .where(
            and(
              eq(doseLogs.treatmentCycleId, cycle.id),
              eq(doseLogs.status, 'pendente'),
              gt(doseLogs.scheduledAt, nowLocalIso)
            )
          );

        await tx
          .update(doseLogs)
          .set({ notificationId: null, snoozeNotificationId: null })
          .where(eq(doseLogs.treatmentCycleId, cycle.id));

        await tx
          .update(treatmentCycles)
          .set({
            isActive: false,
            endDate: todayDate,
            notificationIds: '[]',
          })
          .where(eq(treatmentCycles.id, cycle.id));
      }

      await tx
        .update(medications)
        .set({ status: 'arquivado', updatedAt: now })
        .where(eq(medications.id, medicationId));
    });
  } catch (error) {
    console.error('[MedicationService] Erro ao arquivar medicamento:', error);
    throw error;
  }
}

/**
 * Reativa um medicamento arquivado ou inativo criando um novo ciclo de tratamento
 * com nova data_inicio, preservando integralmente os ciclos e datas anteriores.
 */
export async function reactivateMedicationWithNewCycle(
  medicationId: number,
  cycleInput: CycleInput
): Promise<void> {
  try {
    const now = new Date().toISOString();
    const todayDate = cycleInput.startDate || getLocalDateString();
    const detail = await getMedicationDetail(medicationId);
    if (!detail) throw new Error('Medicamento não encontrado.');

    // Cancela lembretes de qualquer ciclo anterior que ainda esteja marcado como ativo
    const activeOldCycles = detail.allCycles.filter((c) => c.isActive);
    const oldNotifIds: string[] = [];
    for (const oldCycle of activeOldCycles) {
      const notifIds: string[] = JSON.parse(oldCycle.notificationIds || '[]');
      oldNotifIds.push(...notifIds);

      const oldLogs = await db
        .select()
        .from(doseLogs)
        .where(eq(doseLogs.treatmentCycleId, oldCycle.id));
      for (const log of oldLogs) {
        if (log.notificationId) oldNotifIds.push(log.notificationId);
        if (log.snoozeNotificationId) oldNotifIds.push(log.snoozeNotificationId);
      }
    }
    await cancelNotificationIds(oldNotifIds);

    const { scheduledTimes, daysOfWeek, durationDays, targetOccurrences } =
      normalizeCycleSchedule(cycleInput);

    const slots = buildOccurrenceSlots(
      todayDate,
      scheduledTimes,
      targetOccurrences
    );

    const { newCycle, createdDoseLogs } = await db.transaction(async (tx) => {
      for (const oldCycle of activeOldCycles) {
        await tx
          .update(doseLogs)
          .set({ notificationId: null, snoozeNotificationId: null })
          .where(eq(doseLogs.treatmentCycleId, oldCycle.id));

        await tx
          .update(treatmentCycles)
          .set({
            isActive: false,
            endDate: oldCycle.endDate || todayDate,
            notificationIds: '[]',
          })
          .where(eq(treatmentCycles.id, oldCycle.id));
      }

      const [cycleRow] = await tx
        .insert(treatmentCycles)
        .values({
          medicationId: detail.id,
          doseAmount: cycleInput.doseAmount.trim() || '1 dose',
          recurrenceType: 'fixed_times',
          intervalHours: null,
          scheduledTimes: JSON.stringify(scheduledTimes),
          daysOfWeek: JSON.stringify(daysOfWeek),
          isContinuous: false,
          targetOccurrences,
          durationDays,
          takenCount: 0,
          startDate: todayDate,
          endDate: null,
          isActive: true,
          notificationIds: '[]',
          createdAt: now,
        })
        .returning();

      const insertedLogs =
        slots.length > 0
          ? await tx
              .insert(doseLogs)
              .values(
                slots.map((scheduledAt) => ({
                  treatmentCycleId: cycleRow.id,
                  medicationId: detail.id,
                  scheduledAt,
                  status: 'pendente' as const,
                  takenAt: null,
                  snoozedUntil: null,
                  notificationId: null,
                  snoozeNotificationId: null,
                  notes: null,
                  createdAt: now,
                }))
              )
              .returning()
          : [];

      await tx
        .update(medications)
        .set({ status: 'ativo', updatedAt: now })
        .where(eq(medications.id, medicationId));

      return { newCycle: cycleRow, createdDoseLogs: insertedLogs };
    });

    const scheduledMap = await scheduleCycleDosesNotifications({
      medicationId: detail.id,
      cycleId: newCycle.id,
      commercialName: detail.commercialName,
      concentration: detail.concentration,
      doseAmount: newCycle.doseAmount,
      doses: createdDoseLogs.map((d) => ({
        id: d.id,
        scheduledAt: d.scheduledAt,
      })),
    });

    await persistScheduledDoseNotifications(newCycle.id, scheduledMap);
  } catch (error) {
    console.error('[MedicationService] Erro ao reativar medicamento:', error);
    throw error;
  }
}

export async function updateMedicationBoxPhoto(
  medicationId: number,
  boxPhotoBase64: string | null
): Promise<void> {
  try {
    const now = new Date().toISOString();
    await db
      .update(medications)
      .set({ boxPhotoBase64, updatedAt: now })
      .where(eq(medications.id, medicationId));
  } catch (error) {
    console.error('[MedicationService] Erro ao atualizar foto da caixa:', error);
    throw error;
  }
}
