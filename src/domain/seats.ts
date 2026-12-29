import type { SeatRequest, TeamChoice } from './types.js';

const NAME_MAX = 20;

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
  for (let i = seats.length; i < size; i++) {
    seats.push({
      userId: null,
      name: uniqueName(`Computer ${i - humans.length + 1}`, names),
      color: freeColor(),
      emblem: palette.emblems[i % palette.emblems.length]!,
      control: 'cpu',
    });
  }
  return seats;
}
