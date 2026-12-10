import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';

export const MEDICATION_CHANNEL_ID = 'medication-reminders';
export const NOTIFICATION_CATEGORY_DOSE = 'DOSE_REMINDER_CATEGORY';
export const ACTION_TAKE_DOSE = 'ACTION_TAKE_DOSE';
export const ACTION_SNOOZE_15M = 'ACTION_SNOOZE_15M';

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowAlert: true,
    shouldPlaySound: true,
    shouldSetBadge: true,
    priority: Notifications.AndroidNotificationPriority.MAX,
  }),
});

export function parseScheduledAtToDate(scheduledAt: string): Date | null {
  const [datePart, timePart] = scheduledAt.split('T');
  if (!datePart || !timePart) return null;

  const [y, m, d] = datePart.split('-').map(Number);
  const [hour, minute] = timePart.split(':').map(Number);

  if (
    !Number.isFinite(y) ||
    !Number.isFinite(m) ||
    !Number.isFinite(d) ||
    !Number.isFinite(hour) ||
    !Number.isFinite(minute)
  ) {
    return null;
  }

  return new Date(y, m - 1, d, hour, minute, 0, 0);
}

function triggerMatchesTargetDate(
  trigger: Notifications.NotificationTrigger | null,
  targetDate: Date
): boolean {
  if (!trigger || typeof trigger !== 'object') return false;

  const t = trigger as unknown as Record<string, unknown>;

  if (typeof t.value === 'number') {
    return Math.abs(t.value - targetDate.getTime()) < 60_000;
  }

  if (typeof t.date === 'number') {
    return Math.abs(t.date - targetDate.getTime()) < 60_000;
  }

  if (t.dateComponents && typeof t.dateComponents === 'object') {
    const dc = t.dateComponents as {
      year?: number;
      month?: number;
      day?: number;
      hour?: number;
      minute?: number;
    };
    return (
      dc.year === targetDate.getFullYear() &&
      dc.month === targetDate.getMonth() + 1 &&
      dc.day === targetDate.getDate() &&
      dc.hour === targetDate.getHours() &&
      dc.minute === targetDate.getMinutes()
    );
  }

  return false;
}

export async function setupNotifications(): Promise<boolean> {
  try {
    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync(MEDICATION_CHANNEL_ID, {
        name: 'Lembretes de Medicamentos',
        importance: Notifications.AndroidImportance.MAX,
        vibrationPattern: [0, 250, 250, 250],
        lightColor: '#2563EB',
        lockscreenVisibility:
          Notifications.AndroidNotificationVisibility.PUBLIC,
        bypassDnd: true,
        sound: 'default',
      });
    }

    await Notifications.setNotificationCategoryAsync(
      NOTIFICATION_CATEGORY_DOSE,
      [
        {
          identifier: ACTION_TAKE_DOSE,
          buttonTitle: 'Marcar como Tomado',
          options: { opensAppToForeground: true },
        },
        {
          identifier: ACTION_SNOOZE_15M,
          buttonTitle: 'Adiar 15 min',
          options: { opensAppToForeground: false },
        },
      ]
    );

    const { status: existingStatus } =
      await Notifications.getPermissionsAsync();
    let finalStatus = existingStatus;

    if (existingStatus !== 'granted') {
      const { status } = await Notifications.requestPermissionsAsync();
      finalStatus = status;
    }

    return finalStatus === 'granted';
  } catch (error) {
    console.error(
      '[NotificationService] Erro ao configurar notificações:',
      error
    );
    return false;
  }
}

export interface ScheduleDoseNotificationParams {
  doseLogId: number;
  medicationId: number;
  cycleId: number;
  commercialName: string;
  concentration: string;
  doseAmount: string;
  scheduledAt: string; // YYYY-MM-DDTHH:mm:00
}

export async function scheduleDoseNotification(
  params: ScheduleDoseNotificationParams,
  skipPermissionCheck: boolean = false
): Promise<string | null> {
  try {
    if (!skipPermissionCheck) {
      const hasPermission = await setupNotifications();
      if (!hasPermission) {
        return null;
      }
    }

    const triggerDate = parseScheduledAtToDate(params.scheduledAt);
    if (!triggerDate || triggerDate.getTime() <= Date.now()) {
      return null;
    }

    const timeStr = `${String(triggerDate.getHours()).padStart(2, '0')}:${String(
      triggerDate.getMinutes()
    ).padStart(2, '0')}`;

    const id = await Notifications.scheduleNotificationAsync({
      content: {
        title: `Hora do remédio: ${params.commercialName} (${params.concentration})`,
        body: `Tomar ${params.doseAmount} — Horário previsto: ${timeStr}`,
        sound: 'default',
        priority: Notifications.AndroidNotificationPriority.MAX,
        categoryIdentifier: NOTIFICATION_CATEGORY_DOSE,
        data: {
          medicationId: params.medicationId,
          cycleId: params.cycleId,
          doseLogId: params.doseLogId,
          scheduledAt: params.scheduledAt,
          scheduledTime: timeStr,
        },
      },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.DATE,
        date: triggerDate,
        channelId: MEDICATION_CHANNEL_ID,
      },
    });

    return id;
  } catch (error) {
    console.error(
      '[NotificationService] Erro ao agendar notificação da dose:',
      params.doseLogId,
      error
    );
    return null;
  }
}

