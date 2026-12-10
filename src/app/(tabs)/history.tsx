import React, { useCallback, useMemo, useState } from 'react';
import {
  View,
  Text,
  SectionList,
  RefreshControl,
  TouchableOpacity,
} from 'react-native';
import { useFocusEffect } from 'expo-router';
import { Calendar, ChevronLeft, ChevronRight } from 'lucide-react-native';
import {
  DailyDoseItem,
  getDoseHistory,
  HistoryStatusFilter,
} from '@/services/scheduleService';
import {
  extractIsoDatePart,
  formatDateDisplay,
  formatDateTimeDisplay,
  formatTimeDisplay,
  getLocalDateString,
} from '@/utils/dateUtils';
import { PillIcon } from '@/components/PillIcon';
import {
  DoseStatusBadge,
  getDoseCardClass,
  getDoseVisualStatus,
} from '@/components/DoseStatusBadge';

interface HistorySection {
  dateKey: string;
  title: string;
  data: DailyDoseItem[];
}

type PeriodMode = 'month' | 'all';

const MONTH_NAMES = [
  'Janeiro',
  'Fevereiro',
  'Março',
  'Abril',
  'Maio',
  'Junho',
  'Julho',
  'Agosto',
  'Setembro',
  'Outubro',
  'Novembro',
  'Dezembro',
] as const;

const STATUS_TABS: {
  id: HistoryStatusFilter;
  label: string;
  testID: string;
}[] = [
  { id: 'todas', label: 'Todas', testID: 'history-filter-status-todas' },
  {
    id: 'nao_tomadas',
    label: 'Não tomadas',
    testID: 'history-filter-status-nao-tomadas',
  },
  { id: 'tomadas', label: 'Tomadas', testID: 'history-filter-status-tomadas' },
];

function getMonthDateRange(
  year: number,
  monthIndex: number
): { startDate: string; endDate: string } {
  const monthStr = String(monthIndex + 1).padStart(2, '0');
  const lastDay = new Date(year, monthIndex + 1, 0).getDate();
  return {
    startDate: `${year}-${monthStr}-01`,
    endDate: `${year}-${monthStr}-${String(lastDay).padStart(2, '0')}`,
  };
}

