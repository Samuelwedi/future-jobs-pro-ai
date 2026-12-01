import { addDays, addMonths, endOfMonth, endOfWeek, startOfDay, startOfMonth, startOfWeek } from 'date-fns';

export type ScheduleViewMode = 'month' | 'week' | '3days' | 'day';
const monday = { weekStartsOn: 1 } as const;

export function scheduleViewRange(anchor: Date, mode: ScheduleViewMode) {
  const day = startOfDay(anchor);
  if (mode === 'month') {
    return { start: startOfWeek(startOfMonth(day), monday), end: startOfDay(endOfWeek(endOfMonth(day), monday)) };
  }
  if (mode === 'week') return { start: startOfWeek(day, monday), end: startOfDay(endOfWeek(day, monday)) };
  return { start: day, end: addDays(day, mode === '3days' ? 2 : 0) };
}

export function stepScheduleView(anchor: Date, mode: ScheduleViewMode, direction: -1 | 1) {
  if (mode === 'month') return addMonths(startOfDay(anchor), direction);
  const period = mode === 'week' ? 7 : mode === '3days' ? 3 : 1;
  return addDays(startOfDay(anchor), period * direction);
}
