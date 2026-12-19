import { expect, it, vi } from 'vitest';
import { refreshTeamRoster } from './refreshTeamRoster';

const mocks = vi.hoisted(() => ({ hydrate: vi.fn(), list: vi.fn(), keep: vi.fn() }));
vi.mock('@/lib/supabase/teamManagementApi', () => ({ teamManagementApi: { hydrateTeamsForScoring: mocks.hydrate } }));
vi.mock('@/lib/supabase/wricketSync', () => ({ listCloudTeamPlayers: mocks.list }));
vi.mock('@/lib/wricket/db/syncRepo', () => ({ keepCloudTeamPlayers: mocks.keep }));

it('keeps only the players still on the cloud roster', async () => {
  mocks.list.mockResolvedValue([{ player_id: 'a' }, { player_id: 'b' }]);
  await refreshTeamRoster('team');
  expect(mocks.hydrate).toHaveBeenCalledWith(['team']);
  expect(mocks.keep).toHaveBeenCalledWith('team', ['a', 'b']);
});

it('removes nobody when the cloud roster cannot be read', async () => {
  mocks.keep.mockClear(); mocks.list.mockRejectedValue(new Error('offline'));
  await expect(refreshTeamRoster('team')).rejects.toThrow('offline');
  expect(mocks.keep).not.toHaveBeenCalled();
});