export interface DoseScheduleSlot {
  id: number;
  scheduledAt: string;
}

export interface ScheduleCycleDosesParams {
  medicationId: number;
  cycleId: number;
  commercialName: string;
  concentration: string;
  doseAmount: string;
  doses: DoseScheduleSlot[];
}

export async function scheduleCycleDosesNotifications(
  params: ScheduleCycleDosesParams
): Promise<Map<number, string>> {
  const scheduledMap = new Map<number, string>();

  try {
    if (params.doses.length === 0) {
      return scheduledMap;
    }

    const hasPermission = await setupNotifications();
    if (!hasPermission) {
      return scheduledMap;
    }

    for (const dose of params.doses) {
      const notifId = await scheduleDoseNotification(
        {
          doseLogId: dose.id,
          medicationId: params.medicationId,
          cycleId: params.cycleId,
          commercialName: params.commercialName,
          concentration: params.concentration,
          doseAmount: params.doseAmount,
          scheduledAt: dose.scheduledAt,
        },
        true
      );
      if (notifId) {
        scheduledMap.set(dose.id, notifId);
      }
    }

    return scheduledMap;
  } catch (error) {
    console.error('[NotificationService] Erro ao agendar lembretes do ciclo:', error);
    return scheduledMap;
  }
}

export async function scheduleSnoozeNotification(params: {
  medicationId: number;
  cycleId: number;
  doseLogId: number;
  commercialName: string;
  doseAmount: string;
  minutes?: number;
}): Promise<string | null> {
  try {
    const minutes = params.minutes ?? 15;
    const id = await Notifications.scheduleNotificationAsync({
      content: {
        title: `Lembrete adiado: ${params.commercialName}`,
        body: `Não esqueça de tomar ${params.doseAmount}`,
        sound: 'default',
        priority: Notifications.AndroidNotificationPriority.MAX,
        categoryIdentifier: NOTIFICATION_CATEGORY_DOSE,
        data: {
          medicationId: params.medicationId,
          cycleId: params.cycleId,
          doseLogId: params.doseLogId,
        },
      },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL,
        seconds: minutes * 60,
        repeats: false,
        channelId: MEDICATION_CHANNEL_ID,
      },
    });
    return id;
  } catch (error) {
    console.error('[NotificationService] Erro ao agendar soneca:', error);
    return null;
  }
}

export async function cancelNotificationIds(ids: string[]): Promise<void> {
  const uniqueIds = Array.from(new Set(ids.filter(Boolean)));
  for (const id of uniqueIds) {
    try {
      await Notifications.cancelScheduledNotificationAsync(id);
    } catch (error) {
      console.warn(
        '[NotificationService] Falha ao cancelar notificação:',
        id,
        error
      );
    }
  }
}

export interface CancelDoseNotificationsParams {
  doseLogId: number;
  cycleId: number;
  scheduledAt: string;
  notificationId?: string | null;
  snoozeNotificationId?: string | null;
}

/**
 * Cancela a notificação agendada e eventual soneca de uma dose específica.
 * Também remove notificações legadas (criadas antes de salvar `notification_id` em `dose_logs`).
 */
export async function cancelDoseScheduledNotifications(
  params: CancelDoseNotificationsParams
): Promise<string[]> {
  const idsToCancel = new Set<string>();

  if (params.notificationId) {
    idsToCancel.add(params.notificationId);
  }
  if (params.snoozeNotificationId) {
    idsToCancel.add(params.snoozeNotificationId);
  }

  try {
    const targetDate = parseScheduledAtToDate(params.scheduledAt);
    const scheduled = await Notifications.getAllScheduledNotificationsAsync();

    for (const req of scheduled) {
      const data = req.content.data as {
        doseLogId?: number;
        cycleId?: number;
        scheduledAt?: string;
      };

      if (data?.doseLogId === params.doseLogId) {
        idsToCancel.add(req.identifier);
        continue;
      }

      if (data?.cycleId === params.cycleId) {
        if (data.scheduledAt === params.scheduledAt) {
          idsToCancel.add(req.identifier);
        } else if (
          !data.scheduledAt &&
          targetDate &&
          triggerMatchesTargetDate(req.trigger, targetDate)
        ) {
          idsToCancel.add(req.identifier);
        }
      }
    }
  } catch (error) {
    console.warn(
      '[NotificationService] Falha ao inspecionar notificações agendadas:',
      error
    );
  }

  const cancelledIds = Array.from(idsToCancel);
  await cancelNotificationIds(cancelledIds);
  return cancelledIds;
}
