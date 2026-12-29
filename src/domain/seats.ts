import type { SeatRequest, TeamChoice } from './types.js';

const NAME_MAX = 20;
/** club names for computer teams, the same ones the game uses offline */
const CLUBS = ['Gully Giants', 'Monsoon Mules', 'Chai Stall XI', 'Banyan Blazers', 'Harbour Gulls', 'Tin Roof Tigers', 'Salt Pan Stars', 'Kite Street CC', 'Pickle Jar XI', 'Lantern Larks', 'Mango Pickers', 'Dust Devils XI'];

function uniqueName(name: string, taken: Set<string>): string {
  let candidate = name;
  for (let n = 2; taken.has(candidate.toLowerCase()); n++) {
    const suffix = ` ${n}`;
    candidate = `${name.slice(0, NAME_MAX - suffix.length).trimEnd()}${suffix}`;
  }
  taken.add(candidate.toLowerCase());
  return candidate;
}

export interface Palette {
  colors: readonly string[];
  emblems: readonly string[];
}

/** Turns the chosen teams into game seats with no repeated name or colour, adding computer teams up to `size`. */
export function buildSeats(
  humans: { userId: string; team: TeamChoice }[],
  palette: Palette,
  size: number = humans.length,
): SeatRequest[] {
  const names = new Set<string>();
  const colors = new Set<string>();
  const freeColor = (wanted?: string) => {
    const color =
      wanted && !colors.has(wanted) ? wanted : (palette.colors.find((c) => !colors.has(c)) ?? palette.colors[0]!);
    colors.add(color);
    return color;
  };
  // humans keep their own colour wherever possible, so they are placed before any computer team
  const seats: SeatRequest[] = humans.map(({ userId, team }) => ({
    userId,
    name: uniqueName(team.name, names),
    color: freeColor(team.color),
    emblem: team.emblem,
    control: 'human',
  }));
  // a different set of clubs per host, but the same one every time for the same players
  const first = [...(humans[0]?.userId ?? '')].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 9973, 7);
  const clubs = CLUBS.map((_, i) => CLUBS[(first + i) % CLUBS.length]!).filter((c) => !names.has(c.toLowerCase()));
  for (let i = seats.length; i < size; i++) {
    seats.push({
      userId: null,
      name: uniqueName(clubs[(i - humans.length) % clubs.length]!, names),
      color: freeColor(),
      emblem: palette.emblems[i % palette.emblems.length]!,
      control: 'cpu',
    });
  }
  return seats;
}
