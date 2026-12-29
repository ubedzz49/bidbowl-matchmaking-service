import { TEAM_COLORS, TEAM_EMBLEMS, validateTeamName } from '@bidbowl/engine';
import type { TeamCatalog } from '../application/ports.js';

export const engineCatalog: TeamCatalog = {
  colors: TEAM_COLORS,
  emblems: TEAM_EMBLEMS,
  validateName: validateTeamName,
};