export default function HistoryScreen() {
  const [selectedYear, setSelectedYear] = useState<number>(() =>
    new Date().getFullYear()
  );
  const [selectedMonth, setSelectedMonth] = useState<number>(() =>
    new Date().getMonth()
  );
  const [periodMode, setPeriodMode] = useState<PeriodMode>('month');
  const [statusFilter, setStatusFilter] =
    useState<HistoryStatusFilter>('todas');
  const [history, setHistory] = useState<DailyDoseItem[]>([]);
  const [refreshing, setRefreshing] = useState(false);

  const now = new Date();
  const isCurrentMonth =
    selectedYear === now.getFullYear() && selectedMonth === now.getMonth();

  const loadHistory = useCallback(async () => {
    try {
      const range =
        periodMode === 'month'
          ? getMonthDateRange(selectedYear, selectedMonth)
          : undefined;

      const items = await getDoseHistory({
        startDate: range?.startDate,
        endDate: range?.endDate,
        statusFilter,
      });
      setHistory(items);
    } catch (error) {
      console.error('[HistoryScreen] Erro ao carregar histórico:', error);
    }
  }, [periodMode, selectedYear, selectedMonth, statusFilter]);

  useFocusEffect(
    useCallback(() => {
      loadHistory();
    }, [loadHistory])
  );

  const handleRefresh = async () => {
    setRefreshing(true);
    await loadHistory();
    setRefreshing(false);
  };

  const handlePrevMonth = () => {
    setPeriodMode('month');
    if (selectedMonth === 0) {
      setSelectedMonth(11);
      setSelectedYear((y) => y - 1);
    } else {
      setSelectedMonth((m) => m - 1);
    }
  };

  const handleNextMonth = () => {
    if (periodMode === 'month' && isCurrentMonth) return;
    setPeriodMode('month');
    if (isCurrentMonth) return;
    if (selectedMonth === 11) {
      setSelectedMonth(0);
      setSelectedYear((y) => y + 1);
    } else {
      setSelectedMonth((m) => m + 1);
    }
  };

  const handleResetToCurrentMonth = () => {
    const today = new Date();
    setSelectedYear(today.getFullYear());
    setSelectedMonth(today.getMonth());
    setPeriodMode('month');
  };

  const handleToggleAllPeriod = () => {
    setPeriodMode((prev) => (prev === 'all' ? 'month' : 'all'));
  };

  const sections = useMemo<HistorySection[]>(() => {
    const groups = new Map<string, DailyDoseItem[]>();
    const todayStr = getLocalDateString();

    for (const item of history) {
      const referenceIso = item.doseLog.takenAt || item.doseLog.scheduledAt;
      const dateKey = extractIsoDatePart(referenceIso);
      const list = groups.get(dateKey) ?? [];
      list.push(item);
      groups.set(dateKey, list);
    }

    const sortedKeys = Array.from(groups.keys()).sort((a, b) =>
      b.localeCompare(a)
    );

    return sortedKeys.map((dateKey) => {
      const formatted = formatDateDisplay(dateKey);
      const title =
        dateKey === todayStr ? `Hoje — ${formatted}` : formatted;
      return {
        dateKey,
        title,
        data: groups.get(dateKey) ?? [],
      };
    });
  }, [history]);

  const monthLabel = `${MONTH_NAMES[selectedMonth]}/${selectedYear}`;
  const isNextDisabled = isCurrentMonth;
  const hasActiveFilter = periodMode === 'month' || statusFilter !== 'todas';

  return (
    <View className="flex-1 bg-slate-50 px-4 pt-4">
      {/* Filtro de Período: Navegador de Mês + Todos */}
      <View className="flex-row items-center gap-2 mb-3">
        <View
          className={`flex-1 flex-row items-center justify-between bg-white border rounded-2xl p-2 ${
            periodMode === 'month' ? 'border-blue-200' : 'border-slate-200'
          }`}
        >
          <TouchableOpacity
            testID="history-btn-prev-month"
            onPress={handlePrevMonth}
            className="p-2 rounded-lg bg-slate-100"
          >
            <ChevronLeft size={16} color="#334155" />
          </TouchableOpacity>

          <TouchableOpacity
            testID="history-btn-current-month"
            onPress={handleResetToCurrentMonth}
            className="flex-row items-center px-2"
          >
            <Calendar
              size={14}
              color={periodMode === 'month' ? '#2563EB' : '#64748B'}
            />
            <Text
              testID="history-month-label"
              className={`text-xs font-bold ml-1.5 ${
                periodMode === 'month' ? 'text-slate-900' : 'text-slate-400'
              }`}
            >
              {monthLabel}
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            testID="history-btn-next-month"
            disabled={isNextDisabled}
            onPress={handleNextMonth}
            className={`p-2 rounded-lg bg-slate-100 ${
              isNextDisabled ? 'opacity-40' : ''
            }`}
          >
            <ChevronRight size={16} color="#334155" />
          </TouchableOpacity>
        </View>

        <TouchableOpacity
          testID="history-filter-period-all"
          onPress={handleToggleAllPeriod}
          className={`px-3.5 py-3.5 rounded-2xl border items-center justify-center ${
            periodMode === 'all'
              ? 'bg-blue-600 border-blue-600'
              : 'bg-white border-slate-200'
          }`}
        >
          <Text
            className={`text-xs font-bold ${
              periodMode === 'all' ? 'text-white' : 'text-slate-700'
            }`}
          >
            Todos
          </Text>
        </TouchableOpacity>
      </View>

      {/* Filtro de Status */}
      <View className="flex-row bg-white border border-slate-200 rounded-xl p-1 mb-3">
        {STATUS_TABS.map((tab) => {
          const active = statusFilter === tab.id;
          return (
            <TouchableOpacity
              key={tab.id}
              testID={tab.testID}
              onPress={() => setStatusFilter(tab.id)}
              className={`flex-1 py-2 rounded-lg items-center ${
                active ? 'bg-blue-600' : 'bg-transparent'
              }`}
            >
              <Text
                className={`text-xs font-bold ${
                  active ? 'text-white' : 'text-slate-600'
                }`}
              >
                {tab.label}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>

      <SectionList
        sections={sections}
        keyExtractor={(item) => String(item.doseLog.id)}
        stickySectionHeadersEnabled={false}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={handleRefresh} />
        }
        contentContainerStyle={{ paddingBottom: 32 }}
        renderSectionHeader={({ section }) => (
          <View className="flex-row items-center justify-between bg-slate-200/70 px-3.5 py-2 rounded-xl mt-2 mb-2">
            <View className="flex-row items-center">
              <Calendar size={14} color="#2563EB" />
              <Text className="text-xs font-bold text-slate-800 ml-1.5">
                {section.title}
              </Text>
            </View>
            <Text className="text-[11px] font-semibold text-slate-600">
              {section.data.length}{' '}
              {section.data.length === 1 ? 'registro' : 'registros'}
            </Text>
          </View>
        )}
        renderItem={({ item }) => {
          const visualStatus = getDoseVisualStatus(item.doseLog);
          return (
            <View
              testID={`history-item-${item.doseLog.id}`}
              className={`border rounded-2xl p-4 mb-2.5 flex-row items-center ${getDoseCardClass(
                visualStatus
              )}`}
            >
              <View className="mr-3">
                <PillIcon
                  shape={item.medication.pillShape}
                  primaryColor={item.medication.pillColorPrimary}
                  secondaryColor={item.medication.pillColorSecondary}
                  size={34}
                />
              </View>
              <View className="flex-1">
                <View className="flex-row items-start justify-between">
                  <Text className="text-sm font-bold text-slate-900 flex-1 mr-2">
                    {item.medication.commercialName} (
                    {item.medication.concentration})
                  </Text>
                  <DoseStatusBadge
                    status={visualStatus}
                    testID={`history-item-status-${item.doseLog.id}`}
                  />
                </View>
                <Text className="text-xs text-slate-600">
                  Dose: {item.cycle.doseAmount} • Agendado:{' '}
                  {formatDateTimeDisplay(item.doseLog.scheduledAt)}
                </Text>
                {visualStatus === 'tomado' && item.doseLog.takenAt && (
                  <Text className="text-xs font-semibold text-emerald-800 mt-1">
                    {formatDateDisplay(item.doseLog.takenAt)} às{' '}
                    {formatTimeDisplay(item.doseLog.takenAt)}
                  </Text>
                )}
              </View>
            </View>
          );
        }}
        ListEmptyComponent={
          <View
            testID="history-empty-state"
            className="bg-white border border-slate-200 rounded-2xl p-8 items-center justify-center mt-4"
          >
            <Text className="text-base font-bold text-slate-800 text-center">
              {hasActiveFilter
                ? 'Nenhum registro encontrado para este filtro'
                : 'Nenhum registro no histórico ainda'}
            </Text>
            <Text className="text-xs text-slate-500 text-center mt-1">
              {hasActiveFilter
                ? 'Tente mudar o mês selecionado ou alternar o filtro de status acima.'
                : 'Assim que você cadastrar medicamentos, as doses aparecerão aqui agrupadas por data, com o status de cada uma.'}
            </Text>
          </View>
        }
      />
    </View>
  );
}
