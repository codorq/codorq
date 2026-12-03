import type { LessonRecord, MemoryStats } from '../types'

export type MemoryOverviewData = {
  stats: MemoryStats | null
  statsError: string
  lessons: LessonRecord[]
  lessonsError: string
}

function messageOf(reason: unknown): string {
  const raw = reason instanceof Error ? reason.message : String(reason ?? '')
  return raw.trim() || 'Request failed'
}

/**
 * The Overview draws from two independent endpoints. They used to be awaited through one
 * Promise.all under one catch, so a single rejection discarded the response that had succeeded and
 * left the panel indistinguishable from an empty memory store — the reported "0 active" badge came
 * from the stats request failing, not from there being no lessons.
 */
export async function loadMemoryOverview(sources: {
  fetchStats(): Promise<{ stats: MemoryStats }>
  fetchLessons(): Promise<{ lessons: LessonRecord[] }>
}): Promise<MemoryOverviewData> {
  const [statsResult, lessonsResult] = await Promise.allSettled([sources.fetchStats(), sources.fetchLessons()])
  return {
    stats: statsResult.status === 'fulfilled' ? statsResult.value.stats ?? null : null,
    statsError: statsResult.status === 'rejected' ? messageOf(statsResult.reason) : '',
    lessons: lessonsResult.status === 'fulfilled' ? lessonsResult.value.lessons || [] : [],
    lessonsError: lessonsResult.status === 'rejected' ? messageOf(lessonsResult.reason) : ''
  }
}

/**
 * The count the badge may honestly claim. Falling back to the loaded sample is fine when the
 * lessons themselves arrived, but a failed lessons request knows nothing about the store, so it
 * reports unknown rather than zero.
 */
export function activeLessonCountLabel(data: Pick<MemoryOverviewData, 'stats' | 'lessons' | 'lessonsError'>): string {
  const total = data.stats?.lessons?.total
  if (typeof total === 'number') return `${total} active`
  if (data.lessonsError) return 'count unavailable'
  return `${data.lessons.length} active`
}
