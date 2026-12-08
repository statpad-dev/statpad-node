import { describe, expect, it } from 'vitest';

import { type League, type LiveState, periodLabel } from '../src/index.js';

type LeagueFields = Pick<League, 'sport' | 'period_kind' | 'regulation_periods'>;

const leagues: Record<string, LeagueFields> = {
  epl: { sport: 'soccer', period_kind: 'half', regulation_periods: 2 },
  mlb: { sport: 'baseball', period_kind: 'inning', regulation_periods: 9 },
  nba: { sport: 'basketball', period_kind: 'quarter', regulation_periods: 4 },
  ncaab: { sport: 'basketball', period_kind: 'half', regulation_periods: 2 },
  nfl: { sport: 'football', period_kind: 'quarter', regulation_periods: 4 },
  nhl: { sport: 'hockey', period_kind: 'period', regulation_periods: 3 },
};

const labels = (league: string, gameType: 'regular' | 'playoff', periods: number) =>
  Array.from({ length: periods }, (_, i) =>
    periodLabel(leagues[league]!, { game_type: gameType }, { period: i + 1, period_half: null }),
  );

describe('periodLabel', () => {
  it.each([
    ['epl', 'regular', ['1st half', '2nd half', 'Extra time', 'Extra time', 'Penalties']],
    ['nba', 'regular', ['1st quarter', '2nd quarter', '3rd quarter', '4th quarter', 'OT', '2OT']],
    ['ncaab', 'regular', ['1st half', '2nd half', 'OT', '2OT']],
    ['nfl', 'regular', ['1st quarter', '2nd quarter', '3rd quarter', '4th quarter', 'OT']],
    ['nhl', 'regular', ['1st period', '2nd period', '3rd period', 'OT', 'Shootout']],
    ['nhl', 'playoff', ['1st period', '2nd period', '3rd period', 'OT', '2OT', '3OT']],
  ] as const)('labels each %s %s period', (league, gameType, expected) => {
    expect(labels(league, gameType, expected.length)).toEqual(expected);
  });

  it.each([
    [1, 'top', 'Top 1st'],
    [2, 'bottom', 'Bottom 2nd'],
    [3, 'top', 'Top 3rd'],
    [9, 'bottom', 'Bottom 9th'],
    [11, 'top', 'Top 11th'],
    [12, 'bottom', 'Bottom 12th'],
    [13, 'top', 'Top 13th'],
  ] as const)('labels inning %i %s in baseball', (period, half, expected) => {
    expect(periodLabel(leagues.mlb!, { game_type: 'regular' }, { period, period_half: half })).toBe(expected);
  });

  it('returns an empty string when the period is null', () => {
    for (const league of Object.values(leagues)) {
      expect(periodLabel(league, { game_type: 'regular' }, { period: null, period_half: null })).toBe('');
    }
  });

  it('accepts the full league and live state', () => {
    const league: League = {
      id: 'l',
      alias: 'nfl',
      name: 'NFL',
      sport: 'football',
      level: 'pro',
      period_kind: 'quarter',
      regulation_periods: 4,
    };
    const live: LiveState = {
      game_id: 'g',
      period: 5,
      period_half: null,
      clock_seconds: 600,
      clock_running: null,
      possession_team_id: null,
      home_score: 20,
      away_score: 20,
      last_play_id: null,
      football: null,
      version: 1,
      updated_at: '2026-12-08T01:00:00Z',
    };
    expect(periodLabel(league, { game_type: 'playoff' }, live)).toBe('OT');
  });
});
