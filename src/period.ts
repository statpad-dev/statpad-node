import type { Game, League, LiveState } from './generated/types.gen.js';

const suffixes: Record<string, string> = { one: 'st', two: 'nd', few: 'rd', other: 'th' };
const plural = new Intl.PluralRules('en', { type: 'ordinal' });
const ordinal = (n: number) => `${n}${suffixes[plural.select(n)] ?? 'th'}`;

/**
 * The display label for a live state's period, such as `2nd quarter`, `Top 9th`, `OT` or `Shootout`.
 * Returns an empty string when the period is null.
 *
 * Takes the league from `GET /v1/leagues`, the game and its live state, or any objects with the fields it reads.
 */
export function periodLabel(
  league: Pick<League, 'sport' | 'period_kind' | 'regulation_periods'>,
  game: Pick<Game, 'game_type'>,
  live: Pick<LiveState, 'period' | 'period_half'>,
): string {
  const period = live.period;
  if (period === null) return '';
  if (league.sport === 'baseball') return `${live.period_half === 'top' ? 'Top' : 'Bottom'} ${ordinal(period)}`;
  if (period <= league.regulation_periods) return `${ordinal(period)} ${league.period_kind}`;
  if (league.sport === 'soccer') return period === 5 ? 'Penalties' : 'Extra time';
  if (league.sport === 'hockey' && period === 5 && game.game_type !== 'playoff') return 'Shootout';
  const overtime = period - league.regulation_periods;
  return overtime === 1 ? 'OT' : `${overtime}OT`;
}
