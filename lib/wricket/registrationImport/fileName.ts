export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export function templateFileName(tournamentName: string): string {
  const name = tournamentName.replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').slice(0, 60).replace(/^-+|-+$/g, '');
  return `SportStage-${name || 'tournament'}-players.xlsx`;
}
